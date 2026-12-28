import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  abandonUpdate,
  acknowledgeRequirement,
  cleanupUpdate,
  cutoverUpdate,
  finishUpdate,
  loadGatewayModules,
  loadState,
  prepareUpdate,
  pruneTransactions,
  rollbackUpdate,
  summarizeState,
  validateUpdate,
  type UpdateRuntime,
} from './transaction.js';
import { CUTOVER_STOP_CLI_TIMEOUT_MS, DRAIN_LIST_FORMAT, drainContainers, stopService } from './service.js';
import { getInstallSlug } from '../../src/install-slug.js';
import type { CommandRunner, ServiceHandle } from './service.js';

const roots: string[] = [];
let previousUpdateDir: string | undefined;

function temp(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function exec(cwd: string, command: string, args: string[]): string {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function write(root: string, rel: string, content: string): void {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function commit(root: string, message: string): string {
  exec(root, 'git', ['add', '.']);
  exec(root, 'git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', message]);
  return exec(root, 'git', ['rev-parse', 'HEAD']);
}

interface Fixture {
  install: string;
  originalHead: string;
  upstreamHead: string;
}

function writeOnecliSkill(root: string, payload: string): void {
  write(
    root,
    '.claude/skills/add-onecli/gateway.json',
    '{"kind":"onecli","label":"OneCLI","description":"Gateway","default":true}\n',
  );
  write(
    root,
    '.claude/skills/add-onecli/SKILL.md',
    [
      '---',
      'name: add-onecli',
      'description: Test gateway extraction.',
      '---',
      '',
      '```nc:copy',
      'payload/src/gateway-providers/onecli.ts -> src/gateway-providers/onecli.ts',
      '```',
      '',
      '```nc:append to:src/gateway-providers/installed.ts',
      "import './onecli.js';",
      '```',
      '',
    ].join('\n'),
  );
  write(
    root,
    '.claude/skills/add-onecli/scripts/detect.ts',
    "import fs from 'node:fs'; console.log(fs.readFileSync('.env', 'utf8').includes('ONECLI_URL=') ? 'installed' : 'absent');\n",
  );
  write(root, '.claude/skills/add-onecli/payload/src/gateway-providers/onecli.ts', payload);
}

function createForkFixture(
  options: {
    agentRunner?: boolean | 'type-error';
    breaking?: boolean;
    gatewayExtraction?: boolean;
    gatewayPayloadOnly?: boolean | 'other';
    otherSkillOnly?: boolean;
  } = {},
): Fixture {
  const seed = temp('nanoclaw-update-seed-');
  exec(seed, 'git', ['init', '-b', 'main']);
  write(seed, 'package.json', '{"name":"nanoclaw-test","version":"2.1.54"}\n');
  // Mirrors the shipped .gitignore: the bare `data` entry is what lets an
  // operator point the root at external storage with a symlink without
  // `assertClean` refusing the cutover. `.tmp-*` covers restore leftovers.
  write(seed, '.gitignore', 'data/\ndata\n.env\nstart-nanoclaw.sh\nnanoclaw.pid\n.tmp-*\n');
  write(seed, 'pnpm-lock.yaml', 'lockfileVersion: 9\n');
  write(seed, 'src/channels/index.ts', "import './cli.js';\n");
  write(seed, 'src/providers/index.ts', '');
  write(seed, 'container/agent-runner/src/providers/index.ts', "import './claude.js';\n");
  write(seed, 'versions.json', '{"agent-image":"example@sha256:old"}\n');
  write(seed, 'CHANGELOG.md', '# Changelog\n');
  write(seed, 'src/value.ts', 'export const value = "old";\n');
  if (options.agentRunner) {
    write(seed, 'container/Dockerfile', 'ARG BUN_VERSION=1.4.4\n');
    write(
      seed,
      'container/agent-runner/tsconfig.json',
      '{"compilerOptions":{"strict":true,"noEmit":true,"types":[]},"files":["src/value.ts"]}\n',
    );
  }
  if (options.gatewayPayloadOnly) {
    writeOnecliSkill(seed, "export const gateway = 'onecli-v1';\n");
    write(seed, 'src/gateway-providers/installed.ts', "// Installed gateway providers.\nimport './onecli.js';\n");
    write(seed, 'src/gateway-providers/onecli.ts', "export const gateway = 'onecli-v1';\n");
    write(
      seed,
      '.claude/skills/add-other/gateway.json',
      '{"kind":"other","label":"Other","description":"Gateway","default":false}\n',
    );
    write(
      seed,
      '.claude/skills/add-other/SKILL.md',
      '---\nname: add-other\n---\n\n```nc:copy\npayload/other.ts -> src/gateway-providers/other.ts\n```\n',
    );
    write(seed, '.claude/skills/add-other/payload/other.ts', "export const gateway = 'other-v1';\n");
  }
  commit(seed, 'base');

  const official = temp('nanoclaw-update-official-');
  fs.rmSync(official, { recursive: true });
  exec(path.dirname(official), 'git', ['clone', '--bare', seed, official]);
  const fork = temp('nanoclaw-update-fork-');
  fs.rmSync(fork, { recursive: true });
  exec(path.dirname(fork), 'git', ['clone', '--bare', official, fork]);

  // A payload-only upstream change touches nothing outside the skill directory.
  if (options.gatewayPayloadOnly === 'other') {
    write(seed, '.claude/skills/add-other/payload/other.ts', "export const gateway = 'other-v2';\n");
  } else if (options.gatewayPayloadOnly) {
    write(
      seed,
      '.claude/skills/add-onecli/payload/src/gateway-providers/onecli.ts',
      "export const gateway = 'onecli-v2';\n",
    );
  } else if (options.otherSkillOnly) {
    write(seed, '.claude/skills/customize/SKILL.md', '---\nname: customize\n---\n');
  } else {
    write(seed, 'src/value.ts', 'export const value = "new";\n');
  }
  if (options.agentRunner) {
    const value = options.agentRunner === 'type-error' ? '123' : '"new"';
    write(seed, 'container/agent-runner/src/value.ts', `export const value: string = ${value};\n`);
  }
  if (options.breaking) {
    fs.appendFileSync(
      path.join(seed, 'CHANGELOG.md'),
      '- [BREAKING] Test schema migration. Follow [the guide](docs/test-migration.md).\n',
    );
    write(seed, 'docs/test-migration.md', '# Test migration\n');
  }
  if (options.gatewayExtraction) {
    write(seed, 'src/gateway-providers/installed.ts', '// Installed gateway providers.\n');
    writeOnecliSkill(seed, "export const gateway = 'onecli';\n");
  }
  const upstreamHead = commit(seed, 'upstream update at same package version');
  exec(seed, 'git', ['remote', 'add', 'publish', official]);
  exec(seed, 'git', ['push', 'publish', 'main']);

  const install = temp('nanoclaw-update-install-');
  fs.rmSync(install, { recursive: true });
  exec(path.dirname(install), 'git', ['clone', fork, install]);
  exec(install, 'git', ['config', 'user.name', 'Test']);
  exec(install, 'git', ['config', 'user.email', 'test@example.com']);
  exec(install, 'git', ['remote', 'add', 'upstream', official]);
  exec(install, 'git', ['fetch', 'upstream']);
  write(install, 'local-customization.txt', 'keep me\n');
  const originalHead = commit(install, 'local customization');
  write(install, 'data/v2.db', 'old-schema');
  write(install, '.env', 'EXAMPLE=old\n');
  if (options.gatewayExtraction) fs.appendFileSync(path.join(install, '.env'), 'ONECLI_URL=http://127.0.0.1:10254\n');
  if (options.gatewayPayloadOnly) fs.appendFileSync(path.join(install, '.env'), 'NANOCLAW_GATEWAY_PROVIDER=onecli\n');
  write(install, 'start-nanoclaw.sh', '#!/bin/bash\nnode dist/index.js\n');
  write(install, 'nanoclaw.pid', '1234\n');
  return { install, originalHead, upstreamHead };
}

function fakeRuntime(
  install: string,
  options: { health?: boolean[]; migrateOnStart?: boolean } = {},
): { runtime: UpdateRuntime; events: string[] } {
  const events: string[] = [];
  const health = [...(options.health ?? [true])];
  const service: ServiceHandle = { mode: 'systemd-user', active: true, name: 'nanoclaw-test' };

  const runner: CommandRunner = {
    run(command, args, cwd = install) {
      if (command === 'git') return exec(cwd, command, args);
      events.push(`${command} ${args.join(' ')}`);
      if (command === 'pnpm' && args.includes('upgrade-state.ts')) {
        const head = exec(cwd, 'git', ['rev-parse', 'HEAD']);
        write(cwd, 'data/upgrade-state.json', JSON.stringify({ version: '2.1.54', commit: head, tree: 'test' }));
      }
      return '';
    },
    tryRun(command, args, cwd = install) {
      if (command === 'git') {
        try {
          return { ok: true, stdout: exec(cwd, command, args) };
        } catch (err) {
          return { ok: false, stdout: (err as { stdout?: Buffer }).stdout?.toString().trim() ?? '' };
        }
      }
      if (command === 'bun' && args[0] === '--version') return { ok: false, stdout: '' };
      return { ok: true, stdout: '' };
    },
  };

  const runtime: UpdateRuntime = {
    runner,
    serviceEnv: {
      platform: 'linux',
      home: os.homedir(),
      uid: process.getuid?.() ?? 0,
      runner,
      sleep: async () => {},
    },
    detectService: () => service,
    stopService: async (handle) => {
      if (handle.mode === 'unmanaged') throw new Error('refusing unmanaged service');
      events.push('service stop');
    },
    drainContainers: async () => {
      events.push('containers drained');
    },
    restartGateways: () => {
      events.push('gateways restarted');
    },
    // The fixtures are minimal repos with no setup/ tree; load this checkout's.
    loadGateway: () => loadGatewayModules(path.resolve(import.meta.dirname, '../..')),
    startService: () => {
      events.push('service start');
      if (options.migrateOnStart && fs.readFileSync(path.join(install, 'src/value.ts'), 'utf8').includes('new')) {
        fs.writeFileSync(path.join(install, 'data/v2.db'), 'forward-migrated-schema');
      }
    },
    verifyHealth: async () => health.shift() ?? true,
  };
  return { runtime, events };
}

// PATH stubs that record the pnpm, systemctl and docker calls a printed
// recovery chain makes; `docker ps` lists one gateway container.
function stubCommands(): { env: NodeJS.ProcessEnv; calls: () => string[] } {
  const bin = temp('nanoclaw-update-stubs-');
  const log = path.join(bin, 'calls.log');
  write(
    bin,
    'stub',
    '#!/bin/sh\nprintf \'%s\\n\' "$(basename "$0") $*" >> "$STUB_CALLS"\n' +
      'if [ "$(basename "$0")" = docker ] && [ "$1" = ps ]; then echo gw1; fi\n',
  );
  fs.chmodSync(path.join(bin, 'stub'), 0o755);
  for (const name of ['pnpm', 'systemctl', 'docker']) fs.symlinkSync('stub', path.join(bin, name));
  return {
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, STUB_CALLS: log },
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
  };
}

function recoveryChain(message: string): string {
  const chain = message.split('(safe to run again if a step fails):\n')[1] ?? '';
  return chain.split('\nWhen it succeeds, start NanoClaw: ')[0];
}

// Reports `free()` bytes free on every statfs; the snapshot space check is its only caller.
function fakeFreeSpace(free: () => number): void {
  const statfs = fs.statfsSync;
  vi.spyOn(fs, 'statfsSync').mockImplementation(((target: fs.PathLike) => ({
    ...statfs(target),
    bsize: 1,
    bavail: free(),
  })) as typeof fs.statfsSync);
}

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

function failSnapshotCopy(file: string): void {
  const copyFile = fs.copyFileSync;
  vi.spyOn(fs, 'copyFileSync').mockImplementation((source, destination, mode) => {
    if (String(source).endsWith(path.join('snapshot', file))) {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    }
    copyFile(source, destination, mode);
  });
}

afterEach(() => {
  if (previousUpdateDir === undefined) delete process.env.NANOCLAW_UPDATE_DIR;
  else process.env.NANOCLAW_UPDATE_DIR = previousUpdateDir;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('update-nanoclaw transaction end to end', () => {
  it('applies an implicit OneCLI skill before stamping the extracted gateway selection', async () => {
    const fixture = createForkFixture({ gatewayExtraction: true });
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const bin = temp('nanoclaw-update-bin-');
    const pnpm = path.join(bin, 'pnpm');
    // Runs the detector script, the last argument of `pnpm --silent exec tsx <script>`.
    write(bin, 'pnpm', `#!/bin/sh\nfor script; do :; done\nexec ${JSON.stringify(process.execPath)} "$script"\n`);
    fs.chmodSync(pnpm, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ''}`;
    const { runtime, events } = fakeRuntime(fixture.install);
    const loadGateway = runtime.loadGateway;
    runtime.loadGateway = (root) => {
      events.push('gateway loaded');
      return loadGateway(root);
    };

    try {
      let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
      state = await validateUpdate(fixture.install, state.id, runtime);
      const beforeCutover = events.length;
      state = await cutoverUpdate(fixture.install, state.id, runtime);

      expect(state.phase).toBe('cutover');
      // tsx compiles each import with the esbuild it started with, and the install can replace it.
      const cutover = events.slice(beforeCutover);
      expect(cutover).toContain('gateway loaded');
      expect(cutover.indexOf('gateway loaded')).toBeLessThan(cutover.indexOf('pnpm install --frozen-lockfile'));
      expect(fs.readFileSync(path.join(fixture.install, 'src/gateway-providers/installed.ts'), 'utf8')).toContain(
        "import './onecli.js';",
      );
      expect(fs.readFileSync(path.join(fixture.install, 'src/gateway-providers/onecli.ts'), 'utf8')).toContain(
        "gateway = 'onecli'",
      );
      expect(fs.readFileSync(path.join(fixture.install, '.env'), 'utf8')).toContain('NANOCLAW_GATEWAY_PROVIDER=onecli');
      state = await finishUpdate(fixture.install, state.id, runtime);
      expect(state.phase).toBe('complete');
    } finally {
      process.env.PATH = previousPath;
    }
  });

  it('refreshes the installed gateway when only its skill payload changed', async () => {
    const fixture = createForkFixture({ gatewayPayloadOnly: true });
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime } = fakeRuntime(fixture.install);

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    expect(state.changedFiles).toEqual(['.claude/skills/add-onecli/payload/src/gateway-providers/onecli.ts']);
    state = await validateUpdate(fixture.install, state.id, runtime);
    expect(state.skillRefresh?.selected).toEqual(['onecli']);
    state = await cutoverUpdate(fixture.install, state.id, runtime);

    expect(fs.readFileSync(path.join(fixture.install, 'src/gateway-providers/onecli.ts'), 'utf8')).toContain(
      "gateway = 'onecli-v2'",
    );
    const installed = fs.readFileSync(path.join(fixture.install, 'src/gateway-providers/installed.ts'), 'utf8');
    expect(installed.match(/onecli\.js/g)).toHaveLength(1);
    state = await finishUpdate(fixture.install, state.id, runtime);
    expect(state.phase).toBe('complete');
  });

  it('names the gateway and its flattened error when the gateway refresh fails (#4429)', async () => {
    const fixture = createForkFixture({ gatewayPayloadOnly: true });
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    fs.appendFileSync(
      path.join(fixture.install, '.claude/skills/add-onecli/SKILL.md'),
      "\n```nc:run effect:refresh\nprintf 'local\\nhook\\n' >&2; exit 3\n```\n",
    );
    commit(fixture.install, 'local gateway refresh hook');
    const { runtime } = fakeRuntime(fixture.install);

    const state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    const failure = await validateUpdate(fixture.install, state.id, runtime).then(
      () => 'resolved',
      (err: Error) => err.message,
    );

    const lines = failure.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('Gateway skill did not fully apply:');
    expect(lines[1]).toMatch(/^- onecli: .*local hook/);
  });

  it('skips a payload-only gateway refresh when the install has no gateway selected', async () => {
    const fixture = createForkFixture({ gatewayPayloadOnly: true });
    write(fixture.install, '.env', 'EXAMPLE=old\n');
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime } = fakeRuntime(fixture.install);

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    expect(state.phase).toBe('validated');
    expect(state.gatewaySelection).toBeUndefined();
    expect(state.skillRefresh?.selected).toEqual([]);
    expect(state.validation?.[0]).toMatch(/^gateway payload refresh skipped: /);
  });

  it("leaves the selected gateway alone when only another gateway's payload changed", async () => {
    const fixture = createForkFixture({ gatewayPayloadOnly: 'other' });
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime } = fakeRuntime(fixture.install);

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    expect(state.phase).toBe('validated');
    expect(state.gatewaySelection).toBeUndefined();
    expect(state.skillRefresh?.selected).toEqual([]);
  });

  it('reports a payload-only skip when the selected gateway is not in the catalog', async () => {
    const fixture = createForkFixture({ gatewayPayloadOnly: true });
    write(fixture.install, '.env', 'NANOCLAW_GATEWAY_PROVIDER=custom-gateway\n');
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime } = fakeRuntime(fixture.install);

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    expect(state.phase).toBe('validated');
    expect(state.gatewaySelection).toBeUndefined();
    expect(state.validation?.[0]).toBe('gateway payload refresh skipped: Unknown gateway provider: custom-gateway');
  });

  it('leaves gateway handling alone when only a non-gateway skill changed', async () => {
    const fixture = createForkFixture({ otherSkillOnly: true });
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime } = fakeRuntime(fixture.install);
    runtime.loadGateway = () => Promise.reject(new Error('gateway modules must not load'));

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    expect(state.phase).toBe('validated');
    expect(state.gatewaySelection).toBeUndefined();
  });

  it('refuses a detached checkout by naming where HEAD is and the fix, before it creates anything', () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime } = fakeRuntime(fixture.install);
    const refusal = () => {
      try {
        prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
      } catch (err) {
        return (err as Error).message;
      }
      return 'prepare did not throw';
    };
    // A taken name makes `git switch -c` fail, so the example must not read as the only name.
    const expected = (at: string) =>
      `Update needs a branch, but HEAD is detached at ${at}. Make a branch here with a name that is not taken yet, then run the update again. For example: git switch -c nanoclaw`;

    // `git checkout v2026.11.0` leaves an install like this.
    exec(fixture.install, 'git', ['tag', '-a', 'v9.9.9', '-m', 'release']);
    exec(fixture.install, 'git', ['checkout', '-q', '--detach', 'v9.9.9']);
    expect(refusal()).toBe(expected('tag v9.9.9'));

    exec(fixture.install, 'git', ['tag', '-d', 'v9.9.9']);
    const short = exec(fixture.install, 'git', ['rev-parse', '--short=8', 'HEAD']);
    expect(short.startsWith(fixture.originalHead.slice(0, 8))).toBe(true);
    expect(refusal()).toBe(expected(`commit ${short}`));

    expect(fs.readdirSync(process.env.NANOCLAW_UPDATE_DIR)).toEqual([]);
    expect(exec(fixture.install, 'git', ['branch', '--list', 'backup/*'])).toBe('');
    expect(exec(fixture.install, 'git', ['tag', '--list', 'pre-update-*'])).toBe('');
  });

  it('stages through official upstream, gates a migration, completes, and can restore code plus mutable state', async () => {
    const fixture = createForkFixture({ breaking: true });
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    expect(state.phase).toBe('prepared');
    expect(state.targetHead).not.toBe(fixture.originalHead);
    expect(exec(fixture.install, 'git', ['rev-parse', 'HEAD'])).toBe(fixture.originalHead);

    state = await validateUpdate(fixture.install, state.id, runtime);
    expect(state.phase).toBe('validated');
    expect(state.skillRefresh?.success).toBe(true);

    state = await cutoverUpdate(fixture.install, state.id, runtime);
    expect(state.phase).toBe('cutover');
    expect(fs.readFileSync(path.join(fixture.install, 'src/value.ts'), 'utf8')).toContain('new');
    expect(fs.readFileSync(path.join(fixture.install, 'local-customization.txt'), 'utf8')).toBe('keep me\n');
    expect(state.requirements).toHaveLength(1);

    state = acknowledgeRequirement(fixture.install, state.id, state.requirements[0].id, 'succeeded', undefined);
    state = await finishUpdate(fixture.install, state.id, runtime);
    expect(state.phase).toBe('complete');
    expect(events).toContain('service start');

    const stageRoot = state.stageRoot;
    const stageBranch = state.stageBranch;
    state = cleanupUpdate(fixture.install, state.id, runtime);
    expect(state.stageCleanedAt).toBeTruthy();
    expect(fs.existsSync(stageRoot)).toBe(false);
    expect(() => exec(fixture.install, 'git', ['rev-parse', '--verify', stageBranch])).toThrow();
    expect(fs.existsSync(path.join(state.transactionRoot, 'snapshot'))).toBe(true);

    fs.writeFileSync(path.join(fixture.install, 'data/v2.db'), 'post-update-data');
    fs.writeFileSync(path.join(fixture.install, 'start-nanoclaw.sh'), '#!/bin/bash\nexit 1\n');
    fs.writeFileSync(path.join(fixture.install, 'nanoclaw.pid'), '9999\n');
    runtime.detectService = () => ({ mode: 'unmanaged', active: true });
    const beforeRollback = events.length;
    state = await rollbackUpdate(fixture.install, state.id, runtime);
    expect(state.phase).toBe('rolled-back');
    // Gateways kept through cutover must be remounted onto the restored data/.
    const rollbackEvents = events.slice(beforeRollback);
    expect(rollbackEvents).toContain('gateways restarted');
    expect(rollbackEvents.indexOf('gateways restarted')).toBeLessThan(rollbackEvents.indexOf('service start'));
    expect(exec(fixture.install, 'git', ['rev-parse', 'HEAD'])).toBe(fixture.originalHead);
    expect(fs.readFileSync(path.join(fixture.install, 'data/v2.db'), 'utf8')).toBe('old-schema');
    expect(fs.readFileSync(path.join(fixture.install, '.env'), 'utf8')).toBe('EXAMPLE=old\n');
    expect(fs.readFileSync(path.join(fixture.install, 'start-nanoclaw.sh'), 'utf8')).toBe(
      '#!/bin/bash\nnode dist/index.js\n',
    );
    expect(fs.readFileSync(path.join(fixture.install, 'nanoclaw.pid'), 'utf8')).toBe('1234\n');
  });

  it('snapshots and restores symlinked mutable roots without replacing the link', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const externalRoot = temp('nanoclaw-external-data-');
    const externalData = path.join(externalRoot, 'data');
    const dataLink = path.join(fixture.install, 'data');
    fs.renameSync(dataLink, externalData);
    const relativeTarget = path.relative(fixture.install, externalData);
    fs.symlinkSync(relativeTarget, dataLink);
    const { runtime } = fakeRuntime(fixture.install);

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);

    const snapshotData = path.join(state.transactionRoot, 'snapshot', 'data');
    expect(fs.lstatSync(snapshotData).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(snapshotData, 'v2.db'), 'utf8')).toBe('old-schema');
    expect(state.snapshot?.find((entry) => entry.relativePath === 'data')?.symlinkTarget).toBe(relativeTarget);

    fs.writeFileSync(path.join(externalData, 'v2.db'), 'forward-migrated-schema');
    state = await rollbackUpdate(fixture.install, state.id, runtime);

    expect(state.phase).toBe('rolled-back');
    expect(fs.lstatSync(dataLink).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(dataLink)).toBe(relativeTarget);
    expect(fs.readFileSync(path.join(externalData, 'v2.db'), 'utf8')).toBe('old-schema');
  });

  it('restores a symlinked root whose directory inode cannot be removed', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const externalRoot = temp('nanoclaw-external-data-');
    const externalData = path.join(externalRoot, 'data');
    const dataLink = path.join(fixture.install, 'data');
    fs.renameSync(dataLink, externalData);
    const relativeTarget = path.relative(fixture.install, externalData);
    fs.symlinkSync(relativeTarget, dataLink);
    const { runtime } = fakeRuntime(fixture.install);

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);
    fs.writeFileSync(path.join(externalData, 'v2.db'), 'forward-migrated-schema');

    // A read-only parent stands in for the mount point an operator would
    // realistically point `data` at: the children can go, the inode cannot.
    const externalDataInode = fs.statSync(externalData).ino;
    fs.chmodSync(externalRoot, 0o555);
    try {
      state = await rollbackUpdate(fixture.install, state.id, runtime);
    } finally {
      fs.chmodSync(externalRoot, 0o755);
    }

    expect(state.phase).toBe('rolled-back');
    expect(fs.readFileSync(path.join(externalData, 'v2.db'), 'utf8')).toBe('old-schema');
    // Restored in place: same directory, so ownership and ACLs survive too.
    expect(fs.statSync(externalData).ino).toBe(externalDataInode);
    expect(fs.readlinkSync(dataLink)).toBe(relativeTarget);
  });

  it('a failed cutover restores all of data/ even when it holds folders this user cannot delete (#4003)', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    // Rootful Docker creates nested mount points (extra/<name>) as root. A
    // read-only `extra` stands in for that: the host user cannot delete `mount`.
    const sessions = path.join(fixture.install, 'data/v2-sessions');
    const extra = path.join(sessions, 'ag-1/sess-1/extra');
    fs.mkdirSync(path.join(extra, 'mount'), { recursive: true });
    for (const group of ['ag-1', 'ag-2', 'ag-3']) write(sessions, `${group}/sess-1/inbound.db`, `${group} messages`);
    const { runtime, events } = fakeRuntime(fixture.install);
    const logs: string[] = [];
    runtime.serviceEnv.log = (message) => logs.push(message);
    // The target build fails after the snapshot, as #4004's did; by then the
    // live tree holds the undeletable folder and data the rollback must undo.
    const baseRun = runtime.runner.run.bind(runtime.runner);
    runtime.runner.run = (command, args, cwd = fixture.install) => {
      if (command === 'pnpm' && args[1] === 'build') {
        if (fs.readFileSync(path.join(fixture.install, 'src/value.ts'), 'utf8').includes('new')) {
          fs.writeFileSync(path.join(fixture.install, 'data/v2.db'), 'forward-migrated-schema');
          fs.chmodSync(extra, 0o555);
          throw new Error('target build failed');
        }
      }
      return baseRun(command, args, cwd);
    };
    const leftovers = () => fs.readdirSync(fixture.install).filter((name) => name.startsWith('.tmp-'));

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    try {
      await expect(cutoverUpdate(fixture.install, state.id, runtime)).rejects.toThrow('target build failed');

      expect(loadState(fixture.install, state.id).phase).toBe('rolled-back');
      expect(events.at(-1)).toBe('service start');
      expect(fs.readFileSync(path.join(fixture.install, 'data/v2.db'), 'utf8')).toBe('old-schema');
      for (const group of ['ag-1', 'ag-2', 'ag-3']) {
        expect(fs.readFileSync(path.join(sessions, `${group}/sess-1/inbound.db`), 'utf8')).toBe(`${group} messages`);
      }
      expect(fs.statSync(path.join(extra, 'mount')).isDirectory()).toBe(true);
      // Only the folder that could not be deleted is left, in a git-ignored
      // sibling the log names, so the next update still sees a clean tree.
      expect(leftovers()).toHaveLength(1);
      const leftover = path.join(fixture.install, leftovers()[0]);
      expect(fs.readdirSync(leftover)).toEqual(['v2-sessions']);
      expect(fs.readdirSync(path.join(leftover, 'v2-sessions'))).toEqual(['ag-1']);
      expect(fs.readdirSync(path.join(leftover, 'v2-sessions/ag-1/sess-1'))).toEqual(['extra']);
      expect(logs.join('\n')).toContain(`sudo rm -rf ${fs.realpathSync(leftover)}`);
      expect(exec(fixture.install, 'git', ['status', '--porcelain'])).toBe('');
    } finally {
      for (const name of leftovers()) {
        const locked = path.join(fixture.install, name, 'v2-sessions/ag-1/sess-1/extra');
        if (fs.existsSync(locked)) fs.chmodSync(locked, 0o755);
      }
      if (fs.existsSync(extra)) fs.chmodSync(extra, 0o755);
    }
  });

  it('a rollback that cannot copy the snapshot back touches no live file and says how to finish by hand', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    const baseRun = runtime.runner.run.bind(runtime.runner);
    runtime.runner.run = (command, args, cwd = fixture.install) => {
      if (command === 'pnpm' && args[1] === 'build') {
        if (fs.readFileSync(path.join(fixture.install, 'src/value.ts'), 'utf8').includes('new')) {
          fs.writeFileSync(path.join(fixture.install, 'data/v2.db'), 'forward-migrated-schema');
          // The disk fills up while the rollback copies the snapshot back.
          failSnapshotCopy(path.join('data', 'v2.db'));
          throw new Error('target build failed');
        }
      }
      return baseRun(command, args, cwd);
    };

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    let failure: Error | undefined;
    try {
      await cutoverUpdate(fixture.install, state.id, runtime);
    } catch (err) {
      failure = err as Error;
    } finally {
      vi.restoreAllMocks();
    }

    const snapshot = path.join(state.transactionRoot, 'snapshot');
    const message = failure?.message ?? '';
    expect(message).toContain('target build failed\nThe automatic rollback failed too: ');
    expect(message).toContain('Could not restore the mutable-state snapshot: ENOSPC');
    expect(message).toContain('Nothing was deleted');
    expect(message).toContain('NanoClaw is stopped');
    expect(message).toContain(`  cd ${state.projectRoot} &&\n  snapshot=${snapshot} &&\n`);
    expect(message).toMatch(
      /\n {2}move_aside data \.tmp-before-rollback-\w+-data && mkdir -p data && cp -af "\$snapshot"\/data\/\. data\/ &&\n/,
    );
    expect(loadState(fixture.install, state.id).lastError).toBe(message);
    // No live file was deleted or replaced, no copy was left behind, and the
    // service stays stopped rather than starting on a half-restored tree.
    expect(fs.readFileSync(path.join(fixture.install, 'data/v2.db'), 'utf8')).toBe('forward-migrated-schema');
    expect(fs.readdirSync(fixture.install).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
    expect(events.at(-1)).not.toBe('service start');
    expect(fs.readFileSync(path.join(snapshot, 'data/v2.db'), 'utf8')).toBe('old-schema');

    // The printed chain is fail-fast: a copy that fails starts nothing.
    const stubs = stubCommands();
    fs.chmodSync(path.join(snapshot, 'data/v2.db'), 0o000);
    try {
      expect(spawnSync('sh', ['-c', recoveryChain(message)], { env: stubs.env }).status).not.toBe(0);
    } finally {
      fs.chmodSync(path.join(snapshot, 'data/v2.db'), 0o644);
    }
    expect(stubs.calls()).toEqual([]);
    // Run again once the cause is gone, it finishes exactly what the rollback would have.
    expect(spawnSync('sh', ['-c', recoveryChain(message)], { env: stubs.env }).status).toBe(0);
    expect(fs.readFileSync(path.join(fixture.install, 'data/v2.db'), 'utf8')).toBe('old-schema');
    expect(fs.readFileSync(path.join(fixture.install, '.env'), 'utf8')).toBe('EXAMPLE=old\n');
    expect(stubs.calls()).toEqual([
      `docker ps -aq --filter label=nanoclaw-install=${getInstallSlug(state.projectRoot)} --filter label=nanoclaw-role=gateway`,
      'docker restart -t 10 gw1',
      'pnpm install --frozen-lockfile',
      'pnpm run build',
    ]);
    // The start is its own last step, never part of the re-runnable chain.
    expect(message).toMatch(/\nWhen it succeeds, start NanoClaw: .*systemctl --user start nanoclaw-test$/);
  });

  it('the printed recovery for a symlinked data/ restores into the same directory', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const externalData = path.join(temp('nanoclaw-external-data-'), 'data');
    const dataLink = path.join(fixture.install, 'data');
    fs.renameSync(dataLink, externalData);
    fs.symlinkSync(externalData, dataLink);
    const { runtime } = fakeRuntime(fixture.install);
    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);
    state = await finishUpdate(fixture.install, state.id, runtime);
    fs.writeFileSync(path.join(externalData, 'v2.db'), 'post-update-data');

    failSnapshotCopy(path.join('data', 'v2.db'));
    let message = '';
    try {
      await rollbackUpdate(fixture.install, state.id, runtime).catch((err: Error) => {
        message = err.message;
      });
    } finally {
      vi.restoreAllMocks();
    }
    expect(message).toContain('Nothing was deleted');
    expect(fs.readFileSync(path.join(externalData, 'v2.db'), 'utf8')).toBe('post-update-data');

    // A copy that fails part way stops the chain; the same chain then re-runs.
    const inode = fs.statSync(externalData).ino;
    const snapshotDb = path.join(state.transactionRoot, 'snapshot', 'data', 'v2.db');
    fs.chmodSync(snapshotDb, 0o000);
    try {
      expect(spawnSync('sh', ['-c', recoveryChain(message)], { env: stubCommands().env }).status).not.toBe(0);
    } finally {
      fs.chmodSync(snapshotDb, 0o644);
    }
    expect(spawnSync('sh', ['-c', recoveryChain(message)], { env: stubCommands().env }).status).toBe(0);
    expect(fs.readFileSync(path.join(externalData, 'v2.db'), 'utf8')).toBe('old-schema');
    // The live children went into one held-aside folder; the directory itself stayed.
    // One fresh folder per run: the first holds what was live, the second the failed run's copy.
    const held = fs.readdirSync(externalData).filter((name) => name !== 'v2.db');
    expect(held).toHaveLength(2);
    expect(held.every((name) => /^\.tmp-before-rollback-\w+-\w{6}$/.test(name))).toBe(true);
    const before = held.map((name) => path.join(externalData, name, 'v2.db')).filter((file) => fs.existsSync(file));
    expect(before.map((file) => fs.readFileSync(file, 'utf8'))).toEqual(['post-update-data']);
    expect(fs.statSync(externalData).ino).toBe(inode);
    expect(fs.readlinkSync(dataLink)).toBe(externalData);
  });

  it('a target the rollback cannot read still gets restore steps ahead of the start command', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const externalData = path.join(temp('nanoclaw-external-data-'), 'data');
    fs.renameSync(path.join(fixture.install, 'data'), externalData);
    fs.symlinkSync(externalData, path.join(fixture.install, 'data'));
    const { runtime } = fakeRuntime(fixture.install);
    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);
    state = await finishUpdate(fixture.install, state.id, runtime);

    fs.chmodSync(externalData, 0o000);
    let message = '';
    try {
      await rollbackUpdate(fixture.install, state.id, runtime).catch((err: Error) => {
        message = err.message;
      });
    } finally {
      fs.chmodSync(externalData, 0o755);
    }
    expect(message).toMatch(/Could not restore the mutable-state snapshot: EACCES/);
    const chain = recoveryChain(message);
    expect(chain.indexOf('cp -af "$snapshot"/data/.')).toBeGreaterThan(0);
    expect(message.indexOf('cp -af "$snapshot"/data/.')).toBeLessThan(message.indexOf('When it succeeds, start'));
  });

  it('the printed image step follows the .env being restored, not the unreadable live one', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const env = path.join(fixture.install, '.env');
    fs.writeFileSync(env, 'EXAMPLE=old\nNANOCLAW_HARDENED_IMAGE=true\n');
    const { runtime } = fakeRuntime(fixture.install);
    const baseRun = runtime.runner.run.bind(runtime.runner);
    runtime.runner.run = (command, args, cwd = fixture.install) => {
      if (command === 'pnpm' && args[1] === 'build') {
        if (fs.readFileSync(path.join(fixture.install, 'src/value.ts'), 'utf8').includes('new')) {
          fs.writeFileSync(env, 'EXAMPLE=new\n');
          fs.chmodSync(env, 0o000);
          failSnapshotCopy(path.join('data', 'v2.db'));
          throw new Error('target build failed');
        }
      }
      return baseRun(command, args, cwd);
    };
    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    // A change under container/ makes cutover and rollback rebuild the image.
    write(state.stageRoot, 'container/Dockerfile', 'FROM scratch\n');
    commit(state.stageRoot, 'container change');
    state = await validateUpdate(fixture.install, state.id, runtime);
    let message = '';
    try {
      await cutoverUpdate(fixture.install, state.id, runtime).catch((err: Error) => {
        message = err.message;
      });
    } finally {
      vi.restoreAllMocks();
      fs.chmodSync(env, 0o644);
    }
    expect(message).toContain('Nothing was deleted');
    expect(recoveryChain(message)).toMatch(/ &&\n {2}bash container\/build\.sh pull$/);
    expect(fs.readFileSync(env, 'utf8')).toBe('EXAMPLE=new\n');
  });

  it('restores overlapping roots once: .env symlinked into the data/ target', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const externalData = path.join(temp('nanoclaw-external-data-'), 'data');
    fs.renameSync(path.join(fixture.install, 'data'), externalData);
    fs.symlinkSync(externalData, path.join(fixture.install, 'data'));
    fs.renameSync(path.join(fixture.install, '.env'), path.join(externalData, 'config.env'));
    fs.symlinkSync(path.join(externalData, 'config.env'), path.join(fixture.install, '.env'));
    const { runtime } = fakeRuntime(fixture.install);
    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);
    state = await finishUpdate(fixture.install, state.id, runtime);
    fs.writeFileSync(path.join(externalData, 'config.env'), 'EXAMPLE=post-update\n');
    fs.writeFileSync(path.join(externalData, 'v2.db'), 'post-update-data');

    state = await rollbackUpdate(fixture.install, state.id, runtime);

    expect(state.phase).toBe('rolled-back');
    expect(fs.readFileSync(path.join(externalData, 'config.env'), 'utf8')).toBe('EXAMPLE=old\n');
    expect(fs.readFileSync(path.join(externalData, 'v2.db'), 'utf8')).toBe('old-schema');
    expect(fs.readdirSync(externalData).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
  });

  it('a restore that fails part way through the swap puts every live path back', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime } = fakeRuntime(fixture.install);
    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);
    state = await finishUpdate(fixture.install, state.id, runtime);
    fs.writeFileSync(path.join(fixture.install, 'data/v2.db'), 'post-update-data');
    fs.writeFileSync(path.join(fixture.install, '.env'), 'EXAMPLE=post-update\n');

    // .env swaps first; then data/ is moved aside but its copy cannot move in.
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).includes('.tmp-restore-') && String(to) === path.join(state.projectRoot, 'data')) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      rename(from, to);
    });
    try {
      await expect(rollbackUpdate(fixture.install, state.id, runtime)).rejects.toThrow(
        /EBUSY[\s\S]*Nothing was deleted[\s\S]*NanoClaw is stopped/,
      );
    } finally {
      vi.restoreAllMocks();
    }

    expect(fs.readFileSync(path.join(fixture.install, '.env'), 'utf8')).toBe('EXAMPLE=post-update\n');
    expect(fs.readFileSync(path.join(fixture.install, 'data/v2.db'), 'utf8')).toBe('post-update-data');
    expect(fs.readdirSync(fixture.install).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
    expect(loadState(fixture.install, state.id).phase).toBe('complete');
  });

  it('fails closed before stopping the service when the snapshot is gone', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);
    const headAfterCutover = exec(fixture.install, 'git', ['rev-parse', 'HEAD']);
    fs.rmSync(path.join(state.transactionRoot, 'snapshot'), { recursive: true, force: true });
    const stopsBefore = events.filter((event) => event === 'service stop').length;

    await expect(rollbackUpdate(fixture.install, state.id, runtime)).rejects.toThrow('Mutable-state snapshot missing');

    // Nothing was torn down: no extra stop, and the checkout is still at the
    // new head rather than reset to old code with a forward-migrated database.
    expect(events.filter((event) => event === 'service stop').length).toBe(stopsBefore);
    expect(exec(fixture.install, 'git', ['rev-parse', 'HEAD'])).toBe(headAfterCutover);
  });

  it('fails closed before restore when a mutable-root symlink changed after snapshot', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const externalRoot = temp('nanoclaw-external-data-');
    const externalData = path.join(externalRoot, 'data');
    const replacementData = path.join(externalRoot, 'replacement');
    const dataLink = path.join(fixture.install, 'data');
    fs.renameSync(dataLink, externalData);
    fs.mkdirSync(replacementData);
    fs.symlinkSync(path.relative(fixture.install, externalData), dataLink);
    const { runtime } = fakeRuntime(fixture.install);

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);
    fs.writeFileSync(path.join(fixture.install, '.env'), 'EXAMPLE=post-update\n');
    fs.unlinkSync(dataLink);
    fs.symlinkSync(path.relative(fixture.install, replacementData), dataLink);

    await expect(rollbackUpdate(fixture.install, state.id, runtime)).rejects.toThrow(
      'Mutable-state symlink changed after snapshot',
    );
    expect(fs.readFileSync(path.join(fixture.install, '.env'), 'utf8')).toBe('EXAMPLE=post-update\n');
    expect(fs.readlinkSync(dataLink)).toBe(path.relative(fixture.install, replacementData));
  });

  it('reports a dangling mutable-root symlink by name during validation', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const dataLink = path.join(fixture.install, 'data');
    fs.rmSync(dataLink, { recursive: true });
    fs.symlinkSync('../missing-nanoclaw-data', dataLink);
    const { runtime } = fakeRuntime(fixture.install);

    const state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);

    // Named up front, rather than a bare ENOENT after stop/drain has run.
    await expect(validateUpdate(fixture.install, state.id, runtime)).rejects.toThrow(
      /Mutable-state symlink points at a missing target:.*data -> \.\.\/missing-nanoclaw-data/,
    );
    const reloaded = loadState(fixture.install, state.id);
    expect(reloaded.phase).toBe('prepared');
    expect(reloaded.snapshot).toBeUndefined();
  });

  it('creates a lightweight backup tag even when tag.gpgsign is enabled', () => {
    const fixture = createForkFixture();
    // An operator with tag.gpgsign=true makes every `git tag` signed-annotated,
    // which needs a tag message and fails headless before anything is staged.
    exec(fixture.install, 'git', ['config', 'tag.gpgsign', 'true']);
    const { runtime } = fakeRuntime(fixture.install);

    const state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: fixture.upstreamHead }, runtime);

    expect(state.backupTag).toMatch(/^pre-update-/);
    // A lightweight ref points straight at the commit, not a tag object.
    expect(exec(fixture.install, 'git', ['cat-file', '-t', state.backupTag])).toBe('commit');
  });

  it('names each skill that failed to refresh and its error, keeping both ends of a long one (#4429)', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const long = 'x'.repeat(600);
    write(
      fixture.install,
      'src/channels/index.ts',
      `import './cli.js';\nimport './baz.js';\nimport './foo.js';\nimport './qux.js';\nimport './${long}.js';\n`,
    );
    write(
      fixture.install,
      '.claude/skills/add-baz/SKILL.md',
      "---\nname: add-baz\n---\n\n```nc:run effect:refresh\nprintf 'first\\n- bar: not a skill\\n' >&2; exit 3\n```\n",
    );
    write(fixture.install, '.claude/skills/add-foo/SKILL.md', '---\nname: add-foo\n---\n');
    // A command longer than the excerpt, with a short reason on stderr.
    write(
      fixture.install,
      '.claude/skills/add-qux/SKILL.md',
      `---\nname: add-qux\n---\n\n\`\`\`nc:run effect:refresh\n: ${'y'.repeat(600)}; printf 'fatal: missing %s\\n' compiler >&2; exit 1\n\`\`\`\n`,
    );
    commit(fixture.install, 'local channels the refresh cannot handle');
    const { runtime } = fakeRuntime(fixture.install);

    const state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    const failure = await validateUpdate(fixture.install, state.id, runtime).then(
      () => 'resolved',
      (err: Error) => err.message,
    );

    const lines = failure.split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe('Installed skills failed to refresh:');
    // Multi-line command output stays on its skill's line.
    expect(lines[1]).toMatch(/^- baz: .*first - bar: not a skill/);
    expect(lines[2]).toBe('- foo: Skill has no structured apply directives and cannot be refreshed headlessly');
    // The start names the command; the end keeps its stderr reason.
    expect(lines[3]).toMatch(/^- qux: .*Command failed: : y+…y+; printf .*fatal: missing compiler/);
    expect(lines[3]).toHaveLength('- qux: '.length + 501);
    const missing = `Missing .claude/skills/add-${long}/SKILL.md`;
    expect(lines[4]).toBe(`- ${long}: ${missing.slice(0, 200)}…${missing.slice(-300)}`);
    const reloaded = loadState(fixture.install, state.id);
    expect(reloaded.lastError).toBe(failure);
    expect(reloaded.phase).toBe('prepared');
    // The full text stays in the report.
    expect(reloaded.skillRefresh?.skills.find((skill) => skill.name === long)?.errors).toEqual([
      `Missing .claude/skills/add-${long}/SKILL.md`,
    ]);
  });

  it('only an explicitly abandoned stale cutover can be pruned after a newer update', async () => {
    const { install } = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(install, { health: [false, false, true] });
    const options = { projectRoot: install, upstreamRef: 'upstream/main' };
    const first = prepareUpdate(options, runtime);
    await validateUpdate(install, first.id, runtime);
    const cut = await cutoverUpdate(install, first.id, runtime);
    expect(() => abandonUpdate(install, first.id, runtime)).toThrow('Cannot abandon');
    expect(loadState(install, first.id).phase).toBe('cutover');

    // Both health checks fail. The old service resumes and receives a new message.
    await expect(finishUpdate(install, first.id, runtime)).rejects.toThrow('health verification');
    expect(summarizeState(loadState(install, first.id))).toMatchObject({ phase: 'cutover', snapshotStale: true });
    write(install, 'data/v2.db', 'new message');
    const next = prepareUpdate(options, runtime);
    await validateUpdate(install, next.id, runtime);
    await cutoverUpdate(install, next.id, runtime);
    const keep = await finishUpdate(install, next.id, runtime);
    expect(() => abandonUpdate(install, keep.id, runtime)).toThrow('Cannot abandon');
    expect(pruneTransactions(install, keep.id, false, runtime).retained).toContain(first.id);

    const before = events.length;
    const closed = abandonUpdate(install, first.id, runtime);
    expect(closed.phase).toBe('abandoned');
    expect(loadState(install, first.id).completedAt).toBeTruthy();
    expect(summarizeState(closed).rollback).toBeUndefined();
    await expect(rollbackUpdate(install, first.id, runtime)).rejects.toThrow('NanoClaw has run since');
    expect(fs.existsSync(cut.stageRoot)).toBe(true);
    expect(pruneTransactions(install, keep.id, true, runtime).removed).toEqual([first.id]);
    expect(fs.readFileSync(path.join(cut.transactionRoot, 'snapshot/data/v2.db'), 'utf8')).toBe('old-schema');
    expect(exec(install, 'git', ['rev-parse', cut.backupTag])).toBe(cut.originalHead);

    expect(pruneTransactions(install, keep.id, false, runtime).removed).toEqual([first.id]);
    expect(fs.existsSync(cut.transactionRoot)).toBe(false);
    expect(exec(install, 'git', ['tag', '--list', cut.backupTag])).toBe('');
    expect(exec(install, 'git', ['rev-parse', 'HEAD'])).toBe(keep.targetHead);
    expect(fs.readFileSync(path.join(install, 'data/v2.db'), 'utf8')).toBe('new message');
    expect(events.slice(before)).toEqual([]);
    expect((await rollbackUpdate(install, keep.id, runtime)).phase).toBe('rolled-back');
    expect(fs.readFileSync(path.join(install, 'data/v2.db'), 'utf8')).toBe('new message');
  }, 30_000);

  it('prunes only older terminal transactions and keeps the selected rollback point', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime } = fakeRuntime(fixture.install);

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);
    state = await finishUpdate(fixture.install, state.id, runtime);

    const oldId = '20000101000000-old';
    const oldRoot = path.join(process.env.NANOCLAW_UPDATE_DIR!, oldId);
    fs.mkdirSync(oldRoot, { recursive: true });
    fs.writeFileSync(
      path.join(oldRoot, 'state.json'),
      JSON.stringify({
        ...state,
        id: oldId,
        transactionRoot: oldRoot,
        phase: 'rolled-back',
        createdAt: '2000-01-01T00:00:00.000Z',
        stageRoot: path.join(oldRoot, 'worktree'),
        stageBranch: `update-nanoclaw/${oldId}`,
      }),
    );
    const pendingId = '20000101000001-pending';
    const pendingRoot = path.join(process.env.NANOCLAW_UPDATE_DIR!, pendingId);
    fs.mkdirSync(pendingRoot, { recursive: true });
    fs.writeFileSync(
      path.join(pendingRoot, 'state.json'),
      JSON.stringify({
        ...state,
        id: pendingId,
        transactionRoot: pendingRoot,
        phase: 'prepared',
        createdAt: '2000-01-01T00:00:01.000Z',
        stageRoot: path.join(pendingRoot, 'worktree'),
        stageBranch: `update-nanoclaw/${pendingId}`,
      }),
    );
    const unsafeId = '20000101000002-unsafe';
    const unsafeRoot = path.join(process.env.NANOCLAW_UPDATE_DIR!, unsafeId);
    fs.mkdirSync(unsafeRoot, { recursive: true });
    fs.writeFileSync(
      path.join(unsafeRoot, 'state.json'),
      JSON.stringify({
        ...state,
        id: unsafeId,
        transactionRoot: unsafeRoot,
        phase: 'complete',
        createdAt: '2000-01-01T00:00:02.000Z',
        stageRoot: fixture.install,
        stageBranch: `update-nanoclaw/${unsafeId}`,
      }),
    );

    const preview = pruneTransactions(fixture.install, state.id, true, runtime);
    expect(preview.removed).toEqual([oldId]);
    expect(fs.existsSync(oldRoot)).toBe(true);

    const report = pruneTransactions(fixture.install, state.id, false, runtime);
    expect(report.removed).toEqual([oldId]);
    expect(fs.existsSync(oldRoot)).toBe(false);
    expect(fs.existsSync(pendingRoot)).toBe(true);
    expect(fs.existsSync(unsafeRoot)).toBe(true);
    expect(fs.existsSync(state.transactionRoot)).toBe(true);
  });

  it('automatically restores the old checkout and pre-migration DB when new-service health fails', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime } = fakeRuntime(fixture.install, { health: [false, true], migrateOnStart: true });

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);

    await expect(finishUpdate(fixture.install, state.id, runtime)).rejects.toThrow('health verification');
    expect(exec(fixture.install, 'git', ['rev-parse', 'HEAD'])).toBe(fixture.originalHead);
    expect(fs.readFileSync(path.join(fixture.install, 'data/v2.db'), 'utf8')).toBe('old-schema');
    expect(fs.existsSync(path.join(fixture.install, 'data/upgrade-state.json'))).toBe(false);
  });
  it('rolls back even though cutover already stopped the service (stale handle must not be re-stopped)', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);

    // A launchd-faithful RUNNER under the REAL stopService: `launchctl
    // bootout` of a not-loaded job fails with "Boot-out failed: 3: No such
    // process", exactly as it does live. The idempotency under test is
    // stopService's own contract, not a fake's.
    let running = true;
    const launchdRunner: CommandRunner = {
      run(command, args) {
        if (command === 'launchctl' && args[0] === 'bootout') {
          if (!running) {
            throw new Error(`Command failed: launchctl bootout ${args[1]}\nBoot-out failed: 3: No such process`);
          }
          running = false;
          events.push('service stop');
          return '';
        }
        if (command === 'launchctl' && args[0] === 'print' && !running) {
          throw Object.assign(new Error('Could not find service'), { status: 113 });
        }
        return '';
      },
      tryRun: () => ({ ok: true, stdout: '' }),
    };
    runtime.detectService = () => ({ mode: 'launchd', active: true, name: 'nanoclaw-test' });
    runtime.stopService = (handle) =>
      stopService(handle, {
        platform: 'darwin',
        home: os.homedir(),
        uid: 501,
        runner: launchdRunner,
        sleep: async () => {},
      });
    runtime.startService = () => {
      running = true;
      events.push('service start');
    };
    // Building the TARGET fails (post-reset tree contains 'new'); the
    // rollback's rebuild of the original tree succeeds.
    const baseRun = runtime.runner.run.bind(runtime.runner);
    runtime.runner.run = (command, args, cwd = fixture.install) => {
      if (command === 'pnpm' && args[1] === 'build') {
        if (fs.readFileSync(path.join(fixture.install, 'src/value.ts'), 'utf8').includes('new')) {
          throw new Error('target build failed');
        }
      }
      return baseRun(command, args, cwd);
    };

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    await expect(cutoverUpdate(fixture.install, state.id, runtime)).rejects.toThrow('target build failed');

    state = loadState(fixture.install, state.id);
    expect(state.phase).toBe('rolled-back');
    expect(exec(fixture.install, 'git', ['rev-parse', 'HEAD'])).toBe(fixture.originalHead);
    // Exactly one stop (cutover's own); the rollback re-detected a stopped
    // service instead of re-stopping the stale captured handle.
    expect(events.filter((event) => event === 'service stop')).toHaveLength(1);
    expect(events).toContain('service start');
    expect(running).toBe(true);
  });

  it('a rollback whose drain fails restarts the stopped service and changes nothing', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);
    state = await finishUpdate(fixture.install, state.id, runtime);
    const updatedHead = exec(fixture.install, 'git', ['rev-parse', 'HEAD']);

    runtime.drainContainers = async () => {
      throw new Error('Cannot inspect active NanoClaw containers with docker');
    };
    events.length = 0;
    await expect(rollbackUpdate(fixture.install, state.id, runtime)).rejects.toThrow('Cannot inspect');
    expect(events).toEqual(['service stop', 'service start']);
    expect(loadState(fixture.install, state.id).phase).toBe('complete');
    expect(exec(fixture.install, 'git', ['rev-parse', 'HEAD'])).toBe(updatedHead);
  });

  it('a failed rollback drain never starts a service that was already down (after cutover, before finish)', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);

    // Cutover left the service stopped; migrations may still be pending.
    runtime.detectService = () => ({ mode: 'systemd-user', active: false, name: 'nanoclaw-test' });
    runtime.drainContainers = async () => {
      throw new Error('Cannot inspect active NanoClaw containers with docker');
    };
    events.length = 0;
    await expect(rollbackUpdate(fixture.install, state.id, runtime)).rejects.toThrow('Cannot inspect');
    expect(events).not.toContain('service start');
    expect(loadState(fixture.install, state.id).phase).toBe('cutover');
  });

  it('nohup rollback stops the host started after cutover and drains containers before restoring data/', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    // Captured at cutover: the pre-update host, which cutover itself stops.
    const oldPid = spawnSync('node', ['-e', '']).pid;
    const definition = path.join(fixture.install, 'start-nanoclaw.sh');
    runtime.detectService = () => ({ mode: 'nohup', active: true, definition, pid: oldPid });
    runtime.stopService = async (handle) => {
      events.push(`service stop ${handle.pid}`);
      await stopService(handle, { ...runtime.serviceEnv, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
    };
    const proc = temp('nanoclaw-update-proc-');
    runtime.serviceEnv.procRoot = proc;
    runtime.drainContainers = async (root) => {
      events.push(`containers drained (db=${fs.readFileSync(path.join(root, 'data/v2.db'), 'utf8')})`);
    };

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    state = await cutoverUpdate(fixture.install, state.id, runtime);
    state = await finishUpdate(fixture.install, state.id, runtime);
    expect(state.phase).toBe('complete');

    // finish's start-nanoclaw.sh launched a new host and recorded only its pid.
    const live = spawn('sleep', ['30'], { stdio: 'ignore' });
    const exited = new Promise((resolve) => live.once('exit', resolve));
    try {
      fs.writeFileSync(path.join(fixture.install, 'nanoclaw.pid'), `${live.pid}\n`);
      const entrypoint = path.join(fs.realpathSync(fixture.install), 'dist', 'index.js');
      write(proc, `${live.pid}/cmdline`, `node\0${entrypoint}\0`);
      fs.writeFileSync(path.join(fixture.install, 'data/v2.db'), 'post-update-data');
      events.length = 0;

      state = await rollbackUpdate(fixture.install, state.id, runtime);
      expect(state.phase).toBe('rolled-back');
      expect(events.slice(0, 2)).toEqual([`service stop ${live.pid}`, 'containers drained (db=post-update-data)']);
      await expect(exited).resolves.toBeDefined();
      expect(fs.readFileSync(path.join(fixture.install, 'data/v2.db'), 'utf8')).toBe('old-schema');
    } finally {
      live.kill('SIGKILL');
    }
  });

  it("cutover stops the install's containers only after the service is down, and a container that will not stop restores the old service (#3828)", async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    // The REAL drain under a docker-faithful runner: one idle agent container
    // that only disappears once `docker stop` has been issued for it.
    let stopIssued = false;
    const docker: CommandRunner = {
      run: () => '',
      tryRun(command, args) {
        events.push(`${command} ${args.join(' ')}`);
        if (args[0] === 'stop') {
          stopIssued = true;
          return { ok: true, stdout: '' };
        }
        return { ok: true, stdout: stopIssued ? '' : 'idle111' };
      },
    };
    runtime.drainContainers = (root) =>
      drainContainers(root, {
        platform: 'linux',
        home: os.homedir(),
        uid: 1000,
        runner: docker,
        sleep: async () => {},
      });

    const prepared = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    await validateUpdate(fixture.install, prepared.id, runtime);
    const cut = await cutoverUpdate(fixture.install, prepared.id, runtime);
    expect(cut.phase).toBe('cutover');
    // state.projectRoot is realpathed (macOS tmp lives under /var → /private/var), so derive the slug from it.
    const slugValue = getInstallSlug(cut.projectRoot);
    const ps = `docker ps --filter label=nanoclaw-install=${slugValue} --format ${DRAIN_LIST_FORMAT}`;
    expect(events.indexOf('service stop')).toBeLessThan(events.indexOf(ps));
    expect(events.filter((e) => e.startsWith('docker '))).toEqual([ps, 'docker stop -t 10 idle111', ps]);

    // Failure path: a container that survives the stop. Same ordering, and the
    // transaction must restart the old service with the state still validated.
    const stuck = createForkFixture();
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const stuckRun = fakeRuntime(stuck.install);
    stuckRun.runtime.drainContainers = (root) =>
      drainContainers(
        root,
        {
          platform: 'linux',
          home: os.homedir(),
          uid: 1000,
          runner: { run: () => '', tryRun: () => ({ ok: true, stdout: 'stuck222' }) },
          sleep: async () => {},
        },
        0,
      );
    const stuckPrepared = prepareUpdate({ projectRoot: stuck.install, upstreamRef: 'upstream/main' }, stuckRun.runtime);
    await validateUpdate(stuck.install, stuckPrepared.id, stuckRun.runtime);
    await expect(cutoverUpdate(stuck.install, stuckPrepared.id, stuckRun.runtime)).rejects.toThrow(
      'Timed out waiting for NanoClaw containers to stop: stuck222',
    );
    expect(stuckRun.events.slice(-2)).toEqual(['service stop', 'service start']);
    const after = loadState(stuck.install, stuckPrepared.id);
    expect(after.phase).toBe('validated');
    expect(after.snapshot).toBeUndefined();
    expect(exec(stuck.install, 'git', ['rev-parse', 'HEAD'])).toBe(stuckPrepared.originalHead);
  });

  /** A validated update with the path of its cutover lock, for the lock tests below. */
  async function validatedWithLock() {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    const prepared = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    await validateUpdate(fixture.install, prepared.id, runtime);
    const root = loadState(fixture.install, prepared.id).transactionRoot;
    return { fixture, runtime, events, prepared, root, lock: path.join(root, 'cutover.lock') };
  }

  it('runs one cutover at a time per update, so a retry cannot delete the snapshot another attempt is writing', async () => {
    const { fixture, runtime, events, prepared, root, lock } = await validatedWithLock();

    // The first attempt holds at the service stop, past its cleanup and space check.
    const stop = runtime.stopService;
    let resume!: () => void;
    let stopped!: () => void;
    const reachedStop = new Promise<void>((r) => (stopped = r));
    runtime.stopService = async (handle) => {
      stopped();
      await new Promise<void>((r) => (resume = r));
      return stop(handle);
    };
    const first = cutoverUpdate(fixture.install, prepared.id, runtime);
    await reachedStop;
    expect(fs.existsSync(lock)).toBe(true);

    // Stands in for the copy the first attempt is building.
    const building = path.join(root, 'snapshot.new', 'data', 'v2.db');
    fs.mkdirSync(path.dirname(building), { recursive: true });
    fs.writeFileSync(building, 'in progress');
    const before = events.length;
    await expect(cutoverUpdate(fixture.install, prepared.id, runtime)).rejects.toThrow(
      /^Another cutover of this update is running \(pid \d+\)\. .* delete .*cutover\.lock and run cutover again\.$/,
    );
    // The second attempt touched nothing, and left the copy alone.
    expect(events.slice(before)).toEqual([]);
    expect(fs.readFileSync(building, 'utf8')).toBe('in progress');

    resume();
    expect((await first).phase).toBe('cutover');
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('takes over a cutover lock whose owner has exited', async () => {
    const { fixture, runtime, prepared, lock } = await validatedWithLock();
    // A pid no process has: the crashed attempt's lock.
    fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 1, nonce: 'dead', started: '' }));

    expect((await cutoverUpdate(fixture.install, prepared.id, runtime)).phase).toBe('cutover');
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.existsSync(`${lock}.takeover`)).toBe(false);
  });

  it('takes over a cutover lock whose pid now belongs to a process that started later', async () => {
    const { fixture, runtime, prepared, lock } = await validatedWithLock();
    // A live pid (this test's) with another start time: the pid was reused after the owner exited.
    // On Linux only the start tick differs, so the test reads the same boot as the live process.
    const bootId = (() => {
      try {
        return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      } catch {
        return '';
      }
    })();
    const started = process.platform === 'linux' && bootId ? `proc:${bootId}:1` : 'ps:Mon Jan  1 00:00:00 2001';
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce: 'reused', started }));

    expect((await cutoverUpdate(fixture.install, prepared.id, runtime)).phase).toBe('cutover');
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('restarts the service at finish when a cutover was killed after stopping it and then retried', async () => {
    const { fixture, runtime, events, prepared, lock } = await validatedWithLock();
    // A kill right after the stop: the attempt never returns, and none of its cleanup runs.
    const stop = runtime.stopService;
    const detect = runtime.detectService;
    runtime.detectService = (root) => ({ ...detect(root), pid: 1111 });
    let down = false;
    runtime.stopService = async (handle) => {
      await stop(handle);
      down = true;
      await new Promise(() => {});
    };
    void cutoverUpdate(fixture.install, prepared.id, runtime);
    await vi.waitFor(() => expect(down).toBe(true));
    expect(loadState(fixture.install, prepared.id).service).toMatchObject({ active: true, pid: 1111 });
    // The dead attempt's lock; taking one over is tested above.
    fs.rmSync(lock);

    // The retry finds the service down. A nohup pid file can still name the old pid.
    const stopped: ServiceHandle[] = [];
    runtime.stopService = async (handle) => {
      stopped.push(handle);
    };
    runtime.detectService = (root) => ({ ...detect(root), active: false, pid: 4242 });
    const cut = await cutoverUpdate(fixture.install, prepared.id, runtime);
    expect(cut.service?.active).toBe(true);
    expect(cut.service?.pid).toBeUndefined();
    // Nothing is stopped through the recorded handle: pid 1111 could be another process by now.
    expect(stopped).toEqual([expect.objectContaining({ active: false, pid: 4242 })]);

    const before = events.length;
    expect((await finishUpdate(fixture.install, prepared.id, runtime)).phase).toBe('complete');
    expect(events.slice(before)).toContain('service start');
  });

  it('stops a host that is running again when a killed cutover is retried', async () => {
    const { fixture, runtime, events, prepared, lock } = await validatedWithLock();
    const stop = runtime.stopService;
    const detect = runtime.detectService;
    runtime.detectService = (root) => ({ ...detect(root), pid: 1111 });
    let hung = false;
    runtime.stopService = async (handle) => {
      await stop(handle);
      hung = true;
      await new Promise(() => {});
    };
    void cutoverUpdate(fixture.install, prepared.id, runtime);
    await vi.waitFor(() => expect(hung).toBe(true));
    fs.rmSync(lock);

    // The operator started it again before the retry: that host, not the old pid, is stopped before the snapshot.
    runtime.detectService = (root) => ({ ...detect(root), pid: 2222 });
    const stopped: ServiceHandle[] = [];
    runtime.stopService = async (handle) => {
      stopped.push(handle);
      await stop(handle);
    };
    const before = events.length;
    const cut = await cutoverUpdate(fixture.install, prepared.id, runtime);
    expect(events.slice(before, before + 2)).toEqual(['service stop', 'containers drained']);
    expect(stopped).toEqual([expect.objectContaining({ active: true, pid: 2222 })]);
    expect(cut.service?.pid).toBe(2222);
  });

  it('restarts the service at finish when a cutover is retried after its automatic rollback failed', async () => {
    const { fixture, runtime, events, prepared } = await validatedWithLock();
    // The target build fails, then the rollback's own build of the old code fails too.
    const baseRun = runtime.runner.run.bind(runtime.runner);
    const failures = ['target build failed', 'old build failed'];
    runtime.runner.run = (command, args, cwd = fixture.install) => {
      if (command === 'pnpm' && args[1] === 'build' && failures.length > 0) throw new Error(failures.shift());
      return baseRun(command, args, cwd);
    };
    await expect(cutoverUpdate(fixture.install, prepared.id, runtime)).rejects.toThrow(
      'target build failed\nThe automatic rollback failed too: old build failed',
    );
    // The service is still down because of this update, so the flag and the handle stay.
    expect(loadState(fixture.install, prepared.id)).toMatchObject({
      phase: 'validated',
      serviceStopped: true,
      service: { active: true },
    });

    // The failed rollback did not start it either.
    expect(events).not.toContain('service start');

    // The retry finds nothing running, and detection names another unit.
    const detect = runtime.detectService;
    runtime.detectService = (root) => ({ ...detect(root), active: false, name: 'detected-on-retry' });
    expect(loadState(fixture.install, prepared.id).rollbackDataStamp).toBeDefined();
    const cut = await cutoverUpdate(fixture.install, prepared.id, runtime);
    expect(cut.rollbackDataStamp).toBeUndefined();
    expect(cut.service).toMatchObject({ active: true, name: 'nanoclaw-test' });

    // Finish starts the recorded handle, not the one the retry detected.
    const started: ServiceHandle[] = [];
    const start = runtime.startService;
    runtime.startService = (handle, root) => {
      started.push(handle);
      return start(handle, root);
    };
    expect((await finishUpdate(fixture.install, prepared.id, runtime)).phase).toBe('complete');
    expect(started).toEqual([expect.objectContaining({ mode: 'systemd-user', active: true, name: 'nanoclaw-test' })]);
  });

  it('does not restart a service the operator stopped after a cutover that could not stop it', async () => {
    const { fixture, runtime, events, prepared } = await validatedWithLock();
    const stop = runtime.stopService;
    runtime.stopService = async () => {
      throw new Error('stop failed');
    };
    await expect(cutoverUpdate(fixture.install, prepared.id, runtime)).rejects.toThrow('stop failed');
    expect(loadState(fixture.install, prepared.id).serviceStopped).toBeUndefined();

    runtime.stopService = stop;
    const detect = runtime.detectService;
    runtime.detectService = (root) => ({ ...detect(root), active: false });
    await cutoverUpdate(fixture.install, prepared.id, runtime);
    const before = events.length;
    expect((await finishUpdate(fixture.install, prepared.id, runtime)).phase).toBe('complete');
    expect(events.slice(before)).not.toContain('service start');
  });

  it('leaves a service the operator stopped between two cutover attempts stopped', async () => {
    const { fixture, runtime, events, prepared } = await validatedWithLock();
    // A first attempt that fails in the drain restarts the old service itself.
    const drain = runtime.drainContainers;
    runtime.drainContainers = async () => {
      throw new Error('drain failed');
    };
    await expect(cutoverUpdate(fixture.install, prepared.id, runtime)).rejects.toThrow('drain failed');
    expect(events.slice(-2)).toEqual(['service stop', 'service start']);

    runtime.drainContainers = drain;
    const detect = runtime.detectService;
    runtime.detectService = (root) => ({ ...detect(root), active: false });
    await cutoverUpdate(fixture.install, prepared.id, runtime);
    const before = events.length;
    expect((await finishUpdate(fixture.install, prepared.id, runtime)).phase).toBe('complete');
    expect(events.slice(before)).not.toContain('service start');
  });

  it('refuses, and deletes nothing, when the cutover lock cannot be read', async () => {
    const { fixture, runtime, events, prepared, lock } = await validatedWithLock();
    fs.writeFileSync(lock, 'not json');

    const before = events.length;
    await expect(cutoverUpdate(fixture.install, prepared.id, runtime)).rejects.toThrow(
      /^Cannot read the cutover lock /,
    );
    expect(events.slice(before)).toEqual([]);
    expect(fs.readFileSync(lock, 'utf8')).toBe('not json');
  });

  it('refuses a snapshot that will not fit before stopping the service or any agent, then cuts over once space is freed (#4478)', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    const prepared = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    await validateUpdate(fixture.install, prepared.id, runtime);
    let free = 100 * MIB;
    fakeFreeSpace(() => {
      events.push('space check');
      return free;
    });
    try {
      const before = events.length;
      await expect(cutoverUpdate(fixture.install, prepared.id, runtime)).rejects.toThrow(
        new RegExp(
          'Not enough free space for mutable-state snapshot: need 257 MiB \\(1 MiB of mutable state plus 256 MiB spare\\), ' +
            `have 100 MiB free in .*Free at least 157 MiB more.*` +
            'run this \\(its controller path is temporary: after a reboot, recreate the controller first\\): ' +
            `cd .+ && pnpm exec tsx .+/scripts/update-nanoclaw\\.ts'? prune --id ${prepared.id} --dry-run`,
        ),
      );
      // Nothing stopped, drained, reset or built.
      expect(events.slice(before)).toEqual(['space check']);
      let state = loadState(fixture.install, prepared.id);
      expect(state.phase).toBe('validated');
      expect(state.snapshot).toBeUndefined();
      // `status` says why it refused, without validate's older "Snapshot fits" beside it.
      expect(state.lastError).toMatch(/^Not enough free space for mutable-state snapshot: /);
      expect(state.snapshotSpace).toBeUndefined();
      expect(summarizeState(state).snapshotSpace).toBeUndefined();
      expect(exec(fixture.install, 'git', ['rev-parse', 'HEAD'])).toBe(prepared.originalHead);

      // Enough room: the usual flow, checked once before the stop and again after the drain.
      free = 10 * GIB;
      const retry = events.length;
      state = await cutoverUpdate(fixture.install, prepared.id, runtime);
      expect(state.phase).toBe('cutover');
      expect(state.lastError).toBeUndefined();
      expect(events.slice(retry, retry + 4)).toEqual([
        'space check',
        'service stop',
        'containers drained',
        'space check',
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('validate reports the snapshot size against free space, and a short disk never fails validation (#4478)', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime } = fakeRuntime(fixture.install);
    const prepared = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    // 40 MiB (sparse) the walk must count, on top of the fixture's few bytes.
    const pad = path.join(prepared.projectRoot, 'data', 'pad.bin');
    fs.writeFileSync(pad, '');
    fs.truncateSync(pad, 40 * MIB);
    let free = () => 10 * GIB;
    fakeFreeSpace(() => free());
    try {
      let state = await validateUpdate(fixture.install, prepared.id, runtime);
      expect(state.snapshotSpace).toMatchObject({ fits: true, freeBytes: 10 * GIB });
      expect(state.snapshotSpace?.neededBytes).toBeGreaterThan(296 * MIB);
      expect(state.snapshotSpace?.neededBytes).toBeLessThan(297 * MIB);
      expect(state.snapshotSpace?.summary).toMatch(
        /^Snapshot fits \(validate's estimate; cutover checks again\): need 297 MiB \(41 MiB of mutable state plus 256 MiB spare\), have 10\.0 GiB free in /,
      );
      expect(summarizeState(state).snapshotSpace).toEqual(state.snapshotSpace);

      // Exactly enough: both sides print the same, never "need 297 MiB, have 296 MiB".
      const needed = state.snapshotSpace!.neededBytes!;
      free = () => needed;
      state = await validateUpdate(fixture.install, prepared.id, runtime);
      expect(state.snapshotSpace?.fits).toBe(true);
      expect(state.snapshotSpace?.summary).toMatch(/need 297 MiB .*, have 297 MiB free in /);

      free = () => 100 * MIB;
      state = await validateUpdate(fixture.install, prepared.id, runtime);
      expect(state.phase).toBe('validated');
      expect(state.snapshotSpace?.fits).toBe(false);
      // The prune command comes last, so it can be copied as is.
      expect(state.snapshotSpace?.summary).toMatch(
        new RegExp(
          `^Cutover will refuse before it stops anything\\. Not enough free space .*prune --id ${state.id} --dry-run$`,
        ),
      );

      // A crashed copy that cutover would clear first. Its v2.db reports 300 MiB
      // of logical size; stat is stubbed for its allocated blocks, since
      // filesystems differ in how they store sparse files.
      const partial = path.join(prepared.transactionRoot, 'snapshot.new', 'data', 'v2.db');
      write(prepared.transactionRoot, 'snapshot.new/data/v2.db', 'partial');
      let leftoverBlocks = 0;
      const lstat = fs.lstatSync;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, options?: never) => {
        const stat = lstat(file, options);
        if (!stat || !/snapshot\.(new|prev)\/data\/v2\.db$/.test(String(file))) return stat;
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
          size: 300 * MIB,
          blocks: leftoverBlocks,
        });
      }) as typeof fs.lstatSync);
      // Sparse: deleting it frees next to nothing, so its size is not credited.
      state = await validateUpdate(fixture.install, prepared.id, runtime);
      expect(state.snapshotSpace).toMatchObject({ fits: false, freeBytes: 100 * MIB });
      // Allocated: it counts as free, but validate leaves it, as a cutover may be building it.
      leftoverBlocks = (300 * MIB) / 512;
      state = await validateUpdate(fixture.install, prepared.id, runtime);
      expect(state.snapshotSpace).toMatchObject({ fits: true, freeBytes: 400 * MIB });
      expect(state.snapshotSpace?.summary).toMatch(
        /^Snapshot fits \(validate's estimate; cutover checks again\): need 297 MiB .* have 400 MiB free in .*\. Free space counts 300 MiB a failed copy holds; cutover removes it first\.$/,
      );
      expect(fs.readFileSync(partial, 'utf8')).toBe('partial');

      // A crash between the renames: with `snapshot/` absent, `.prev` is the only
      // complete copy and cutover keeps it, so it is not free. Beside `snapshot/`, it is.
      fs.renameSync(
        path.join(prepared.transactionRoot, 'snapshot.new'),
        path.join(prepared.transactionRoot, 'snapshot.prev'),
      );
      state = await validateUpdate(fixture.install, prepared.id, runtime);
      expect(state.snapshotSpace).toMatchObject({ fits: false, freeBytes: 100 * MIB });
      fs.mkdirSync(path.join(prepared.transactionRoot, 'snapshot'));
      state = await validateUpdate(fixture.install, prepared.id, runtime);
      expect(state.snapshotSpace).toMatchObject({ fits: true, freeBytes: 400 * MIB });

      vi.mocked(fs.statfsSync).mockImplementation(() => {
        throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      });
      state = await validateUpdate(fixture.install, prepared.id, runtime);
      expect(state.phase).toBe('validated');
      expect(state.snapshotSpace).toEqual({
        fits: false,
        summary:
          'Could not measure the snapshot: EIO: i/o error. Cutover runs the same check before it stops anything.',
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('still refuses when the disk fills between the pre-stop check and the snapshot, and restarts the service though state cannot be saved (#4478)', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    const prepared = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    await validateUpdate(fixture.install, prepared.id, runtime);
    let free = 10 * GIB;
    fakeFreeSpace(() => {
      events.push('space check');
      return free;
    });
    // Full after the drain: no free bytes, and the state file cannot be written.
    runtime.drainContainers = async () => {
      events.push('containers drained');
      free = 0;
    };
    const writeFile = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (free === 0) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      writeFile(file, data, options);
    });
    try {
      const before = events.length;
      await expect(cutoverUpdate(fixture.install, prepared.id, runtime)).rejects.toThrow(
        'Not enough free space for mutable-state snapshot',
      );
      expect(events.slice(before)).toEqual([
        'space check',
        'service stop',
        'containers drained',
        'space check',
        'service start',
      ]);
      const state = loadState(fixture.install, prepared.id);
      expect(state.phase).toBe('validated');
      expect(state.snapshot).toBeUndefined();
      expect(fs.existsSync(path.join(state.transactionRoot, 'snapshot.new'))).toBe(false);
      expect(exec(fixture.install, 'git', ['rev-parse', 'HEAD'])).toBe(prepared.originalHead);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('drops validate\'s "Snapshot fits" when the disk runs short after the drain (#4478)', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    const prepared = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    let free = 10 * GIB;
    fakeFreeSpace(() => free);
    try {
      const validated = await validateUpdate(fixture.install, prepared.id, runtime);
      expect(validated.snapshotSpace?.fits).toBe(true);
      // Short after the drain, but with room left to save state.
      runtime.drainContainers = async () => {
        events.push('containers drained');
        free = 100 * MIB;
      };
      await expect(cutoverUpdate(fixture.install, prepared.id, runtime)).rejects.toThrow(
        'Not enough free space for mutable-state snapshot',
      );
      expect(events.slice(-1)).toEqual(['service start']);
      const state = loadState(fixture.install, prepared.id);
      expect(state.phase).toBe('validated');
      expect(state.lastError).toMatch(/have 100 MiB free/);
      expect(state.snapshotSpace).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("does not count a crashed attempt's partial snapshot against the pre-stop space check (#4478)", async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    const prepared = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    await validateUpdate(fixture.install, prepared.id, runtime);
    // A copy that died mid-way. The disk only has room once it is gone.
    const partial = path.join(prepared.transactionRoot, 'snapshot.new', 'data', 'v2.db');
    write(prepared.transactionRoot, 'snapshot.new/data/v2.db', 'partial');
    fakeFreeSpace(() => {
      events.push('space check');
      return fs.existsSync(partial) && fs.readFileSync(partial, 'utf8') === 'partial' ? 100 * MIB : 10 * GIB;
    });
    try {
      const before = events.length;
      const state = await cutoverUpdate(fixture.install, prepared.id, runtime);
      expect(state.phase).toBe('cutover');
      // The check that ran before the stop is the one that had to see the room.
      expect(events.slice(before, before + 2)).toEqual(['space check', 'service stop']);
      expect(fs.readFileSync(path.join(state.transactionRoot, 'snapshot', 'data/v2.db'), 'utf8')).toBe('old-schema');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('the pre-stop space check skips entries a live agent deletes or replaces mid-walk (#4478)', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    const prepared = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    await validateUpdate(fixture.install, prepared.id, runtime);
    fakeFreeSpace(() => {
      events.push('space check');
      return 10 * GIB;
    });
    // Until the service stops, data/ lists a journal that is gone by the time it is
    // stat'ed (ENOENT), and a child of what is now a file (ENOTDIR).
    let live = true;
    let vanished = 0;
    const stop = runtime.stopService;
    runtime.stopService = async (handle) => {
      live = false;
      await stop(handle);
    };
    const dataDir = path.join(prepared.projectRoot, 'data');
    const readdir = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: fs.PathLike, options?: never) => {
      const names = readdir(dir, options);
      if (!live || String(dir) !== dataDir) return names;
      vanished += 1;
      return [...names, 'inbound.db-journal', 'v2.db/child'];
    }) as typeof fs.readdirSync);
    try {
      const before = events.length;
      const state = await cutoverUpdate(fixture.install, prepared.id, runtime);
      expect(state.phase).toBe('cutover');
      // The walk met the vanished entries while the service ran, and still got to its check.
      expect(vanished).toBeGreaterThan(0);
      expect(events.slice(before, before + 2)).toEqual(['space check', 'service stop']);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('refuses before stopping anything when the pre-stop walk cannot read a folder (#4478)', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    const prepared = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    await validateUpdate(fixture.install, prepared.id, runtime);
    // Stubbed, not chmod 000: root reads any folder, so a real mode would pass in CI containers.
    const locked = path.join(prepared.projectRoot, 'data', 'locked');
    fs.mkdirSync(locked);
    const readdir = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: fs.PathLike, options?: never) => {
      if (String(dir) === locked) {
        throw Object.assign(new Error(`EACCES: permission denied, scandir '${locked}'`), { code: 'EACCES' });
      }
      return readdir(dir, options);
    }) as typeof fs.readdirSync);
    try {
      const before = events.length;
      // The message says which step failed; the code stays for callers that branch on it.
      await expect(cutoverUpdate(fixture.install, prepared.id, runtime)).rejects.toMatchObject({
        message: `Could not measure the mutable-state snapshot: EACCES: permission denied, scandir '${locked}'`,
        code: 'EACCES',
      });
      // Unlike a vanished entry, an unreadable one is not skipped: the copy would fail on it too.
      expect(events.slice(before)).toEqual([]);
      const state = loadState(fixture.install, prepared.id);
      expect(state.phase).toBe('validated');
      expect(state.snapshot).toBeUndefined();
      expect(state.lastError).toMatch(/^Could not measure the mutable-state snapshot: EACCES/);
      expect(exec(fixture.install, 'git', ['rev-parse', 'HEAD'])).toBe(prepared.originalHead);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("a retry that fails before its own snapshot keeps live state instead of restoring an earlier attempt's copy", async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    // First cutover: the target build fails and the rollback's health check
    // fails too. The phase stays validated, the snapshot entry list stays in
    // state, and the old service is running again.
    const { runtime, events } = fakeRuntime(fixture.install, { health: [false, true] });
    const baseRun = runtime.runner.run.bind(runtime.runner);
    runtime.runner.run = (command, args, cwd = fixture.install) => {
      if (command === 'pnpm' && args[1] === 'build') {
        if (fs.readFileSync(path.join(fixture.install, 'src/value.ts'), 'utf8').includes('new')) {
          throw new Error('target build failed');
        }
      }
      return baseRun(command, args, cwd);
    };
    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    await expect(cutoverUpdate(fixture.install, state.id, runtime)).rejects.toThrow();
    state = loadState(fixture.install, state.id);
    expect(state.phase).toBe('validated');
    expect(state.snapshot).toHaveLength(6);
    // The rollback started the old service, so its snapshot is out of date from here.
    expect(state.snapshotStale).toBe(true);

    // NanoClaw keeps running and writes new state.
    const db = path.join(fixture.install, 'data/v2.db');
    fs.writeFileSync(db, 'written-after-first-attempt');

    // A manual rollback would restore the old copy over it: refused, nothing touched.
    const beforeManual = events.length;
    await expect(rollbackUpdate(fixture.install, state.id, runtime)).rejects.toThrow('NanoClaw has run since');
    expect(events.slice(beforeManual)).toEqual([]);
    expect(fs.readFileSync(db, 'utf8')).toBe('written-after-first-attempt');

    // Second cutover: the disk fills while the snapshot is copied.
    const copy = fs.copyFileSync;
    vi.spyOn(fs, 'copyFileSync').mockImplementation(((source: fs.PathLike, destination: fs.PathLike, mode?: number) => {
      if (String(destination).includes('snapshot.new')) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      copy(source, destination, mode);
    }) as typeof fs.copyFileSync);
    try {
      const before = events.length;
      await expect(cutoverUpdate(fixture.install, state.id, runtime)).rejects.toThrow('ENOSPC');
      // No restore, reset or rebuild: only the old service comes back.
      expect(events.slice(before)).toEqual(['service stop', 'containers drained', 'service start']);
    } finally {
      vi.restoreAllMocks();
    }
    expect(fs.readFileSync(db, 'utf8')).toBe('written-after-first-attempt');
    const after = loadState(fixture.install, state.id);
    expect(after.phase).toBe('validated');
    expect(after.lastError).toContain('ENOSPC');
    expect(exec(fixture.install, 'git', ['rev-parse', 'HEAD'])).toBe(state.originalHead);
    // Still refused after the retry.
    await expect(rollbackUpdate(fixture.install, state.id, runtime)).rejects.toThrow('NanoClaw has run since');
    expect(fs.readFileSync(db, 'utf8')).toBe('written-after-first-attempt');
  });

  it('a finish retried after its rollback restarted the old service does not restore the snapshot again', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    // Health fails for the updated service, for the old one the rollback starts, and for the retry.
    const { runtime, events } = fakeRuntime(fixture.install, { health: [false, false, false] });
    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    await cutoverUpdate(fixture.install, state.id, runtime);
    await expect(finishUpdate(fixture.install, state.id, runtime)).rejects.toThrow();
    expect(loadState(fixture.install, state.id)).toMatchObject({ phase: 'cutover', snapshotStale: true });

    // The old service runs, unhealthy or not, and writes new state.
    const db = path.join(fixture.install, 'data/v2.db');
    fs.writeFileSync(db, 'written-after-the-rollback');

    const before = events.length;
    await expect(finishUpdate(fixture.install, state.id, runtime)).rejects.toThrow('NanoClaw has run since');
    expect(events.slice(before)).not.toContain('gateways restarted');
    expect(fs.readFileSync(db, 'utf8')).toBe('written-after-the-rollback');
  });

  it('a rollback whose start command fails keeps the snapshot marked, even with nothing running', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    await cutoverUpdate(fixture.install, state.id, runtime);

    // The start command fails and nothing runs afterwards. The host may still
    // have started, written and exited, so the snapshot is not trusted again.
    const detect = runtime.detectService;
    let up = true;
    runtime.detectService = (root) => ({ ...detect(root), active: up });
    runtime.stopService = async () => {
      events.push('service stop');
      up = false;
    };
    runtime.startService = () => {
      throw new Error('Failed to connect to bus');
    };
    const db = path.join(fixture.install, 'data', 'v2.db');
    await expect(rollbackUpdate(fixture.install, state.id, runtime)).rejects.toThrow('Failed to connect to bus');
    expect(loadState(fixture.install, state.id).snapshotStale).toBe(true);

    fs.writeFileSync(db, 'written-by-a-host-that-started-and-exited');
    const before = events.length;
    await expect(rollbackUpdate(fixture.install, state.id, runtime)).rejects.toThrow('NanoClaw has run since');
    expect(events.slice(before)).not.toContain('service stop');
    expect(fs.readFileSync(db, 'utf8')).toBe('written-by-a-host-that-started-and-exited');
  });

  async function simulateManualRestart(root: string, crash = false): Promise<void> {
    // Cross a filesystem clock tick even on Linux runners with coarse ctime.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const breaker = path.join(root, 'data/circuit-breaker.json');
    fs.writeFileSync(breaker, '{"attempt":2}');
    if (!crash) fs.unlinkSync(breaker);
  }

  it.each([
    ['running', 'rollback'],
    ['running', 'finish'],
    ['restarted then stopped', 'rollback'],
    ['restarted then stopped', 'finish'],
    ['restarted then crashed', 'rollback'],
    ['never restarted', 'rollback'],
  ])('a retry after a rollback build failure (%s, %s)', async (host, command) => {
    const retry = command === 'finish' ? finishUpdate : rollbackUpdate;
    const startedByHand = host !== 'never restarted';
    const fixture = createForkFixture();
    const breaker = path.join(fixture.install, 'data', 'circuit-breaker.json');
    if (host === 'restarted then crashed') fs.writeFileSync(breaker, '{"attempt":1}');
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install, { health: [!startedByHand] });
    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    await cutoverUpdate(fixture.install, state.id, runtime);

    // The rollback resets the code, then its build fails: the operator gets
    // steps to finish by hand, ending with starting NanoClaw.
    const baseRun = runtime.runner.run.bind(runtime.runner);
    let failBuild = true;
    runtime.runner.run = (command, args, cwd = fixture.install) => {
      if (command === 'pnpm' && args[1] === 'build' && failBuild) throw new Error('old build failed');
      return baseRun(command, args, cwd);
    };
    await expect(rollbackUpdate(fixture.install, state.id, runtime)).rejects.toThrow('start NanoClaw');
    expect(loadState(fixture.install, state.id).snapshotStale).toBeUndefined();
    failBuild = false;

    const detect = runtime.detectService;
    runtime.detectService = (root) => ({ ...detect(root), active: host === 'running' });
    const db = path.join(fixture.install, 'data', 'v2.db');
    fs.writeFileSync(db, 'written-after-the-failed-rollback');
    // A clean shutdown removes the breaker. A crash can leave an existing file overwritten.
    if (host === 'restarted then stopped' || host === 'restarted then crashed') {
      await simulateManualRestart(fixture.install, host === 'restarted then crashed');
      expect(summarizeState(loadState(fixture.install, state.id)).rollback).toBeUndefined();
    }
    const before = events.length;
    if (startedByHand) {
      await expect(retry(fixture.install, state.id, runtime)).rejects.toThrow(
        'Keep your current data and run the update again.',
      );
      expect(events.slice(before)).toEqual([]);
      expect(loadState(fixture.install, state.id).targetHead).toBe(state.targetHead);
      expect(fs.readFileSync(db, 'utf8')).toBe('written-after-the-failed-rollback');
      expect(loadState(fixture.install, state.id).snapshotStale).toBe(true);
      expect(summarizeState(loadState(fixture.install, state.id)).rollback).toBeUndefined();
    } else {
      const done = await retry(fixture.install, state.id, runtime);
      expect(done.phase).toBe('rolled-back');
      expect(fs.readFileSync(db, 'utf8')).toBe('old-schema');
    }
  });

  it.each([
    ['stopped by the first attempt', true, false],
    ['not running before the update', false, false],
    ['started and stopped by hand', true, true],
  ])(
    'a failed cutover retry restores the prior snapshot only if the service stayed down (%s)',
    async (_, wasRunning, restarted) => {
      const fixture = createForkFixture();
      previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
      process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
      // First cutover: the target build fails, and so does the rollback's own
      // build. NanoClaw stays down, so nothing is written after the snapshot.
      const { runtime, events } = fakeRuntime(fixture.install);
      const detect = runtime.detectService;
      if (!wasRunning) runtime.detectService = (root) => ({ ...detect(root), active: false });
      let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
      state = await validateUpdate(fixture.install, state.id, runtime);
      const baseRun = runtime.runner.run.bind(runtime.runner);
      const failures = ['target build failed', 'old build failed'];
      runtime.runner.run = (command, args, cwd = fixture.install) => {
        if (command === 'pnpm' && args[1] === 'build' && failures.length > 0) throw new Error(failures.shift());
        return baseRun(command, args, cwd);
      };
      await expect(cutoverUpdate(fixture.install, state.id, runtime)).rejects.toThrow('old build failed');
      expect(loadState(fixture.install, state.id).snapshotStale).toBeUndefined();

      const db = path.join(fixture.install, 'data/v2.db');
      fs.writeFileSync(db, restarted ? 'new messages' : 'half-restored');
      if (restarted) await simulateManualRestart(fixture.install);

      // Second cutover: nothing runs, and the disk fills while the snapshot is copied.
      runtime.detectService = (root) => ({ ...detect(root), active: false });
      const copy = fs.copyFileSync;
      vi.spyOn(fs, 'copyFileSync').mockImplementation(((
        source: fs.PathLike,
        destination: fs.PathLike,
        mode?: number,
      ) => {
        if (String(destination).includes('snapshot.new')) {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        copy(source, destination, mode);
      }) as typeof fs.copyFileSync);
      const before = events.length;
      try {
        await expect(cutoverUpdate(fixture.install, state.id, runtime)).rejects.toThrow('ENOSPC');
      } finally {
        vi.restoreAllMocks();
      }
      if (restarted) {
        expect(events.slice(before)).not.toContain('gateways restarted');
        expect(fs.readFileSync(db, 'utf8')).toBe('new messages');
        expect(loadState(fixture.install, state.id).snapshotStale).toBe(true);
        return;
      }
      // The earlier copy is still current: restore it, rebuild, and start the
      // old service if it ran before the update.
      expect(events.slice(before)).toEqual([
        'service stop',
        'containers drained',
        'service stop',
        'containers drained',
        'gateways restarted',
        'pnpm install --frozen-lockfile',
        'pnpm run build',
        ...(wasRunning ? ['service start'] : []),
      ]);
      expect(fs.readFileSync(db, 'utf8')).toBe('old-schema');
      expect(loadState(fixture.install, state.id).phase).toBe('rolled-back');
    },
  );

  it('a `docker stop` that stalls past its bound still lands cutover on the rollback path (review on #3873)', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    const { runtime, events } = fakeRuntime(fixture.install);
    let clock = 5_000_000;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      // Real drain, default 60 s bound, under a runner whose `stop` "hangs"
      // until the subprocess timeout and whose `ps` keeps listing the container.
      runtime.drainContainers = (root) =>
        drainContainers(root, {
          platform: 'linux',
          home: os.homedir(),
          uid: 1000,
          runner: {
            run: () => '',
            tryRun(command, args, _cwd, options) {
              events.push(`${command} ${args.join(' ')}`);
              if (args[0] === 'stop') {
                clock += options?.timeoutMs ?? CUTOVER_STOP_CLI_TIMEOUT_MS;
                return { ok: false, stdout: 'ETIMEDOUT' };
              }
              return { ok: true, stdout: 'hung444' };
            },
          },
          sleep: async () => {
            clock += 1_000;
          },
        });
      const prepared = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
      await validateUpdate(fixture.install, prepared.id, runtime);
      await expect(cutoverUpdate(fixture.install, prepared.id, runtime)).rejects.toThrow(
        'Timed out waiting for NanoClaw containers to stop: hung444 (docker stop failed: ETIMEDOUT)',
      );
      // Service was stopped, the drain gave up inside the bound, the old service came back.
      expect(events.slice(-1)).toEqual(['service start']);
      expect(events.filter((e) => e === 'service stop')).toHaveLength(1);
      const after = loadState(fixture.install, prepared.id);
      expect(after.phase).toBe('validated');
      expect(after.snapshot).toBeUndefined();
      expect(after.lastError).toContain('ETIMEDOUT');
      expect(exec(fixture.install, 'git', ['rev-parse', 'HEAD'])).toBe(prepared.originalHead);
    } finally {
      now.mockRestore();
    }
  });

  it('re-runs cutover after a failed rollback left a populated snapshot (read-only files must not EACCES)', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    // Mutable state containing a read-only file, the way git pack files are:
    // the first snapshot copies it 0444, and a naive re-snapshot cannot
    // overwrite its own previous copy.
    write(fixture.install, 'data/objects/pack-test.idx', 'immutable\n');
    fs.chmodSync(path.join(fixture.install, 'data/objects/pack-test.idx'), 0o444);

    // First cutover: target build fails, and the rollback ALSO fails (health
    // verification refuses) — phase stays validated with the snapshot
    // directory populated. That is the state a second attempt starts from.
    let failTargetBuild = true;
    const { runtime } = fakeRuntime(fixture.install, { health: [false, true] });
    const baseRun = runtime.runner.run.bind(runtime.runner);
    runtime.runner.run = (command, args, cwd = fixture.install) => {
      if (command === 'pnpm' && args[1] === 'build' && failTargetBuild) {
        if (fs.readFileSync(path.join(fixture.install, 'src/value.ts'), 'utf8').includes('new')) {
          throw new Error('target build failed');
        }
      }
      return baseRun(command, args, cwd);
    };

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    await expect(cutoverUpdate(fixture.install, state.id, runtime)).rejects.toThrow();
    state = loadState(fixture.install, state.id);
    expect(state.phase).toBe('validated');
    expect(fs.existsSync(path.join(state.transactionRoot, 'snapshot', 'data/objects/pack-test.idx'))).toBe(true);

    // Second attempt with the cause fixed: must re-snapshot over the
    // read-only remains of the first and complete.
    failTargetBuild = false;
    state = await cutoverUpdate(fixture.install, state.id, runtime);
    expect(state.phase).toBe('cutover');
  });

  it('a snapshot that fails midway on a RETRY keeps the complete earlier copy and leaves live state alone', async () => {
    const fixture = createForkFixture();
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');

    // Attempt 1: target build fails AND the rollback health-check refuses, so
    // the phase stays `validated` with a COMPLETE snapshot on disk — the
    // state a second attempt starts from.
    let failTargetBuild = true;
    const { runtime } = fakeRuntime(fixture.install, { health: [false, true] });
    const baseRun = runtime.runner.run.bind(runtime.runner);
    runtime.runner.run = (command, args, cwd = fixture.install) => {
      if (command === 'pnpm' && args[1] === 'build' && failTargetBuild) {
        if (fs.readFileSync(path.join(fixture.install, 'src/value.ts'), 'utf8').includes('new')) {
          throw new Error('target build failed');
        }
      }
      return baseRun(command, args, cwd);
    };

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);
    await expect(cutoverUpdate(fixture.install, state.id, runtime)).rejects.toThrow();
    state = loadState(fixture.install, state.id);
    expect(state.phase).toBe('validated');

    // Attempt 2's snapshot dies midway: an unreadable file that sorts BEFORE
    // v2.db makes copyEntry throw with the copy incomplete. The persisted
    // state still carries attempt 1's entry list, but the service has run
    // since (#4605): no automatic rollback, and the earlier copy stays COMPLETE.
    failTargetBuild = false;
    write(fixture.install, 'data/aaa-unreadable', 'secret');
    fs.chmodSync(path.join(fixture.install, 'data/aaa-unreadable'), 0o000);
    try {
      await expect(cutoverUpdate(fixture.install, state.id, runtime)).rejects.toThrow(/EACCES|permission denied/i);

      // Live mutable state survived untouched, and the complete prior
      // snapshot is back in place of the partial one.
      expect(fs.readFileSync(path.join(fixture.install, 'data/v2.db'), 'utf8')).toBe('old-schema');
      state = loadState(fixture.install, state.id);
      const snapshotDb = path.join(state.transactionRoot, 'snapshot', 'data/v2.db');
      expect(fs.existsSync(snapshotDb)).toBe(true);
      expect(fs.existsSync(path.join(state.transactionRoot, 'snapshot.prev'))).toBe(false);
      // A restore of the earlier copy would have removed the file planted since.
      expect(fs.existsSync(path.join(fixture.install, 'data/aaa-unreadable'))).toBe(true);
    } finally {
      // Nothing restores over live state here, so the planted file is still
      // there; make it readable again for cleanup.
      const planted = path.join(fixture.install, 'data/aaa-unreadable');
      if (fs.existsSync(planted)) fs.chmodSync(planted, 0o644);
    }
  });
});

describe('agent-runner typecheck during validate', () => {
  interface Call {
    command: string;
    args: string[];
    cwd?: string;
    timeoutMs?: number;
  }

  // Which Bun can run on this host. The typecheck is the real tsc; every
  // other command goes to the fake runtime.
  function bunRuntime(install: string, bun: { host: boolean; pnpm: boolean }) {
    const { runtime } = fakeRuntime(install);
    const calls: Call[] = [];
    const tsc = { output: '' };
    const { run, tryRun } = runtime.runner;
    runtime.runner.tryRun = (command, args, cwd, options) => {
      if (command === 'bun' && args[0] === '--version') {
        calls.push({ command, args, cwd });
        return bun.host ? { ok: true, stdout: '1.4.4' } : { ok: false, stdout: 'ENOENT' };
      }
      if (command === 'pnpm' && args.includes('dlx')) {
        calls.push({ command, args, cwd, timeoutMs: options?.timeoutMs });
        return bun.pnpm
          ? { ok: true, stdout: '1.4.4' }
          : { ok: false, stdout: 'ERR_PNPM_META_FETCH_FAIL\n GET https://registry.npmjs.org/bun: request failed' };
      }
      return tryRun(command, args, cwd, options);
    };
    runtime.runner.run = (command, args, cwd, options) => {
      if (command !== 'git') calls.push({ command, args, cwd });
      if (command === 'pnpm' && args[0] === 'exec' && args[1] === 'tsc') {
        try {
          return exec(cwd ?? install, path.resolve(import.meta.dirname, '../../node_modules/.bin/tsc'), args.slice(2));
        } catch (err) {
          tsc.output = String((err as { stdout?: Buffer | string }).stdout ?? '');
          throw err;
        }
      }
      return run(command, args, cwd, options);
    };
    return { runtime, calls, tsc };
  }

  function agentRunnerFixture(agentRunner: true | 'type-error' = true): Fixture {
    previousUpdateDir = process.env.NANOCLAW_UPDATE_DIR;
    process.env.NANOCLAW_UPDATE_DIR = temp('nanoclaw-update-state-');
    return createForkFixture({ agentRunner });
  }

  const runnerCalls = (calls: Call[]) =>
    calls.filter((call) => call.args.includes('install') && call.cwd?.endsWith('container/agent-runner'));
  const tscCalls = (calls: Call[]) => calls.filter((call) => call.args.includes('tsc'));

  it('typechecks with host Bun when the host has it', async () => {
    const fixture = agentRunnerFixture();
    const { runtime, calls } = bunRuntime(fixture.install, { host: true, pnpm: true });

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);

    expect(state.phase).toBe('validated');
    expect(state.validation).toContain('container dependencies and typecheck (host Bun)');
    expect(runnerCalls(calls).map((call) => [call.command, ...call.args].join(' '))).toEqual([
      'bun install --frozen-lockfile',
    ]);
    expect(tscCalls(calls)).toHaveLength(1);
    expect(calls.some((call) => call.args.includes('dlx'))).toBe(false);
  });

  it('typechecks with the pinned Bun through pnpm when the host has no Bun', async () => {
    const fixture = agentRunnerFixture();
    const { runtime, calls } = bunRuntime(fixture.install, { host: false, pnpm: true });

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);

    expect(state.phase).toBe('validated');
    expect(state.validation).toContain('container dependencies and typecheck (bun@1.4.4 via pnpm)');
    const probe = calls.find((call) => call.args.at(-1) === '--version' && call.command === 'pnpm');
    expect(probe?.args).toEqual(['--package=bun@1.4.4', 'dlx', 'bun', '--version']);
    expect(probe?.timeoutMs).toBeGreaterThan(0);
    expect(runnerCalls(calls).map((call) => [call.command, ...call.args].join(' '))).toEqual([
      'pnpm --package=bun@1.4.4 dlx bun install --frozen-lockfile',
    ]);
    expect(tscCalls(calls)).toHaveLength(1);
  });

  it('does not block the update when no Bun can run, and says the source went unchecked', async () => {
    const fixture = agentRunnerFixture();
    const { runtime, calls } = bunRuntime(fixture.install, { host: false, pnpm: false });

    let state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    state = await validateUpdate(fixture.install, state.id, runtime);

    expect(state.phase).toBe('validated');
    const line = state.validation?.find((check) => check.startsWith('agent-runner source NOT typechecked'));
    expect(line).toContain('no Bun on the host, and pnpm could not run bun@1.4.4: ERR_PNPM_META_FETCH_FAIL GET');
    expect(state.validation?.join('\n')).not.toMatch(/deferred|image build/);
    expect(runnerCalls(calls)).toEqual([]);
    expect(tscCalls(calls)).toEqual([]);
  });

  it.each([
    ['host Bun', { host: true, pnpm: false }],
    ['pnpm Bun', { host: false, pnpm: true }],
  ])('fails validate on a real type error with %s', async (_name, bun) => {
    const fixture = agentRunnerFixture('type-error');
    const { runtime, tsc } = bunRuntime(fixture.install, bun);

    const state = prepareUpdate({ projectRoot: fixture.install, upstreamRef: 'upstream/main' }, runtime);
    await expect(validateUpdate(fixture.install, state.id, runtime)).rejects.toThrow(
      /tsc -p container\/agent-runner\/tsconfig\.json --noEmit/,
    );

    expect(tsc.output).toContain("src/value.ts(1,14): error TS2322: Type 'number' is not assignable to type 'string'.");
    const after = loadState(fixture.install, state.id);
    expect(after.phase).toBe('prepared');
    expect(after.lastError).toContain('tsc -p container/agent-runner/tsconfig.json');
  });
});
