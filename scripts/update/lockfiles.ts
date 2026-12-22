import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { pinnedBunVersion } from '../provider-contract-verifier.js';
import { MANIFESTS, mergeManifest } from './manifests.js';
import type { CommandRunner } from './service.js';

/** Lockfiles the update can rebuild from the merged manifest, and where. */
const LOCKFILES: Record<string, { dir: string; manager: 'pnpm' | 'bun' }> = {
  'pnpm-lock.yaml': { dir: '.', manager: 'pnpm' },
  'container/agent-runner/bun.lock': { dir: 'container/agent-runner', manager: 'bun' },
};

const REGENERATE_TIMEOUT_MS = 10 * 60 * 1000;

export type LockfileOutcome =
  | { kind: 'none' }
  | { kind: 'mixed'; files: string[] }
  | { kind: 'blocked'; files: string[]; others: string[] }
  | { kind: 'resolved'; files: string[] }
  | { kind: 'failed'; files: string[]; message: string };

function isLockfile(file: string): boolean {
  return Object.hasOwn(LOCKFILES, file);
}

function lines(output: string): string[] {
  return output.split('\n').filter(Boolean);
}

function tail(output: string): string {
  return lines(output).slice(-15).join('\n') || '(no output)';
}

// Any length: conflict-marker-size sets it, and can change within the merge.
// No valid pnpm or bun lockfile starts a line with <, = or >.
const CONFLICT_MARKER = /^(<+|=+|>+)( |$)/m;

/** Lockfiles whose checkout or staged copy in the stage still has conflict markers. */
export function markedLockfiles(runner: CommandRunner, root: string): string[] {
  return Object.keys(LOCKFILES).filter((file) => {
    const target = path.join(root, file);
    const staged = runner.tryRun('git', ['show', `:${file}`], root);
    const copies = [fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '', staged.ok ? staged.stdout : ''];
    return copies.some((text) => CONFLICT_MARKER.test(text));
  });
}

/** Refuse a stage that would commit or install a lockfile with conflict markers. */
export function assertLockfilesUnmarked(runner: CommandRunner, root: string, upstreamRef: string): void {
  const marked = markedLockfiles(runner, root);
  if (marked.length === 0) return;
  throw new Error(
    `${marked.join(', ')} in the stage still has conflict markers. Never merge a lockfile by hand: ` +
      `take a clean copy (git checkout ${upstreamRef} -- <file>), regenerate it ` +
      '(pnpm install --lockfile-only, or bun install --lockfile-only in container/agent-runner), ' +
      'commit, then resume.',
  );
}

/** The pinned Bun writes the lockfile the image build reads with --frozen-lockfile. */
function regenerateCommand(runner: CommandRunner, root: string, file: string): [string, string[]] {
  const args = ['install', '--lockfile-only', '--ignore-scripts'];
  if (LOCKFILES[file].manager === 'pnpm') return ['pnpm', args];
  const version = pinnedBunVersion(root);
  const host = runner.tryRun('bun', ['--version'], root);
  if (host.ok && host.stdout.trim() === version) return ['bun', args];
  return ['pnpm', [`--package=bun@${version}`, 'dlx', 'bun', ...args]];
}

/** Paths besides the lockfiles that differ from the index, and untracked files. */
function otherChanges(
  runner: CommandRunner,
  root: string,
  files: string[],
): { modified: string[]; untracked: string[] } {
  const others = (args: string[]) =>
    runner
      .run('git', [...args, '-z'], root)
      .split('\0')
      .filter((file) => file && !files.includes(file));
  return {
    modified: others(['diff', '--name-only']),
    untracked: others(['ls-files', '--others', '--exclude-standard']),
  };
}

const MANUAL_STEPS =
  "To do it by hand in the stage: take upstream's copy (git checkout MERGE_HEAD -- <file>), regenerate it " +
  '(pnpm install --lockfile-only, or bun install --lockfile-only in container/agent-runner), ' +
  'git add it, commit, then resume. Never merge a lockfile by hand.';

/**
 * Resolve and stage each conflicted manifest where the install only changed
 * its own dependencies: one a skill added sorts next to ones upstream bumped,
 * which git reads as one changed block. Returns the manifests it staged.
 */
export function stageMergedManifests(runner: CommandRunner, root: string): string[] {
  if (!runner.tryRun('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], root).ok) return [];
  const unmerged = lines(runner.run('git', ['diff', '--name-only', '--diff-filter=U'], root));
  const staged: string[] = [];
  for (const file of unmerged.filter((name) => MANIFESTS.includes(name))) {
    const [base, ours, theirs] = [1, 2, 3].map((stage) => runner.tryRun('git', ['show', `:${stage}:${file}`], root));
    if (!base.ok || !ours.ok || !theirs.ok) continue;
    const text = mergeManifest(base.stdout, ours.stdout, theirs.stdout);
    if (text === undefined) continue;
    fs.writeFileSync(path.join(root, file), text);
    runner.run('git', ['add', '--', file], root);
    staged.push(file);
  }
  return staged;
}

/**
 * Finish a merge whose only conflicts are lockfiles: take upstream's copy (it
 * carries upstream's lockfile-only security bumps), let the package manager add
 * back local dependencies from the merged manifest, and commit. The lockfile
 * beside each of `manifests` (merged by stageMergedManifests) is regenerated
 * too, from git's merge of it. A failure before the commit puts the lockfile
 * conflict back as git left it.
 */
export function resolveLockfileConflicts(
  runner: CommandRunner,
  root: string,
  manifests: string[] = [],
): LockfileOutcome {
  if (!runner.tryRun('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], root).ok) return { kind: 'none' };
  const unmerged = lines(runner.run('git', ['diff', '--name-only', '--diff-filter=U'], root));
  const conflicted = unmerged.filter(isLockfile);
  // A `git add` with markers still in a lockfile drops it from the list above,
  // but upstream's copy fixes it the same way.
  const upstream = [...conflicted, ...markedLockfiles(runner, root).filter((file) => !conflicted.includes(file))];
  // A lockfile git merged cleanly can still miss what its merged manifest asks for.
  const beside = Object.keys(LOCKFILES).filter(
    (file) =>
      !upstream.includes(file) &&
      manifests.includes(path.posix.join(LOCKFILES[file].dir, 'package.json')) &&
      runner.tryRun('git', ['ls-files', '--error-unmatch', '--', file], root).ok,
  );
  const files = [...upstream, ...beside];
  if (files.length === 0 && (manifests.length === 0 || unmerged.length > 0)) return { kind: 'none' };
  if (conflicted.length < unmerged.length) return { kind: 'mixed', files };

  // The clean check refuses anything else anyway, and starting clean means
  // every later change besides the lockfiles is the package manager's.
  const dirty = otherChanges(runner, root, files);
  const others = [...dirty.modified, ...dirty.untracked];
  if (others.length > 0) return { kind: 'blocked', files, others };

  // A copy of the index keeps git's conflict stages, so a failure can restore them exactly.
  const index = path.resolve(root, runner.run('git', ['rev-parse', '--git-path', 'index'], root));
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-lockfiles-'));
  const backup = path.join(backupDir, 'index');
  fs.copyFileSync(index, backup);
  const listing = runner.run('git', ['ls-files', '--stage'], root);
  const fail = (reason: string): LockfileOutcome => {
    fs.copyFileSync(backup, index);
    const stray = otherChanges(runner, root, files);
    if (stray.modified.length > 0) runner.tryRun('git', ['checkout', '--', ...stray.modified], root);
    for (const file of stray.untracked) fs.rmSync(path.join(root, file), { force: true });
    if (upstream.length > 0) runner.tryRun('git', ['checkout', '-m', '--', ...upstream], root);
    if (beside.length > 0) runner.tryRun('git', ['checkout', '--', ...beside], root);
    return {
      kind: 'failed',
      files,
      message:
        manifests.length > 0
          ? `Merged the dependencies in ${manifests.join(', ')}, but regenerating ${files.join(', ')} failed: ${reason}\n${MANUAL_STEPS}`
          : `Only lockfiles conflicted (${files.join(', ')}), but regenerating them failed: ${reason}\n${MANUAL_STEPS}`,
    };
  };

  try {
    // Worktree only: the index keeps the conflict (or the marked copy), so a
    // run killed midway is still found and retried by the next resume.
    for (const file of upstream) {
      const theirs = conflicted.includes(file)
        ? runner.tryRun('git', ['checkout', '--theirs', '--', file], root)
        : runner.tryRun('git', ['restore', '--source=MERGE_HEAD', '--worktree', '--', file], root);
      if (!theirs.ok) return fail(`upstream has no ${file} to start from: ${tail(theirs.stdout)}`);
    }
    // A run killed midway may have left its own half-written copy.
    if (beside.length > 0) runner.run('git', ['checkout', '--', ...beside], root);
    for (const file of files) {
      let command: [string, string[]];
      try {
        command = regenerateCommand(runner, root, file);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
      const cwd = path.join(root, LOCKFILES[file].dir);
      const result = runner.tryRun(command[0], command[1], cwd, { timeoutMs: REGENERATE_TIMEOUT_MS });
      if (!result.ok) return fail(`${command[0]} ${command[1].join(' ')}:\n${tail(result.stdout)}`);
    }
    // A package manager that touched anything else did more than regenerate.
    const stray = otherChanges(runner, root, files);
    const indexChanged = runner.run('git', ['ls-files', '--stage'], root) !== listing;
    const what = [...stray.modified, ...stray.untracked, ...(indexChanged ? ['the git index'] : [])];
    if (what.length > 0) return fail(`it also changed ${what.join(', ')}`);

    if (files.length > 0) runner.run('git', ['add', '--', ...files], root);
    const marked = markedLockfiles(runner, root);
    if (marked.length > 0) return fail(`${marked.join(', ')} still has conflict markers`);
    const committed = runner.tryRun('git', ['commit', '--no-edit'], root);
    if (!committed.ok) {
      return {
        kind: 'failed',
        files,
        message:
          `Regenerated and staged ${files.join(', ')}, but the merge commit failed:\n${tail(committed.stdout)}\n` +
          'Commit the merge in the stage, then resume.',
      };
    }
  } finally {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
  return { kind: 'resolved', files };
}

/** What to tell the operator about lockfiles in a merge that stays conflicted. */
export function lockfileNote(outcome: LockfileOutcome): string | undefined {
  if (outcome.kind === 'failed') return outcome.message;
  if (outcome.kind === 'blocked') {
    const shown = outcome.others.slice(0, 10).join(', ');
    const more = outcome.others.length > 10 ? ` and ${outcome.others.length - 10} more` : '';
    return (
      `Did not regenerate ${outcome.files.join(', ')}: the stage has changes that are not added ` +
      `(${shown}${more}). git add or remove them, then resume.`
    );
  }
  if (outcome.kind === 'mixed') {
    return (
      `Do not edit ${outcome.files.join(', ')}: resolve and git add the other files, ` +
      'then run resume without committing. Resume regenerates the lockfiles and commits the merge.'
    );
  }
  return undefined;
}
