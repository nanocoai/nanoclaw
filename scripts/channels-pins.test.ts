import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { channelsPinProblems, checkChannels, report } from './channels-pins.js';
import { groupPins, scanSkill } from './skill-pins.js';

const SKILL = [
  '# Add chat', // 1
  '', // 2
  '```nc:dep', // 3
  'chat-adapter@0.3.0', // 4
  '```', // 5
  '', // 6
  '```nc:dep manager:bun cwd:container/agent-runner', // 7
  'runner-sdk@2.0.0', // 8
  '```', // 9
  '',
].join('\n');

const pins = groupPins(scanSkill('.claude/skills/add-chat/SKILL.md', SKILL)).pins;

// What channels lists, and what its pnpm-lock.yaml installs (with pnpm's peer suffix).
const channels = (spec: string, installed: string, lockedSpec = spec) => ({
  pkg: { dependencies: { 'chat-adapter': spec, 'runner-sdk': '^1.0.0' } },
  lock: {
    importers: {
      '.': {
        dependencies: {
          'chat-adapter': { specifier: lockedSpec, version: `${installed}(chat@4.41.1)` },
          'runner-sdk': { specifier: '^1.0.0', version: '1.0.0' },
        },
      },
    },
  },
});

describe('channelsPinProblems', () => {
  it('fails when channels installs another version than the skill pins, and names the fix', () => {
    const { pkg, lock } = channels('^0.1.1', '0.1.1');
    const problems = channelsPinProblems(pins, pkg, lock, 'origin/channels');
    expect(problems).toEqual([
      'chat-adapter: origin/channels has "^0.1.1" (lockfile: "^0.1.1" -> 0.1.1), the skills pin 0.3.0 (.claude/skills/add-chat/SKILL.md:4)',
    ]);
    const result = report(problems, 'origin/channels');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('if this change moved a skill pin, open a PR to channels');
    expect(result.message).toContain('the exact pinned version (no ^ or ~)');
  });

  it('fails on a range, even while the lockfile installs the pinned version', () => {
    // pino drifted this way: "^9.6.0" installed 9.6.0 until the lockfile moved to 9.14.0.
    const { pkg, lock } = channels('^0.3.0', '0.3.0');
    expect(channelsPinProblems(pins, pkg, lock, 'origin/channels')).toEqual([
      'chat-adapter: origin/channels has "^0.3.0" (lockfile: "^0.3.0" -> 0.3.0), the skills pin 0.3.0 (.claude/skills/add-chat/SKILL.md:4)',
    ]);
  });

  it('fails when package.json changed but the lockfile was not regenerated', () => {
    // It installs the pinned 0.3.0, but was made from "^0.3.0", not package.json's "0.3.0".
    const { pkg, lock } = channels('0.3.0', '0.3.0', '^0.3.0');
    expect(channelsPinProblems(pins, pkg, lock, 'origin/channels')).toEqual([
      'chat-adapter: origin/channels has "0.3.0" (lockfile: "^0.3.0" -> 0.3.0), the skills pin 0.3.0 (.claude/skills/add-chat/SKILL.md:4)',
    ]);
  });

  it('fails when only the installed version is wrong', () => {
    const { pkg, lock } = channels('0.3.0', '0.2.9');
    expect(channelsPinProblems(pins, pkg, lock, 'origin/channels')).toEqual([
      'chat-adapter: origin/channels has "0.3.0" (lockfile: "0.3.0" -> 0.2.9), the skills pin 0.3.0 (.claude/skills/add-chat/SKILL.md:4)',
    ]);
  });

  it('fails when a second section lists another version, even while the first one matches', () => {
    const { pkg, lock } = channels('0.3.0', '0.3.0');
    const twice = { ...pkg, devDependencies: { 'chat-adapter': '0.2.0' } };
    expect(channelsPinProblems(pins, twice, lock, 'origin/channels')).toEqual([
      'chat-adapter: origin/channels has "0.3.0" in dependencies and "0.2.0" in devDependencies (lockfile: "0.3.0" -> 0.3.0), the skills pin 0.3.0 (.claude/skills/add-chat/SKILL.md:4)',
    ]);
  });

  it('reads the lockfile entry from the section pnpm installs', () => {
    // For a package in both, pnpm locks only the optionalDependencies entry.
    const pkg = {
      dependencies: { 'chat-adapter': '0.3.0' },
      optionalDependencies: { 'chat-adapter': '0.3.0' },
    };
    const lockAt = (version: string) => ({
      importers: { '.': { optionalDependencies: { 'chat-adapter': { specifier: version, version } } } },
    });
    expect(channelsPinProblems(pins, pkg, lockAt('0.3.0'), 'origin/channels')).toEqual([]);
    expect(channelsPinProblems(pins, pkg, lockAt('0.2.0'), 'origin/channels')).toHaveLength(1);
  });

  it('fails when the package moved to another section but the lockfile was not regenerated', () => {
    const { lock } = channels('0.3.0', '0.3.0');
    const pkg = { devDependencies: { 'chat-adapter': '0.3.0' } };
    expect(channelsPinProblems(pins, pkg, lock, 'origin/channels')).toEqual([
      'chat-adapter: origin/channels has "0.3.0" (not in the lockfile), the skills pin 0.3.0 (.claude/skills/add-chat/SKILL.md:4)',
    ]);
  });

  it('treats a cwd that resolves to the root as the host package.json', () => {
    const skill = '```nc:dep cwd:./.\nchat-adapter@0.3.0\n```\n';
    const rootPins = groupPins(scanSkill('.claude/skills/add-chat/SKILL.md', skill)).pins;
    expect(rootPins.get('chat-adapter')?.[0].cwd).toBe('./.');
    const { pkg, lock } = channels('^0.1.1', '0.1.1');
    expect(channelsPinProblems(rootPins, pkg, lock, 'origin/channels')).toHaveLength(1);
  });

  it('tells container pins from host pins without reading the detail text', () => {
    const reworded = new Map([...pins].map(([name, list]) => [name, list.map((p) => ({ ...p, detail: '' }))]));
    const { pkg, lock } = channels('0.2.0', '0.2.0');
    expect(channelsPinProblems(reworded, pkg, lock, 'origin/channels')).toEqual([
      'chat-adapter: origin/channels has "0.2.0" (lockfile: "0.2.0" -> 0.2.0), the skills pin 0.3.0 (.claude/skills/add-chat/SKILL.md:4)',
    ]);
  });

  it('passes when channels installs the pinned version, ignoring pins for other package.json files', () => {
    // runner-sdk differs, but its pin goes into container/agent-runner, not the host package.json.
    const { pkg, lock } = channels('0.3.0', '0.3.0');
    const problems = channelsPinProblems(pins, pkg, lock, 'origin/channels');
    expect(problems).toEqual([]);
    expect(report(problems, 'origin/channels')).toEqual({
      ok: true,
      message: 'origin/channels package.json matches the skill pins.',
    });
  });
});

describe('checkChannels', () => {
  let root: string;
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args],
      {
        cwd: root,
      },
    );
  const skill = (name: string, markdown: string) => {
    mkdirSync(join(root, '.claude/skills', name), { recursive: true });
    writeFileSync(join(root, '.claude/skills', name, 'SKILL.md'), markdown);
  };

  beforeEach(() => {
    // Git sets variables like GIT_DIR for hooks, and they win over cwd: unset
    // them so every git call here, checkChannels' too, stays in the temp repo.
    const local = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' });
    for (const name of local.trim().split('\n')) vi.stubEnv(name, undefined);
    root = mkdtempSync(join(tmpdir(), 'channels-pins-'));
    const { pkg, lock } = channels('0.3.0', '0.3.0');
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(root, 'pnpm-lock.yaml'), JSON.stringify(lock)); // JSON is valid YAML
    git('init', '--quiet');
    git('add', '--force', '.'); // a global ignore rule must not drop a file
    git('commit', '--quiet', '--no-gpg-sign', '-m', 'channels');
    skill('add-chat', SKILL);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('ignores pin problems in packages it does not compare', () => {
    skill('add-other', '```nc:dep manager:bun cwd:container/agent-runner\nrunner-sdk@2.1.0\nbroken@^1.0.0\n```\n');
    expect(checkChannels(root, 'HEAD')).toEqual({ ok: true, message: 'HEAD package.json matches the skill pins.' });
  });

  it('fails when the skills pin two versions of a package channels has', () => {
    skill('add-other', '```nc:dep\nchat-adapter@0.4.0\n```\n');
    const { ok, message } = checkChannels(root, 'HEAD');
    expect(ok).toBe(false);
    expect(message).toContain('the skills pin 0.3.0 and 0.4.0 (');
  });
});
