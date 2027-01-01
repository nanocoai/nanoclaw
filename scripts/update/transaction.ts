import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { GatewayCatalogEntry } from '../../setup/gateways/catalog.js';
import { getInstallSlug } from '../../src/install-slug.js';
import { pinnedBunVersion } from '../provider-contract-verifier.js';
import { refreshInstalledSkills, type SkillsRefreshReport } from '../update-skills.js';
import { stampChannel, type UpdateChannel } from './channel.js';
import { claimCutoverLock } from './cutover-lock.js';
import { assertLockfilesUnmarked, lockfileNote, resolveLockfileConflicts, stageMergedManifests } from './lockfiles.js';
import {
  createCommandRunner,
  defaultServiceEnvironment,
  detectService,
  drainContainers,
  gatewayRestartCommand,
  restartGatewayContainers,
  shellQuote,
  startCommand,
  startService,
  stopService,
  verifyServiceHealth,
  withRecordedNohupHost,
  type CommandRunner,
  type ServiceEnvironment,
  type ServiceHandle,
} from './service.js';

export type UpdatePhase = 'conflict' | 'prepared' | 'validated' | 'cutover' | 'complete' | 'rolled-back' | 'abandoned';

export interface UpdateRequirement {
  id: string;
  type: 'breaking-change';
  description: string;
  source: string;
  status: 'pending' | 'succeeded' | 'failed';
  rollback?: string;
}

export interface SnapshotEntry {
  relativePath: string;
  existed: boolean;
  symlinkTarget?: string;
}

export interface UpdateState {
  schema: 'nanoclaw-update/v1';
  id: string;
  phase: UpdatePhase;
  projectRoot: string;
  transactionRoot: string;
  stageRoot: string;
  stageBranch: string;
  upstreamRef: string;
  channel?: UpdateChannel;
  strategy: 'merge' | 'rebase' | 'cherry-pick';
  originalHead: string;
  targetHead?: string;
  backupBranch: string;
  backupTag: string;
  changedFiles: string[];
  /** Lockfile conflicts the controller resolved by regenerating them. */
  regeneratedLockfiles?: string[];
  /** Manifest conflicts the controller resolved by merging the dependency lists. */
  mergedManifests?: string[];
  requirements: UpdateRequirement[];
  skillRefresh?: SkillsRefreshReport;
  service?: ServiceHandle;
  /** Set before cutover stops the service; cleared once a failed attempt has put things back. */
  serviceStopped?: boolean;
  snapshot?: SnapshotEntry[];
  /**
   * The service has run since `snapshot` was taken, so restoring it would
   * replace newer data (#4605). Set when a rollback starts the old service
   * again, or a cutover finds it running; cleared by the next snapshot.
   */
  snapshotStale?: boolean;
  /** Startup evidence captured when rollback hands control back to the operator. */
  rollbackDataStamp?: string;
  validation?: string[];
  /** Snapshot size against free space, measured at the end of validate. Dropped when cutover starts its own checks. */
  snapshotSpace?: SnapshotSpaceReport;
  gatewaySelection?: string;
  lastError?: string;
  createdAt: string;
  completedAt?: string;
  stageCleanedAt?: string;
}

export interface SnapshotSpaceReport {
  fits: boolean;
  /** Snapshot plus the 256 MiB spare; absent when it could not be measured. */
  neededBytes?: number;
  freeBytes?: number;
  summary: string;
}

export interface PruneReport {
  schema: 'nanoclaw-update-prune/v1';
  keepId: string;
  dryRun: boolean;
  removed: string[];
  retained: string[];
}

/**
 * setup/ is outside the `git archive <ref> scripts src/install-slug.ts` extract
 * every installed /update-nanoclaw skill runs, so these load from a full
 * checkout of the target instead. They import no packages, so they load before
 * the stage has node_modules; scripts/update/controller-archive.test.ts checks.
 */
export interface GatewayModules {
  loadGatewayCatalog: typeof import('../../setup/gateways/catalog.js').loadGatewayCatalog;
  resolveGatewaySelection: typeof import('../../setup/gateways/selection.js').resolveGatewaySelection;
  upsertEnvVar: typeof import('../../setup/set-env.js').upsertEnvVar;
}

export async function loadGatewayModules(root: string): Promise<GatewayModules> {
  const load = (rel: string) => import(pathToFileURL(path.join(root, rel)).href);
  const [catalog, selection, env] = await Promise.all([
    load('setup/gateways/catalog.ts'),
    load('setup/gateways/selection.ts'),
    load('setup/set-env.ts'),
  ]);
  return {
    loadGatewayCatalog: catalog.loadGatewayCatalog,
    resolveGatewaySelection: selection.resolveGatewaySelection,
    upsertEnvVar: env.upsertEnvVar,
  };
}

export interface UpdateRuntime {
  runner: CommandRunner;
  serviceEnv: ServiceEnvironment;
  detectService(projectRoot: string): ServiceHandle;
  stopService(handle: ServiceHandle): Promise<void>;
  drainContainers(projectRoot: string): Promise<void>;
  restartGateways(projectRoot: string): void;
  startService(handle: ServiceHandle, projectRoot: string): void;
  verifyHealth(handle: ServiceHandle, projectRoot: string): Promise<boolean>;
  loadGateway(root: string): Promise<GatewayModules>;
}

export function createUpdateRuntime(runner = createCommandRunner()): UpdateRuntime {
  const serviceEnv = defaultServiceEnvironment(runner);
  return {
    runner,
    serviceEnv,
    detectService: (root) => detectService(root, serviceEnv),
    stopService: (handle) => stopService(handle, serviceEnv),
    drainContainers: (root) => drainContainers(root, serviceEnv),
    restartGateways: (root) => restartGatewayContainers(root, serviceEnv),
    startService: (handle, root) => startService(handle, root, serviceEnv),
    verifyHealth: (handle, root) => verifyServiceHealth(handle, root, serviceEnv),
    loadGateway: loadGatewayModules,
  };
}

function git(runtime: UpdateRuntime, root: string, args: string[]): string {
  return runtime.runner.run('git', args, root);
}

function tryGit(runtime: UpdateRuntime, root: string, args: string[]): { ok: boolean; stdout: string } {
  return runtime.runner.tryRun('git', args, root);
}

export function defaultTransactionsRoot(projectRoot: string): string {
  if (process.env.NANOCLAW_UPDATE_DIR) return path.resolve(process.env.NANOCLAW_UPDATE_DIR);
  return path.join(path.dirname(projectRoot), '.nanoclaw-updates', getInstallSlug(projectRoot));
}

function statePath(transactionRoot: string): string {
  return path.join(transactionRoot, 'state.json');
}

/**
 * Resolve to a canonical physical path. `path.resolve` alone is not enough on
 * macOS, where `os.tmpdir()` and `/var` are symlinks into `/private` — one
 * side of a comparison records the symlinked spelling and the other the real
 * one, and every equality check below then refuses a perfectly matched state.
 */
function realResolve(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // The leaf may legitimately not exist (a cleaned-up stage worktree in a
    // terminal transaction). Canonicalize the nearest existing ancestor and
    // re-append, so /var vs /private/var still compares equal.
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(realResolve(parent), path.basename(resolved));
  }
}

function hasSafeStatePaths(state: UpdateState, projectRoot: string, transactionRoot: string, id: string): boolean {
  return (
    state.id === id &&
    realResolve(state.projectRoot) === realResolve(projectRoot) &&
    realResolve(state.transactionRoot) === realResolve(transactionRoot) &&
    realResolve(state.stageRoot) === path.join(realResolve(transactionRoot), 'worktree') &&
    state.stageBranch === `update-nanoclaw/${id}` &&
    /^backup\/pre-update-[0-9a-f]{8}-\d{14}-[0-9a-f]{8}$/.test(state.backupBranch) &&
    /^pre-update-[0-9a-f]{8}-\d{14}-[0-9a-f]{8}$/.test(state.backupTag)
  );
}

function saveState(state: UpdateState): void {
  fs.mkdirSync(state.transactionRoot, { recursive: true });
  const target = statePath(state.transactionRoot);
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, target);
}

export function loadState(projectRoot: string, id: string): UpdateState {
  // Same canonicalization as the safety comparisons: the slug is derived from
  // the path's spelling, so a symlink-spelled --project-root must land on the
  // root the (realpathed) prepare wrote under, not an ENOENT sibling.
  const resolvedProjectRoot = realResolve(projectRoot);
  const expectedTransactionRoot = path.join(defaultTransactionsRoot(resolvedProjectRoot), id);
  const target = statePath(expectedTransactionRoot);
  const state = JSON.parse(fs.readFileSync(target, 'utf8')) as UpdateState;
  if (state.schema !== 'nanoclaw-update/v1') throw new Error(`Unsupported update state in ${target}`);
  if (!hasSafeStatePaths(state, resolvedProjectRoot, expectedTransactionRoot, id)) {
    throw new Error('Update state contains mismatched or unsafe paths');
  }
  return state;
}

function currentBranch(runtime: UpdateRuntime, root: string): string {
  // Empty on a detached HEAD, where `symbolic-ref --quiet` exits 1 and threw a raw "Command failed".
  const branch = git(runtime, root, ['branch', '--show-current']);
  if (branch) return branch;
  const tag = tryGit(runtime, root, ['describe', '--tags', '--exact-match', 'HEAD']);
  const at =
    tag.ok && tag.stdout ? `tag ${tag.stdout}` : `commit ${git(runtime, root, ['rev-parse', '--short=8', 'HEAD'])}`;
  throw new Error(
    `Update needs a branch, but HEAD is detached at ${at}. Make a branch here with a name that is not taken yet, then run the update again. For example: git switch -c nanoclaw`,
  );
}

/** Refuse a detached HEAD before channel resolution fetches refs or reports an ahead-of-release install. */
export function assertOnBranch(projectRoot: string, runtime = createUpdateRuntime()): void {
  currentBranch(runtime, projectRoot);
}

function assertClean(runtime: UpdateRuntime, root: string, what = 'Working tree'): void {
  if (git(runtime, root, ['status', '--porcelain'])) throw new Error(`${what} must be clean`);
}

function requirementId(type: UpdateRequirement['type'], source: string): string {
  return `${type}-${createHash('sha256').update(source).digest('hex').slice(0, 10)}`;
}

function breakingRequirements(runtime: UpdateRuntime, root: string, from: string, to: string): UpdateRequirement[] {
  const diff = git(runtime, root, ['diff', '--unified=0', from, to, '--', 'CHANGELOG.md']);
  return diff
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++') && line.includes('[BREAKING]'))
    .map((line) => line.slice(1).trim())
    .map((description) => ({
      id: requirementId('breaking-change', description),
      type: 'breaking-change' as const,
      description,
      source: 'CHANGELOG.md',
      status: 'pending' as const,
    }));
}

/** What git keeps while a merge, rebase or cherry-pick is unfinished. */
const UNFINISHED: Record<string, UpdateState['strategy']> = {
  MERGE_HEAD: 'merge',
  'rebase-merge': 'rebase',
  'rebase-apply': 'rebase',
  CHERRY_PICK_HEAD: 'cherry-pick',
  sequencer: 'cherry-pick',
};

function unfinishedOperation(state: UpdateState, runtime: UpdateRuntime): UpdateState['strategy'] | undefined {
  const names = Object.keys(UNFINISHED);
  const paths = git(runtime, state.stageRoot, ['rev-parse', ...names.flatMap((name) => ['--git-path', name])]).split(
    '\n',
  );
  const open = names.find((_, i) => fs.existsSync(path.resolve(state.stageRoot, paths[i])));
  return open ? UNFINISHED[open] : undefined;
}

/**
 * Every strategy ends on the stage branch. A rebase detaches HEAD first, and
 * its apply backend does so before it records any state.
 */
function assertOnStageBranch(state: UpdateState, runtime: UpdateRuntime): void {
  const branch = tryGit(runtime, state.stageRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branch.ok || branch.stdout.trim() !== state.stageBranch) {
    throw new Error(
      `The staging worktree must be on ${state.stageBranch}: finish any rebase (git rebase --continue) ` +
        'or put HEAD back on that branch, then resume',
    );
  }
}

/** Clean, nothing unfinished, on the stage branch, and no lockfile with conflict markers that `git add` let through. */
function assertStageReady(state: UpdateState, runtime: UpdateRuntime): void {
  assertClean(runtime, state.stageRoot, 'Staging worktree');
  // A killed prepare, or a commit by hand mid-rebase, can leave a clean tree
  // with only part of upstream applied.
  const op = unfinishedOperation(state, runtime);
  if (op) {
    throw new Error(`The staging worktree has an unfinished ${op}: finish it (git ${op} --continue), then resume`);
  }
  assertOnStageBranch(state, runtime);
  assertLockfilesUnmarked(runtime.runner, state.stageRoot, state.upstreamRef);
}

function refreshPreparedState(state: UpdateState, runtime: UpdateRuntime): void {
  assertStageReady(state, runtime);
  state.targetHead = git(runtime, state.stageRoot, ['rev-parse', 'HEAD']);
  state.changedFiles = git(runtime, state.stageRoot, ['diff', '--name-only', state.originalHead, state.targetHead])
    .split('\n')
    .filter(Boolean);
  state.requirements = [...breakingRequirements(runtime, state.stageRoot, state.originalHead, state.targetHead)];
  state.phase = 'prepared';
  state.lastError = undefined;
  saveState(state);
}

export interface PrepareOptions {
  projectRoot: string;
  upstreamRef: string;
  channel?: UpdateChannel;
  strategy?: UpdateState['strategy'];
  commits?: string[];
}

export function prepareUpdate(options: PrepareOptions, runtime = createUpdateRuntime()): UpdateState {
  const projectRoot = fs.realpathSync(options.projectRoot);
  assertClean(runtime, projectRoot);
  currentBranch(runtime, projectRoot);
  git(runtime, projectRoot, ['rev-parse', '--verify', options.upstreamRef]);
  const strategy = options.strategy ?? 'merge';
  if (strategy === 'cherry-pick' && !options.commits?.length) {
    throw new Error('Cherry-pick strategy requires at least one commit');
  }

  const originalHead = git(runtime, projectRoot, ['rev-parse', 'HEAD']);
  const short = originalHead.slice(0, 8);
  const stamp = new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, '')
    .slice(0, 14);
  const id = `${stamp}-${short}-${randomUUID().slice(0, 8)}`;
  const transactionRoot = path.join(defaultTransactionsRoot(projectRoot), id);
  const stageRoot = path.join(transactionRoot, 'worktree');
  const stageBranch = `update-nanoclaw/${id}`;
  const unique = id.slice(-8);
  const backupBranch = `backup/pre-update-${short}-${stamp}-${unique}`;
  const backupTag = `pre-update-${short}-${stamp}-${unique}`;

  fs.mkdirSync(transactionRoot, { recursive: true });
  git(runtime, projectRoot, ['branch', backupBranch, originalHead]);
  // tag.gpgSign=true in the user's git config would take the signed-annotated
  // path, which demands a tag message and dies headless. The backup is only a
  // lightweight ref, so force that explicitly.
  git(runtime, projectRoot, ['-c', 'tag.gpgSign=false', 'tag', backupTag, originalHead]);
  git(runtime, projectRoot, ['worktree', 'add', '-b', stageBranch, stageRoot, originalHead]);

  const state: UpdateState = {
    schema: 'nanoclaw-update/v1',
    id,
    // Prepared only once the strategy and any lockfile regenerate finish, so a
    // prepare killed midway leaves a phase that resume picks up.
    phase: 'conflict',
    lastError: `Prepare stopped before the ${strategy} finished. Finish or resolve it in the stage, then resume.`,
    projectRoot,
    transactionRoot,
    stageRoot,
    stageBranch,
    upstreamRef: options.upstreamRef,
    channel: options.channel,
    strategy,
    originalHead,
    backupBranch,
    backupTag,
    changedFiles: [],
    requirements: [],
    createdAt: new Date().toISOString(),
  };
  saveState(state);

  let applied: { ok: boolean; stdout: string };
  if (strategy === 'merge') {
    applied = tryGit(runtime, stageRoot, ['merge', '--no-edit', options.upstreamRef]);
  } else if (strategy === 'rebase') {
    applied = tryGit(runtime, stageRoot, ['rebase', options.upstreamRef]);
  } else {
    applied = tryGit(runtime, stageRoot, ['cherry-pick', ...(options.commits ?? [])]);
  }

  if (!applied.ok) {
    if (strategy === 'merge') {
      // Saved before the lockfiles: a run killed there resumes knowing which lockfiles to regenerate.
      const manifests = stageMergedManifests(runtime.runner, stageRoot);
      if (manifests.length > 0) state.mergedManifests = manifests;
      saveState(state);
    }
    const lockfiles =
      strategy === 'merge' ? resolveLockfileConflicts(runtime.runner, stageRoot, state.mergedManifests) : undefined;
    if (lockfiles?.kind !== 'resolved') {
      state.phase = 'conflict';
      const note = lockfiles && lockfileNote(lockfiles);
      state.lastError = [applied.stdout || `${strategy} needs conflict resolution`, note].filter(Boolean).join('\n');
      saveState(state);
      return state;
    }
    if (lockfiles.files.length > 0) state.regeneratedLockfiles = lockfiles.files;
  }
  refreshPreparedState(state, runtime);
  return state;
}

/** Still at the original head with nothing changed or in progress. */
function stageUntouched(state: UpdateState, runtime: UpdateRuntime): boolean {
  return (
    git(runtime, state.stageRoot, ['rev-parse', 'HEAD']) === state.originalHead &&
    !git(runtime, state.stageRoot, ['status', '--porcelain']) &&
    !unfinishedOperation(state, runtime)
  );
}

export function resumePreparedUpdate(projectRoot: string, id: string, runtime = createUpdateRuntime()): UpdateState {
  const state = loadState(projectRoot, id);
  if (state.phase !== 'conflict' && state.phase !== 'prepared') throw new Error(`Cannot resume from ${state.phase}`);
  // Killed before git changed anything, or undone by hand. Not replayed: the
  // refs may have moved since prepare.
  if (state.phase === 'conflict' && stageUntouched(state, runtime)) {
    state.lastError =
      `The stage has none of the update: the ${state.strategy} never ran or was undone. ` +
      'Abandon this update and prepare again.';
    saveState(state);
    return state;
  }
  // The operator may have resolved every other file and left the lockfiles to us.
  if (state.phase === 'conflict' && state.strategy === 'merge') {
    // Before the resolver, which commits the merge wherever HEAD is.
    assertOnStageBranch(state, runtime);
    const lockfiles = resolveLockfileConflicts(runtime.runner, state.stageRoot, state.mergedManifests);
    if (lockfiles.kind === 'failed' || lockfiles.kind === 'blocked') {
      state.lastError = lockfileNote(lockfiles);
      saveState(state);
      return state;
    }
    if (lockfiles.kind === 'resolved') {
      // Saved now: the clean check below can still refuse an operator's leftover file.
      if (lockfiles.files.length > 0) state.regeneratedLockfiles = lockfiles.files;
      saveState(state);
    }
  }
  refreshPreparedState(state, runtime);
  return state;
}

function commitStageChanges(state: UpdateState, runtime: UpdateRuntime, message: string): void {
  if (!git(runtime, state.stageRoot, ['status', '--porcelain'])) return;
  git(runtime, state.stageRoot, ['add', '--all']);
  git(runtime, state.stageRoot, ['commit', '-m', message]);
}

function hasChanged(state: UpdateState, prefix: string): boolean {
  return state.changedFiles.some((file) => file === prefix || file.startsWith(`${prefix}/`));
}

const SKILL_ERROR_HEAD = 200;
const SKILL_ERROR_TAIL = 300;

// Long text keeps its start (which step failed) and its end: a failed command
// reads "Command failed: <command>" and then its stderr, so the reason is last.
function excerpt(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= SKILL_ERROR_HEAD + SKILL_ERROR_TAIL) return text;
  return `${chars.slice(0, SKILL_ERROR_HEAD).join('')}…${chars.slice(-SKILL_ERROR_TAIL).join('')}`;
}

// One flattened line per failed skill: a failed run can carry a whole build
// log, and its own newlines must not read as another skill's line.
// The full text stays in state.skillRefresh, which `status` prints.
function skillRefreshFailure(report: SkillsRefreshReport, heading = 'Installed skills failed to refresh:'): string {
  const lines = report.skills
    .filter((skill) => skill.status === 'failed')
    .map((skill) => `- ${skill.name}: ${excerpt(skill.errors.join('; ').replace(/\s*\n\s*/g, ' '))}`);
  return [heading, ...lines].join('\n');
}

// Bounds only the Bun fetch, so a stalled registry skips the check instead of hanging validate.
const BUN_FETCH_TIMEOUT_MS = 5 * 60 * 1000;

type AgentRunnerBun = { command: string; prefix: string[]; label: string } | { skipped: string };

// Host Bun first, else the Bun the image pins, through pnpm. Nothing else
// typechecks agent-runner source (the image build only installs its deps), so
// when neither runs the check line must say the source went unchecked.
function agentRunnerBun(runner: CommandRunner, root: string): AgentRunnerBun {
  if (runner.tryRun('bun', ['--version'], root).ok) return { command: 'bun', prefix: [], label: 'host Bun' };
  let version: string;
  try {
    version = pinnedBunVersion(root);
  } catch (err) {
    return { skipped: `no Bun on the host, and ${err instanceof Error ? err.message : String(err)}` };
  }
  const prefix = [`--package=bun@${version}`, 'dlx', 'bun'];
  const probe = runner.tryRun('pnpm', [...prefix, '--version'], root, { timeoutMs: BUN_FETCH_TIMEOUT_MS });
  if (probe.ok) return { command: 'pnpm', prefix, label: `bun@${version} via pnpm` };
  const reason = excerpt(probe.stdout.replace(/\s*\n\s*/g, ' ') || 'no output');
  return { skipped: `no Bun on the host, and pnpm could not run bun@${version}: ${reason}` };
}

export async function validateUpdate(
  projectRoot: string,
  id: string,
  runtime = createUpdateRuntime(),
): Promise<UpdateState> {
  const state = loadState(projectRoot, id);
  if (state.phase !== 'prepared' && state.phase !== 'validated') throw new Error(`Cannot validate from ${state.phase}`);
  // Markers committed after prepare would otherwise surface only as a frozen-lockfile install failure.
  assertStageReady(state, runtime);

  try {
    state.skillRefresh = await refreshInstalledSkills(state.stageRoot);
    if (!state.skillRefresh.success) throw new Error(skillRefreshFailure(state.skillRefresh));
    commitStageChanges(state, runtime, 'chore: refresh installed skill payloads');
    refreshPreparedState(state, runtime);

    // Gateway host code is materialized from its skill, so a payload-only change must refresh it too.
    // The manifest is what puts a skill in the gateway catalog.
    const changedGatewaySkills = new Set(
      state.changedFiles
        .map((file) => /^\.claude\/skills\/([^/]+)\//.exec(file)?.[1])
        .filter((skill): skill is string => !!skill)
        .filter((skill) => fs.existsSync(path.join(state.stageRoot, '.claude/skills', skill, 'gateway.json'))),
    );
    const checks: string[] = [];
    const gatewayCoreChanged = hasChanged(state, 'src/gateway-providers') || hasChanged(state, 'setup/gateways');
    state.gatewaySelection = undefined;
    if (gatewayCoreChanged || changedGatewaySkills.size > 0) {
      const { loadGatewayCatalog, resolveGatewaySelection } = await runtime.loadGateway(state.stageRoot);
      let entry: GatewayCatalogEntry | undefined;
      try {
        const kind = resolveGatewaySelection(
          state.projectRoot,
          undefined,
          path.join(state.stageRoot, '.claude', 'skills'),
        );
        entry = loadGatewayCatalog(state.stageRoot).gateways.find((candidate) => candidate.kind === kind);
        if (!entry) throw new Error(`Unknown gateway provider: ${kind}`);
      } catch (err) {
        // Skill-only change: don't block the update over a gateway it can't resolve; say so instead.
        if (gatewayCoreChanged) throw err;
        checks.push(`gateway payload refresh skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
      // Skill-only change: refresh just the selected gateway, and only if its own skill changed.
      if (entry && (gatewayCoreChanged || changedGatewaySkills.has(path.basename(entry.skillPath)))) {
        const kind = entry.kind;
        state.gatewaySelection = kind;
        const gateway = { name: kind, skillName: path.basename(entry.skillPath), kind: 'gateway' as const };
        const report = await refreshInstalledSkills(state.stageRoot, [gateway.skillName], { include: [gateway] });
        state.skillRefresh.skills.push(...report.skills);
        state.skillRefresh.selected.push(...report.selected);
        state.skillRefresh.success &&= report.success;
        if (!report.success) throw new Error(skillRefreshFailure(report, 'Gateway skill did not fully apply:'));
        commitStageChanges(state, runtime, 'chore: materialize selected gateway');
        refreshPreparedState(state, runtime);
      }
    }

    // Cheap, and it names the offending path while nothing is stopped yet.
    assertMutableRootsResolvable(state.projectRoot);
    checks.push('mutable-state roots resolvable');
    runtime.runner.run('pnpm', ['install', '--frozen-lockfile'], state.stageRoot);
    checks.push('host dependencies');
    runtime.runner.run('pnpm', ['run', 'build'], state.stageRoot);
    checks.push('host build');
    runtime.runner.run('pnpm', ['test'], state.stageRoot);
    checks.push('host tests');

    if (hasChanged(state, 'container/agent-runner')) {
      const bun = agentRunnerBun(runtime.runner, state.stageRoot);
      if ('skipped' in bun) {
        checks.push(
          `agent-runner source NOT typechecked (${bun.skipped}). ` +
            'Agents run it with Bun, which skips type checks, so nothing else will catch a type error there.',
        );
      } else {
        runtime.runner.run(
          bun.command,
          [...bun.prefix, 'install', '--frozen-lockfile'],
          path.join(state.stageRoot, 'container/agent-runner'),
        );
        runtime.runner.run(
          'pnpm',
          ['exec', 'tsc', '-p', 'container/agent-runner/tsconfig.json', '--noEmit'],
          state.stageRoot,
        );
        checks.push(`container dependencies and typecheck (${bun.label})`);
      }
    }

    state.validation = checks;
    state.snapshotSpace = reportSnapshotSpace(state);
    state.phase = 'validated';
    state.lastError = undefined;
    saveState(state);
    return state;
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err);
    saveState(state);
    throw err;
  }
}

const MUTABLE_PATHS = ['.env', 'data', 'groups', 'store', 'start-nanoclaw.sh', 'nanoclaw.pid'];

// A mutable root that is a symlink to nowhere makes the snapshot walk throw a
// bare ENOENT. Report it by name up front so the operator is not told merely
// that a path does not exist, after a stop/drain cycle has already run.
function assertMutableRootsResolvable(projectRoot: string): void {
  for (const relativePath of MUTABLE_PATHS) {
    const source = path.join(projectRoot, relativePath);
    const stat = lstatIfExists(source);
    if (stat?.isSymbolicLink() !== true) continue;
    if (!fs.existsSync(source)) {
      throw new Error(`Mutable-state symlink points at a missing target: ${source} -> ${fs.readlinkSync(source)}`);
    }
  }
}

function lstatIfExists(source: string): fs.Stats | undefined {
  return fs.lstatSync(source, { throwIfNoEntry: false });
}

function copyEntry(source: string, destination: string, dereferenceRoot = false): void {
  const linkStat = fs.lstatSync(source);
  const stat = dereferenceRoot && linkStat.isSymbolicLink() ? fs.statSync(source) : linkStat;
  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true, mode: stat.mode });
    for (const entry of fs.readdirSync(source)) copyEntry(path.join(source, entry), path.join(destination, entry));
    return;
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (stat.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(source), destination);
  } else if (stat.isFile()) {
    fs.copyFileSync(source, destination);
    fs.chmodSync(destination, stat.mode);
  }
  // Sockets and other ephemeral special files are intentionally omitted.
}

// Removes what an interrupted snapshot left next to `snapshot/`. Safe while
// NanoClaw still runs: restores only ever read `snapshot/` itself.
function clearSnapshotLeftovers(snapshotRoot: string): void {
  const supersededRoot = `${snapshotRoot}.prev`;
  fs.rmSync(`${snapshotRoot}.new`, { recursive: true, force: true });
  // Self-heal the rename window: a crash between the two renames leaves
  // `snapshot/` absent with the complete prior copy still in `.prev` — put it
  // back rather than deleting the only complete copy on disk.
  if (!fs.existsSync(snapshotRoot) && fs.existsSync(supersededRoot)) {
    fs.renameSync(supersededRoot, snapshotRoot);
  }
  fs.rmSync(supersededRoot, { recursive: true, force: true });
}

const SNAPSHOT_RESERVE_BYTES = 256 * 1024 * 1024;
// The controller running now: a live checkout older than v2.3.0 has no prune.
// From import.meta.url, the only import.meta field older installs' tsx is known to set.
const CONTROLLER_SCRIPT = fileURLToPath(new URL('../update-nanoclaw.ts', import.meta.url));

// Rounds up by default, so freeing the printed amount is always enough.
function formatBytes(bytes: number, round: (value: number) => number = Math.ceil): string {
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? `${(round(gib * 10) / 10).toFixed(1)} GiB` : `${round(bytes / 1024 ** 2)} MiB`;
}

interface SnapshotSpace {
  snapshotBytes: number;
  neededBytes: number;
  freeBytes: number;
}

// One measure for every caller: validate reports it, cutover checks it before
// it stops anything (#4478), and createSnapshot checks it again after the drain.
function measureSnapshotSpace(state: UpdateState): SnapshotSpace {
  const snapshotBytes = MUTABLE_PATHS.reduce(
    (total, relativePath) => total + entrySize(path.join(state.projectRoot, relativePath), true),
    0,
  );
  const disk = fs.statfsSync(state.transactionRoot);
  return {
    snapshotBytes,
    neededBytes: snapshotBytes + SNAPSHOT_RESERVE_BYTES,
    freeBytes: Number(disk.bavail) * Number(disk.bsize),
  };
}

// A shortfall rounds need up and free space down, so freeing the difference is
// always enough. A fit rounds both the same way, so equal sizes print equal and
// the message never shows less free space than it needs.
function describeSnapshotSpace(state: UpdateState, space: SnapshotSpace): string {
  const freeRound = space.freeBytes >= space.neededBytes ? Math.ceil : Math.floor;
  return (
    `need ${formatBytes(space.neededBytes)} (${formatBytes(space.snapshotBytes)} of mutable state ` +
    `plus ${formatBytes(SNAPSHOT_RESERVE_BYTES)} spare), have ${formatBytes(space.freeBytes, freeRound)} free in ${state.transactionRoot}`
  );
}

// CONTROLLER_SCRIPT sits in a temp dir, and validate saves this text in
// state.json, so the command can outlive the path it names.
function snapshotSpaceShortfall(state: UpdateState, space: SnapshotSpace): string {
  return (
    `Not enough free space for mutable-state snapshot: ${describeSnapshotSpace(state, space)}. ` +
    `Free at least ${formatBytes(space.neededBytes - space.freeBytes)} more, then run cutover. ` +
    'To list the older finished updates that prune would remove, with their snapshots and backup refs, run this ' +
    '(its controller path is temporary: after a reboot, recreate the controller first): ' +
    `cd ${shellQuote(state.projectRoot)} && pnpm exec tsx ${shellQuote(CONTROLLER_SCRIPT)} prune --id ${state.id} --dry-run`
  );
}

function assertSnapshotFits(state: UpdateState): void {
  let space: SnapshotSpace;
  try {
    space = measureSnapshotSpace(state);
  } catch (err) {
    // A bare EACCES or EIO does not say which step of cutover hit it.
    throw Object.assign(new Error(`Could not measure the mutable-state snapshot: ${errorText(err)}`, { cause: err }), {
      code: (err as NodeJS.ErrnoException).code,
    });
  }
  if (space.freeBytes < space.neededBytes) throw new Error(snapshotSpaceShortfall(state, space));
}

// What clearSnapshotLeftovers would free: `.new`, and `.prev` once `snapshot/` exists.
function snapshotLeftoverBytes(snapshotRoot: string): number {
  const superseded = fs.existsSync(snapshotRoot) ? entrySize(`${snapshotRoot}.prev`, false, allocatedBytes) : 0;
  return entrySize(`${snapshotRoot}.new`, false, allocatedBytes) + superseded;
}

// Blocks on disk, not logical size: deleting a sparse file frees less than its
// size, and deleting one name of a hard-linked file frees nothing.
function allocatedBytes(stat: fs.Stats): number {
  return stat.nlink === 1 ? stat.blocks * 512 : 0;
}

// For the operator before they agree to cutover. Never fails validation:
// cutover runs the real check, before it stops anything. A crashed copy is
// counted as free, since cutover clears it first, but never deleted here: a
// cutover of this id may be building it.
function reportSnapshotSpace(state: UpdateState): SnapshotSpaceReport {
  try {
    const leftover = snapshotLeftoverBytes(path.join(state.transactionRoot, 'snapshot'));
    const space = measureSnapshotSpace(state);
    space.freeBytes += leftover;
    const fits = space.freeBytes >= space.neededBytes;
    const note =
      leftover > 0
        ? `Free space counts ${formatBytes(leftover, Math.floor)} a failed copy holds; cutover removes it first. `
        : '';
    return {
      fits,
      neededBytes: space.neededBytes,
      freeBytes: space.freeBytes,
      // The shortfall ends with a command, so nothing may follow it.
      summary: fits
        ? `Snapshot fits (validate's estimate; cutover checks again): ${describeSnapshotSpace(state, space)}. ${note}`.trimEnd()
        : `${note}Cutover will refuse before it stops anything. ${snapshotSpaceShortfall(state, space)}`,
    };
  } catch (err) {
    return {
      fits: false,
      summary: `Could not measure the snapshot: ${errorText(err)}. Cutover runs the same check before it stops anything.`,
    };
  }
}

function createSnapshot(state: UpdateState): SnapshotEntry[] {
  const snapshotRoot = path.join(state.transactionRoot, 'snapshot');
  // Complete-or-old BY CONSTRUCTION: the copy builds into `snapshot.new` and
  // is renamed into place only after it finishes, so the literal `snapshot/`
  // directory — the one every restore path reads — is only ever a completed
  // copy (this attempt's or a prior one's), never partial. That holds across
  // in-process failures AND hard crashes mid-copy: a retried cutover whose
  // persisted entry list still points at `snapshot/` can never feed a partial
  // copy to the automatic rollback, which would delete live mutable state and
  // then report the rollback as a success. (Also the fix for plain retry:
  // copyFileSync cannot overwrite files a previous attempt copied read-only —
  // git pack files are 0444 — so copy-in-place died with EACCES.)
  const buildRoot = `${snapshotRoot}.new`;
  const supersededRoot = `${snapshotRoot}.prev`;
  clearSnapshotLeftovers(snapshotRoot);
  // Checked again here, after the drain: state can grow after the pre-stop check.
  assertSnapshotFits(state);
  fs.mkdirSync(buildRoot, { recursive: true, mode: 0o700 });
  const entries = MUTABLE_PATHS.map((relativePath) => {
    const source = path.join(state.projectRoot, relativePath);
    const sourceStat = lstatIfExists(source);
    const existed = sourceStat !== undefined;
    const symlinkTarget = sourceStat?.isSymbolicLink() ? fs.readlinkSync(source) : undefined;
    if (existed) copyEntry(source, path.join(buildRoot, relativePath), true);
    return { relativePath, existed, ...(symlinkTarget === undefined ? {} : { symlinkTarget }) };
  });
  if (fs.existsSync(snapshotRoot)) fs.renameSync(snapshotRoot, supersededRoot);
  fs.renameSync(buildRoot, snapshotRoot);
  fs.rmSync(supersededRoot, { recursive: true, force: true });
  return entries;
}

// The pre-stop space check walks state that live agents still write, so a
// file (a SQLite journal, say) can vanish, or a directory become a file,
// mid-walk. Such an entry counts as zero.
function entrySize(
  source: string,
  dereferenceRoot = false,
  sizeOf: (stat: fs.Stats) => number = (stat) => stat.size,
): number {
  try {
    const linkStat = fs.lstatSync(source);
    const stat = dereferenceRoot && linkStat.isSymbolicLink() ? fs.statSync(source) : linkStat;
    if (stat.isFile()) return sizeOf(stat);
    if (!stat.isDirectory()) return 0;
    return fs
      .readdirSync(source)
      .reduce((total, entry) => total + entrySize(path.join(source, entry), false, sizeOf), 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 0;
    throw err;
  }
}

// Every reason a restore cannot proceed, checked without touching live state.
// `rollbackLocal` runs this BEFORE it stops the service or resets the checkout,
// so an unrestorable rollback fails with the service still up and the code
// still at the new head, rather than stranding a stopped service on old code
// with a forward-migrated database.
function assertSnapshotRestorable(state: UpdateState): void {
  if (!state.snapshot) throw new Error('No mutable-state snapshot exists');
  const snapshotRoot = path.join(state.transactionRoot, 'snapshot');
  // Abort BEFORE touching live state when the snapshot is gone — discovering
  // it entry-by-entry would delete live targets and then fail anyway.
  if (!fs.existsSync(snapshotRoot)) throw new Error(`Mutable-state snapshot missing: ${snapshotRoot}`);
  for (const entry of state.snapshot) {
    if (entry.symlinkTarget === undefined) continue;
    const target = path.join(state.projectRoot, entry.relativePath);
    // A deleted link is a changed link: `undefined` must reach the descriptive
    // error below rather than throwing a bare ENOENT from `lstatSync`.
    const stat = lstatIfExists(target);
    if (stat?.isSymbolicLink() !== true || fs.readlinkSync(target) !== entry.symlinkTarget) {
      throw new Error(`Mutable-state symlink changed after snapshot: ${target}`);
    }
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A live path, its snapshot copy (none: remove only), and two same-directory siblings. */
interface RestoreSwap {
  live: string;
  source?: string;
  staged: string;
  aside: string;
}

function liveRestoreTarget(state: UpdateState, entry: SnapshotEntry): string {
  const target = path.join(state.projectRoot, entry.relativePath);
  if (entry.symlinkTarget === undefined) return target;
  return realResolve(path.resolve(path.dirname(target), entry.symlinkTarget));
}

// A symlinked root's target is the operator's directory, not ours: it may be
// a mount point or sit under a parent we cannot write. Its children are
// restored instead, so the directory keeps its inode, mode, and ownership.
function keepsDirectory(entry: SnapshotEntry, live: string, source: string | undefined): source is string {
  return (
    entry.symlinkTarget !== undefined &&
    source !== undefined &&
    lstatIfExists(live)?.isDirectory() === true &&
    lstatIfExists(source)?.isDirectory() === true
  );
}

function planRestore(state: UpdateState, snapshotRoot: string): RestoreSwap[] {
  const token = randomUUID().slice(0, 8);
  // Siblings, so every rename stays on one filesystem; `.tmp-*` is git-ignored,
  // so a leftover never makes the next update refuse a dirty checkout.
  const swap = (live: string, source: string | undefined): RestoreSwap => {
    const sibling = (kind: string) => path.join(path.dirname(live), `.tmp-${kind}-${token}-${path.basename(live)}`);
    return { live, source, staged: sibling('restore'), aside: sibling('replaced') };
  };
  const swaps: RestoreSwap[] = [];
  for (const entry of state.snapshot ?? []) {
    const live = liveRestoreTarget(state, entry);
    const source = entry.existed ? path.join(snapshotRoot, entry.relativePath) : undefined;
    if (keepsDirectory(entry, live, source)) {
      const names = new Set([...fs.readdirSync(live), ...fs.readdirSync(source)]);
      for (const name of [...names].sort()) {
        const child = path.join(source, name);
        swaps.push(swap(path.join(live, name), lstatIfExists(child) ? child : undefined));
      }
    } else {
      swaps.push(swap(live, source));
    }
  }
  // Roots can overlap (`.env` symlinked into data/'s target). Drop a path that
  // another swap already restores, or the two would share staged/aside names.
  const covered = (swap: RestoreSwap, index: number) =>
    swaps.some(
      (other, otherIndex) =>
        swap.live.startsWith(`${other.live}${path.sep}`) || (swap.live === other.live && otherIndex < index),
    );
  const unique = swaps.filter((swap, index) => !covered(swap, index));
  for (const { staged, aside } of unique) {
    if (lstatIfExists(staged) || lstatIfExists(aside)) throw new Error(`Restore path already exists: ${staged}`);
  }
  return unique;
}

// Deletes what this user can and keeps going past what it cannot (root-owned
// mount points Docker created), so only those are left. True if fully gone.
function removeAll(target: string): boolean {
  try {
    const stat = lstatIfExists(target);
    if (!stat) return true;
    if (stat.isDirectory()) {
      const kept = fs.readdirSync(target).filter((name) => !removeAll(path.join(target, name)));
      if (kept.length > 0) return false;
      fs.rmdirSync(target);
    } else {
      fs.unlinkSync(target);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Shell steps that do what restoreSnapshot does. They read no live path, so an
 * unreadable target cannot stop them being printed, and a re-run after fixing
 * whatever stopped them ends in the same tree: a move made once is skipped,
 * and a kept directory is emptied into a fresh folder each time.
 */
function manualRestoreSteps(state: UpdateState): string[] {
  const snapshotRoot = path.join(state.transactionRoot, 'snapshot');
  const prefix = `.tmp-before-rollback-${randomUUID().slice(0, 8)}-`;
  // Paths inside the checkout are shown relative to it, others in full.
  const shown = (target: string): string => {
    const relative = path.relative(state.projectRoot, target);
    return shellQuote(relative.startsWith('..') || path.isAbsolute(relative) ? target : relative);
  };
  const isDirectory = (target: string): boolean => {
    try {
      return lstatIfExists(target)?.isDirectory() === true;
    } catch {
      return false;
    }
  };
  const steps = [
    `snapshot=${shellQuote(snapshotRoot)}`,
    // -L too: a dangling symlink still has to move.
    'move_aside() { [ -e "$2" ] || [ -L "$2" ] || { [ ! -e "$1" ] && [ ! -L "$1" ] ; } || mv "$1" "$2" ; }',
  ];
  for (const entry of state.snapshot ?? []) {
    const target = liveRestoreTarget(state, entry);
    const live = shown(target);
    const source = `"$snapshot"/${shellQuote(entry.relativePath)}`;
    const directory = entry.existed && isDirectory(path.join(snapshotRoot, entry.relativePath));
    if (entry.symlinkTarget !== undefined && directory) {
      // Keep the operator's directory, as restoreSnapshot does: move its children.
      steps.push(
        `mkdir -p ${live} && hold=$(mktemp -d ${live}/${prefix}XXXXXX) && ` +
          `find ${live} -mindepth 1 -maxdepth 1 ! -name ${shellQuote(`${prefix}*`)} ` +
          `-exec sh -c 'mv "$@" "$0"' "$hold" {} + && cp -af ${source}/. ${live}/`,
      );
      continue;
    }
    const move = `move_aside ${live} ${shown(path.join(path.dirname(target), prefix + path.basename(target)))}`;
    if (!entry.existed) steps.push(move);
    else if (directory) steps.push(`${move} && mkdir -p ${live} && cp -af ${source}/. ${live}/`);
    else steps.push(`${move} && cp -af ${source} ${live}`);
  }
  return steps;
}

/**
 * Copy the snapshot next to each live path, swap it in by rename, then delete
 * what it replaced. Live state is never deleted before its replacement is in
 * place: an in-place delete stops part way on folders this user cannot delete
 * (root-owned Docker mount points). A failure renames everything back.
 */
function restoreSnapshot(state: UpdateState, log: (message: string) => void): void {
  assertSnapshotRestorable(state);
  const snapshotRoot = path.join(state.transactionRoot, 'snapshot');
  const staged: string[] = [];
  const moved: { swap: RestoreSwap; aside: boolean; staged: boolean }[] = [];
  let swaps: RestoreSwap[] = [];
  try {
    swaps = planRestore(state, snapshotRoot);
    for (const swap of swaps) {
      if (!swap.source) continue;
      staged.push(swap.staged);
      copyEntry(swap.source, swap.staged);
    }
    for (const swap of swaps) {
      const step = { swap, aside: false, staged: false };
      moved.push(step);
      if (lstatIfExists(swap.live)) {
        fs.renameSync(swap.live, swap.aside);
        step.aside = true;
      }
      if (swap.source) {
        fs.renameSync(swap.staged, swap.live);
        step.staged = true;
      }
    }
  } catch (err) {
    const stranded: string[] = [];
    for (const step of moved.reverse()) {
      try {
        if (step.staged) fs.renameSync(step.swap.live, step.swap.staged);
        if (step.aside) fs.renameSync(step.swap.aside, step.swap.live);
      } catch {
        const before = step.aside ? `; what was there before is at ${step.swap.aside}` : '';
        stranded.push(`${step.swap.live} is not as it was${before}`);
      }
    }
    for (const copy of staged) removeAll(copy);
    throw new Error(
      [
        `Could not restore the mutable-state snapshot: ${errorText(err)}`,
        stranded.length === 0
          ? 'Nothing was deleted: the live files are back where they were. The snapshot is complete.'
          : `Some live files could not be put back: ${stranded.join('; ')}. The snapshot is complete.`,
      ].join('\n'),
    );
  }
  for (const { aside } of swaps) {
    if (!removeAll(aside)) {
      log(
        `Could not delete all of ${aside} (usually folders Docker created as root). Remove it with: sudo rm -rf ${shellQuote(aside)}`,
      );
    }
  }
}

function containerBuildArgs(envFile: string, state: UpdateState): string[] | undefined {
  if (!hasChanged(state, 'container')) return undefined;
  const hardened = fs.existsSync(envFile) && /^NANOCLAW_HARDENED_IMAGE=true$/m.test(fs.readFileSync(envFile, 'utf8'));
  return ['container/build.sh', ...(hardened ? ['pull'] : [])];
}

function installAndBuild(root: string, state: UpdateState, runtime: UpdateRuntime): void {
  // On the live checkout this swaps node_modules under the running controller.
  // tsx compiles each later import with the esbuild it started with, which
  // refuses a binary of another version: callers load their modules first.
  runtime.runner.run('pnpm', ['install', '--frozen-lockfile'], root);
  runtime.runner.run('pnpm', ['run', 'build'], root);
  const container = containerBuildArgs(path.join(root, '.env'), state);
  if (container) runtime.runner.run('bash', container, root);
}

/**
 * The failure, the state it left, and the steps the rollback did not get to as
 * one fail-fast chain that is safe to re-run. The service start comes after it,
 * on its own, so neither a failed step nor a re-run happens under a live host.
 */
function manualRecovery(err: unknown, restored: boolean, state: UpdateState, runtime: UpdateRuntime): string {
  let container: string[] | undefined;
  try {
    // The build runs after the restore, so it follows the .env being restored.
    const envRoot = restored ? state.projectRoot : path.join(state.transactionRoot, 'snapshot');
    container = containerBuildArgs(path.join(envRoot, '.env'), state);
  } catch {
    container = ['container/build.sh'];
  }
  const steps = [
    `cd ${shellQuote(state.projectRoot)}`,
    ...(restored ? [] : [...manualRestoreSteps(state), gatewayRestartCommand(state.projectRoot)]),
    'pnpm install --frozen-lockfile && pnpm run build',
    ...(container ? [`bash ${container.join(' ')}`] : []),
  ];
  const start = state.service?.active ? startCommand(state.service, runtime.serviceEnv.uid) : undefined;
  return [
    errorText(err),
    `NanoClaw is stopped, with the code reset to ${state.originalHead.slice(0, 8)}. ` +
      'To finish the rollback by hand, run this (safe to run again if a step fails):',
    steps.map((step) => `  ${step}`).join(' &&\n'),
    ...(start ? [`When it succeeds, start NanoClaw: ${start}`] : []),
  ].join('\n');
}

// The startup breaker predates the updater. Hosts write it before opening the DB.
// Clean shutdown removes it, but the directory change survives. Also check the
// file itself for a crash after overwriting an existing breaker. Other changes
// to directory entries conservatively invalidate the snapshot too.
function rollbackDataStamp(root: string): string | undefined {
  try {
    const data = path.join(root, 'data');
    return [data, path.join(data, 'circuit-breaker.json')]
      .map((file) => {
        const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
        return stat ? `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.size}` : 'absent';
      })
      .join('/');
  } catch {
    // An unreadable directory cannot establish that the service stayed down.
    return undefined;
  }
}

function recordStoppedRollback(state: UpdateState): void {
  state.rollbackDataStamp = rollbackDataStamp(state.projectRoot);
  if (!state.rollbackDataStamp) state.snapshotStale = true;
}

function rollbackDataChanged(state: UpdateState): boolean {
  return state.rollbackDataStamp !== undefined && state.rollbackDataStamp !== rollbackDataStamp(state.projectRoot);
}

const STALE_SNAPSHOT =
  'NanoClaw has run since the snapshot of this update was taken. ' +
  'Restoring it would replace newer data, so nothing was changed. ' +
  'Keep your current data and run the update again.';

function assertSnapshotFresh(state: UpdateState, runtime: UpdateRuntime): ServiceHandle {
  if (state.snapshotStale) throw new Error(STALE_SNAPSHOT);
  const running = runtime.detectService(state.projectRoot);
  // A rollback that failed after the reset prints steps that end with starting
  // NanoClaw by hand. Running on the old code again, it has written since the snapshot.
  // With no commit to move back to, the head says nothing about that.
  if (
    rollbackDataChanged(state) ||
    ((running.active || running.transitional) &&
      state.targetHead !== state.originalHead &&
      git(runtime, state.projectRoot, ['rev-parse', 'HEAD']) === state.originalHead)
  ) {
    state.snapshotStale = true;
    try {
      saveState(state);
    } catch {
      // A full disk can fail this write; the refusal below still protects the data.
    }
    throw new Error(STALE_SNAPSHOT);
  }
  return running;
}

async function rollbackLocal(state: UpdateState, runtime: UpdateRuntime): Promise<void> {
  if (!state.service) throw new Error('Update state has no captured service handle for rollback');
  const running = assertSnapshotFresh(state, runtime);
  // Fail closed while the service is still up and the checkout still at the new
  // head: a missing snapshot or a repointed symlink cannot be fixed by anything
  // below, and discovering it after the stop/reset leaves the operator with a
  // stopped service on old code and a forward-migrated database.
  assertSnapshotRestorable(state);
  // Stop via the captured handle so an under-reporting detection cannot skip it;
  // stopService is idempotent, so a host cutover already stopped is fine.
  const live = withRecordedNohupHost(state.service, state.projectRoot, runtime.serviceEnv);
  const wasRunning = running.active;
  await runtime.stopService(live);
  try {
    // Agent containers outlive the host's SIGTERM and still mount the data/ the restore replaces.
    await runtime.drainContainers(state.projectRoot);
  } catch (err) {
    // Nothing is reset yet: restart the host only if this rollback is what stopped it.
    if (wasRunning) runtime.startService(live, state.projectRoot);
    throw err;
  }
  git(runtime, state.projectRoot, ['reset', '--hard', state.originalHead]);
  let restored = false;
  try {
    restoreSnapshot(state, runtime.serviceEnv.log ?? (() => {}));
    restored = true;
    // Gateways survive cutover; their bind mounts still hold the replaced data/.
    runtime.restartGateways(state.projectRoot);
    installAndBuild(state.projectRoot, state, runtime);
  } catch (err) {
    recordStoppedRollback(state);
    const recovery = manualRecovery(err, restored, state, runtime);
    try {
      saveState(state);
    } catch {
      throw new Error(`${recovery}\nCould not save rollback state. Do not retry this update after starting NanoClaw.`);
    }
    throw new Error(recovery);
  }
  if (state.service?.active) {
    // Once the old service runs again the snapshot is out of date (#4605).
    // Saved first, so a controller killed during the health check leaves it marked.
    state.snapshotStale = true;
    state.rollbackDataStamp = undefined;
    try {
      saveState(state);
    } catch {
      // A full disk can fail this write; the service must still come back.
    }
    // A failed start keeps the mark: the host may have run and written before the command failed.
    runtime.startService(state.service, state.projectRoot);
    if (!(await runtime.verifyHealth(state.service, state.projectRoot))) {
      throw new Error('Rollback restored code and state, but the previous service failed health verification');
    }
  } else {
    recordStoppedRollback(state);
  }
  state.phase = 'rolled-back';
  state.completedAt = new Date().toISOString();
  saveState(state);
}

// A rollback's own failure must not hide the failure that started it.
async function rollbackAfter(cause: unknown, state: UpdateState, runtime: UpdateRuntime): Promise<void> {
  try {
    await rollbackLocal(state, runtime);
  } catch (err) {
    state.lastError = `${errorText(cause)}\nThe automatic rollback failed too: ${errorText(err)}`;
    saveState(state);
    throw new Error(state.lastError);
  }
}

export async function cutoverUpdate(
  projectRoot: string,
  id: string,
  runtime = createUpdateRuntime(),
): Promise<UpdateState> {
  // One cutover per transaction: its cleanup removes the temporary snapshot a
  // concurrent attempt may still be writing. The state is read again under
  // the lock, so a phase change by the other attempt is seen.
  const release = claimCutoverLock(loadState(projectRoot, id).transactionRoot);
  try {
    return await cutoverLocked(projectRoot, id, runtime);
  } finally {
    release();
  }
}

function forgetServiceStop(state: UpdateState): void {
  state.serviceStopped = undefined;
  try {
    saveState(state);
  } catch {
    // A full disk can fail this write; the caller's error names the cause.
  }
}

async function cutoverLocked(projectRoot: string, id: string, runtime: UpdateRuntime): Promise<UpdateState> {
  const state = loadState(projectRoot, id);
  if (state.phase !== 'validated') throw new Error(`Cannot cut over from ${state.phase}`);
  if (!state.targetHead) throw new Error('Validated update has no target commit');
  assertClean(runtime, state.projectRoot);
  if (git(runtime, state.projectRoot, ['rev-parse', 'HEAD']) !== state.originalHead) {
    throw new Error('Live checkout moved after the update was staged');
  }
  // Cutover measures again from here, so validate's report is out of date:
  // `status` must not show its "Snapshot fits" beside a refusal.
  state.snapshotSpace = undefined;
  try {
    // Re-check here too: validation may have run long ago, and this is the last
    // point before the stop/drain cycle that the snapshot walk depends on.
    assertMutableRootsResolvable(state.projectRoot);
    // Refuse a snapshot that cannot fit while the service and agents still run,
    // not after the stop and drain (#4478).
    clearSnapshotLeftovers(path.join(state.transactionRoot, 'snapshot'));
    assertSnapshotFits(state);
  } catch (err) {
    // Nothing stopped, so the phase stays; `status` still shows why it refused.
    state.lastError = err instanceof Error ? err.message : String(err);
    try {
      saveState(state);
    } catch {
      // A full disk can fail this write too; the error thrown below names the cause.
    }
    throw err;
  }

  const detected = runtime.detectService(state.projectRoot);
  // An attempt killed after it stopped the service left the flag set. If
  // nothing runs now, the service is down because of this update: keep the
  // handle recorded then, or finish would leave it off. Its pid is gone.
  const resumed = state.serviceStopped && state.service?.active && !detected.active && !detected.transitional;
  state.service = resumed ? { ...state.service!, pid: undefined } : detected;
  // An earlier attempt's snapshot stays the rollback point only while the
  // service has been down since it was taken. Running now, it is out of date.
  if (state.snapshot && (detected.active || detected.transitional || rollbackDataChanged(state))) {
    state.snapshotStale = true;
  }
  state.serviceStopped = true;
  // Saved before the stop, so a killed attempt leaves the handle for its retry.
  saveState(state);
  // Service first, containers second: with the host down nothing can spawn a
  // replacement, so the drain (which stops the labeled set itself) is
  // race-free. If it fails the catch below restarts the old service.
  try {
    // What runs now, not the recorded handle: its pid may belong to another process.
    await runtime.stopService(detected);
  } catch (err) {
    // Not stopped by this update, so the next attempt detects afresh.
    forgetServiceStop(state);
    throw err;
  }
  try {
    await runtime.drainContainers(state.projectRoot);
    state.snapshot = createSnapshot(state);
    state.snapshotStale = undefined;
    state.rollbackDataStamp = undefined;
    saveState(state);
    git(runtime, state.projectRoot, ['reset', '--hard', state.targetHead]);
    // From the live checkout, now exactly the validated commit, and before
    // installAndBuild: see there.
    const selection = state.gatewaySelection;
    const gateway = selection ? await runtime.loadGateway(state.projectRoot) : undefined;
    installAndBuild(state.projectRoot, state, runtime);
    if (selection && gateway) gateway.upsertEnvVar('NANOCLAW_GATEWAY_PROVIDER', selection, state.projectRoot);
    state.phase = 'cutover';
    state.lastError = undefined;
    saveState(state);
    return state;
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err);
    try {
      saveState(state);
    } catch {
      // A full disk can fail this write too. The old service must still come
      // back, and the error thrown below still names the cause.
    }
    if (state.snapshot && !state.snapshotStale) await rollbackAfter(err, state, runtime);
    else if (state.service.active) runtime.startService(state.service, state.projectRoot);
    // The old service is back (or was never running), so the next attempt detects afresh.
    forgetServiceStop(state);
    throw err;
  }
}

export function acknowledgeRequirement(
  projectRoot: string,
  id: string,
  requirementIdValue: string,
  status: 'succeeded' | 'failed',
  rollback: string | undefined,
): UpdateState {
  const state = loadState(projectRoot, id);
  if (state.phase !== 'cutover') throw new Error(`Cannot acknowledge requirements from ${state.phase}`);
  const requirement = state.requirements.find((item) => item.id === requirementIdValue);
  if (!requirement) throw new Error(`Unknown requirement: ${requirementIdValue}`);
  requirement.status = status;
  if (rollback) requirement.rollback = rollback;
  saveState(state);
  return state;
}

export async function finishUpdate(
  projectRoot: string,
  id: string,
  runtime = createUpdateRuntime(),
): Promise<UpdateState> {
  const state = loadState(projectRoot, id);
  if (state.phase !== 'cutover') throw new Error(`Cannot finish from ${state.phase}`);
  const unresolved = state.requirements.filter((requirement) => requirement.status !== 'succeeded');
  if (unresolved.length > 0) throw new Error(`Unresolved migrations: ${unresolved.map((item) => item.id).join(', ')}`);
  assertClean(runtime, state.projectRoot, 'Cut-over checkout');
  // A retry after manual recovery must not erase the target that distinguishes a rollback from a no-op update.
  assertSnapshotFresh(state, runtime);
  state.targetHead = git(runtime, state.projectRoot, ['rev-parse', 'HEAD']);
  state.changedFiles = git(runtime, state.projectRoot, ['diff', '--name-only', state.originalHead, state.targetHead])
    .split('\n')
    .filter(Boolean);
  saveState(state);

  try {
    runtime.runner.run(
      'pnpm',
      ['exec', 'tsx', 'scripts/upgrade-state.ts', 'set', '', 'update-nanoclaw'],
      state.projectRoot,
    );
    if (state.channel) stampChannel(state.projectRoot, { channel: state.channel, ref: state.upstreamRef });
    if (state.service?.active) {
      runtime.startService(state.service, state.projectRoot);
      if (!(await runtime.verifyHealth(state.service, state.projectRoot))) {
        throw new Error('Updated service failed process/socket/CLI health verification');
      }
    }
    state.phase = 'complete';
    state.completedAt = new Date().toISOString();
    state.lastError = undefined;
    saveState(state);
    return state;
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err);
    saveState(state);
    await rollbackAfter(err, state, runtime);
    throw err;
  }
}

export async function rollbackUpdate(
  projectRoot: string,
  id: string,
  runtime = createUpdateRuntime(),
): Promise<UpdateState> {
  const state = loadState(projectRoot, id);
  if (!state.snapshot) throw new Error('This update has no mutable-state snapshot to restore');
  await rollbackLocal(state, runtime);
  return state;
}

function removeStageArtifacts(state: UpdateState, runtime: UpdateRuntime): void {
  const remove = tryGit(runtime, state.projectRoot, ['worktree', 'remove', '--force', state.stageRoot]);
  if (!remove.ok) {
    if (fs.existsSync(state.stageRoot)) throw new Error(`Could not remove staging worktree: ${remove.stdout}`);
    tryGit(runtime, state.projectRoot, ['worktree', 'prune']);
  }
  deleteBranch(runtime, state.projectRoot, state.stageBranch);
}

function deleteBranch(runtime: UpdateRuntime, projectRoot: string, branch: string): void {
  tryGit(runtime, projectRoot, ['branch', '-D', branch]);
  if (tryGit(runtime, projectRoot, ['rev-parse', '--verify', `refs/heads/${branch}`]).ok) {
    throw new Error(`Could not remove update branch: ${branch}`);
  }
}

function deleteTag(runtime: UpdateRuntime, projectRoot: string, tag: string): void {
  tryGit(runtime, projectRoot, ['tag', '-d', tag]);
  if (tryGit(runtime, projectRoot, ['rev-parse', '--verify', `refs/tags/${tag}`]).ok) {
    throw new Error(`Could not remove update tag: ${tag}`);
  }
}

export function cleanupUpdate(projectRoot: string, id: string, runtime = createUpdateRuntime()): UpdateState {
  const state = loadState(projectRoot, id);
  if (state.phase !== 'complete' && state.phase !== 'rolled-back') {
    throw new Error(`Cannot clean staging artifacts from ${state.phase}`);
  }
  removeStageArtifacts(state, runtime);
  state.stageCleanedAt = new Date().toISOString();
  saveState(state);
  return state;
}

export function pruneTransactions(
  projectRoot: string,
  keepId: string,
  dryRun: boolean,
  runtime = createUpdateRuntime(),
): PruneReport {
  const resolvedProjectRoot = fs.realpathSync(projectRoot);
  const root = realResolve(defaultTransactionsRoot(resolvedProjectRoot));
  const filesystemRoot = path.parse(root).root;
  if (root === filesystemRoot || root === resolvedProjectRoot || resolvedProjectRoot.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Unsafe transaction root: ${root}`);
  }
  const keep = loadState(resolvedProjectRoot, keepId);
  const terminal = new Set<UpdatePhase>(['complete', 'rolled-back', 'abandoned']);
  const removed: string[] = [];
  const retained: string[] = [];

  for (const id of fs.existsSync(root) ? fs.readdirSync(root).sort() : []) {
    const transactionRoot = path.join(root, id);
    if (!fs.lstatSync(transactionRoot).isDirectory()) continue;
    let state: UpdateState;
    try {
      state = JSON.parse(fs.readFileSync(statePath(transactionRoot), 'utf8')) as UpdateState;
    } catch {
      retained.push(id);
      continue;
    }
    const valid =
      state.schema === 'nanoclaw-update/v1' && hasSafeStatePaths(state, resolvedProjectRoot, transactionRoot, id);
    const olderThanKeep = Date.parse(state.createdAt) < Date.parse(keep.createdAt);
    if (!valid || id === keepId || !terminal.has(state.phase) || !olderThanKeep) {
      retained.push(id);
      continue;
    }
    removed.push(id);
    if (dryRun) continue;
    removeStageArtifacts(state, runtime);
    if (state.backupBranch !== keep.backupBranch) {
      deleteBranch(runtime, state.projectRoot, state.backupBranch);
    }
    if (state.backupTag !== keep.backupTag) {
      deleteTag(runtime, state.projectRoot, state.backupTag);
    }
    fs.rmSync(transactionRoot, { recursive: true, force: true });
  }

  return { schema: 'nanoclaw-update-prune/v1', keepId, dryRun, removed, retained };
}

export function abandonUpdate(projectRoot: string, id: string, runtime = createUpdateRuntime()): UpdateState {
  const state = loadState(projectRoot, id);
  if (state.phase === 'cutover') {
    // Only close a cutover already marked stale. Keep its snapshot, staging
    // tree and Git backups until the operator explicitly prunes older updates.
    if (state.snapshotStale !== true || !state.snapshot?.length) {
      throw new Error('Cannot abandon a cutover without a snapshot marked stale');
    }
  } else {
    if (!['conflict', 'prepared', 'validated'].includes(state.phase)) {
      throw new Error(`Cannot abandon an update after cutover (${state.phase})`);
    }
    removeStageArtifacts(state, runtime);
    deleteBranch(runtime, state.projectRoot, state.backupBranch);
    deleteTag(runtime, state.projectRoot, state.backupTag);
  }
  state.phase = 'abandoned';
  state.completedAt = new Date().toISOString();
  saveState(state);
  return state;
}

export function summarizeState(state: UpdateState): Record<string, unknown> {
  return {
    schema: state.schema,
    id: state.id,
    phase: state.phase,
    originalHead: state.originalHead,
    targetHead: state.targetHead,
    upstreamRef: state.upstreamRef,
    channel: state.channel,
    backupBranch: state.backupBranch,
    backupTag: state.backupTag,
    stageRoot: state.stageRoot,
    stageCleanedAt: state.stageCleanedAt,
    changedFiles: state.changedFiles,
    regeneratedLockfiles: state.regeneratedLockfiles,
    mergedManifests: state.mergedManifests,
    requirements: state.requirements,
    skillRefresh: state.skillRefresh,
    service: state.service,
    validation: state.validation,
    snapshotSpace: state.snapshotSpace,
    snapshotStale: state.snapshotStale,
    lastError: state.lastError,
    rollback:
      state.snapshot && !state.snapshotStale && !rollbackDataChanged(state)
        ? `pnpm exec tsx scripts/update-nanoclaw.ts rollback --id ${state.id}`
        : undefined,
  };
}
