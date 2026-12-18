// Tool skills save a key in this install's OneCLI vault and grant it to the
// agent groups the user picks (grant.ts). That needs OneCLI set up by
// /add-onecli: its API, managing key and vault in .env, a OneCLI from 3.0 on
// answering there, and the pinned onecli CLI. The gate checks all of it,
// reading only, before a skill asks for or saves a key.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const GATE = path.join(ROOT, '.claude/skills/add-onecli/scripts/check-grants-gateway.sh');
const GATE_CMD = (skill: string) => `sh .claude/skills/add-onecli/scripts/check-grants-gateway.sh ${skill}`;
const ENV = 'ONECLI_URL=http://127.0.0.1:10256\nONECLI_API_KEY=oc_test_key\nONECLI_VAULT_ID=vault-1\n';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'grants-gate-'));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function gate(
  opts: { version?: string; health?: boolean; env?: string; cli?: string | null; cliInLocalBin?: boolean } = {},
) {
  const bin = path.join(home, 'bin');
  const project = path.join(home, 'project');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, '.env'), opts.env ?? ENV);
  fs.writeFileSync(
    path.join(bin, 'curl'),
    `#!/bin/sh\necho "curl $*" >> "${home}/calls.log"\n${
      opts.health === false ? 'exit 7' : `echo '{"status":"ok","version":"${opts.version ?? '3.3.1'}"}'`
    }\n`,
    { mode: 0o755 },
  );
  const cliDir = opts.cliInLocalBin ? path.join(home, '.local', 'bin') : bin;
  fs.mkdirSync(cliDir, { recursive: true });
  fs.rmSync(path.join(bin, 'onecli'), { force: true });
  if (opts.cli !== null) {
    fs.writeFileSync(
      path.join(cliDir, 'onecli'),
      `#!/bin/sh\necho "onecli $*" >> "${home}/calls.log"\n[ "$1" = version ] && echo '{"version":"${opts.cli ?? '3.14.1'}"}'\n`,
      { mode: 0o755 },
    );
  }
  // Drop every PATH entry that holds a real onecli.
  const rest = (process.env.PATH ?? '').split(':').filter((d) => !fs.existsSync(path.join(d, 'onecli')));
  const r = spawnSync('sh', [GATE, '/add-vercel'], {
    cwd: project,
    env: { PATH: [bin, ...rest].join(':'), HOME: home },
    encoding: 'utf8',
  });
  const log = path.join(home, 'calls.log');
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  return { ...r, calls };
}

describe('OneCLI grants gate', () => {
  it.each(['3.3.1', '3.0.0', '3.14.2'])('passes OneCLI %s set up with the pinned onecli CLI', (v) => {
    const r = gate({ version: v });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(v);
    expect(r.calls).toContain('curl -fsS --max-time 10 http://127.0.0.1:10256/v1/health');
  });

  it('finds the onecli CLI in ~/.local/bin, where /add-onecli installs it', () => {
    expect(gate({ cliInLocalBin: true }).status).toBe(0);
  });

  it.each([
    ['no ONECLI_URL', { env: 'ONECLI_API_KEY=k\nONECLI_VAULT_ID=v\n' }, '.env has no ONECLI_URL'],
    ['no ONECLI_API_KEY', { env: 'ONECLI_URL=http://h:1\nONECLI_VAULT_ID=v\n' }, '.env has no ONECLI_API_KEY'],
    ['no ONECLI_VAULT_ID', { env: 'ONECLI_URL=http://h:1\nONECLI_API_KEY=k\n' }, '.env has no ONECLI_VAULT_ID'],
    ['an unreachable OneCLI', { health: false }, 'could not reach OneCLI at http://127.0.0.1:10256'],
    ['a 1.45 OneCLI', { version: '1.45.0' }, 'is 1.45.0, older than 3.0'],
    ['a 2.x OneCLI', { version: '2.7.0' }, 'older than 3.0'],
    ['a 3.x pre-release', { version: '3.3.1-rc1' }, 'not a 3.x release'],
    ['an unreadable version', { version: 'unknown' }, "reports version 'unknown'"],
    ['a newer major', { version: '4.0.0' }, "reports version '4.0.0'"],
    ['no onecli CLI', { cli: null }, 'the onecli CLI is not installed'],
    ['a 2.x onecli CLI', { cli: '2.11.0' }, 'the onecli CLI is 2.11.0'],
  ])('refuses %s and writes nothing', (_name, opts, message) => {
    const r = gate(opts);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain(message);
    expect(r.stderr).toContain('Nothing was written to OneCLI');
    expect(r.stderr).toContain('/add-vercel');
    expect(r.calls.some((c) => /services add|grant|sessions/.test(c))).toBe(false);
  });

  it('sends a missing setting to /add-onecli, an old OneCLI to the upgrade guide, and a missing CLI to /add-onecli', () => {
    expect(gate({ env: '' }).stderr).toContain('OneCLI set up for this install: run /add-onecli');
    expect(gate({ version: '1.45.0' }).stderr).toContain('docs/onecli-upgrades.md');
    expect(gate({ cli: null }).stderr).toContain('the pinned onecli CLI: run /add-onecli again');
    expect(gate({ health: false }).stderr).toContain('docker compose -p onecli');
  });

  it('never prints the managing key', () => {
    for (const opts of [{}, { health: false }, { version: '1.45.0' }, { cli: null }]) {
      const r = gate(opts);
      expect(r.stdout + r.stderr).not.toContain('oc_test_key');
    }
  });
});

describe('tool skills check the gateway before asking for a key', () => {
  it('/add-vercel runs the gate before asking for the token and before saving it', () => {
    const doc = fs.readFileSync(path.join(ROOT, '.claude/skills/add-vercel/SKILL.md'), 'utf8');
    const at = doc.indexOf(GATE_CMD('/add-vercel'));
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(doc.indexOf('vercel.com/account/tokens'));
    expect(at).toBeLessThan(doc.indexOf('onecli.ts vaults services add'));
  });

  it('/add-tavily-tool removes an earlier upgrade block when the gate fails', () => {
    const doc = fs.readFileSync(path.join(ROOT, '.claude/skills/add-tavily-tool/SKILL.md'), 'utf8');
    const phase = doc.slice(
      doc.indexOf('## Phase 5: Install the upgrade path'),
      doc.indexOf('Resolve the OneCLI dashboard URL'),
    );
    expect(phase).toMatch(/remove[^.]*tavily-upgrade:start/i);
    // Running agents keep the old block in their prompt until they restart.
    expect(phase).toMatch(/restart each group you removed it from/i);
  });

  it('/add-tavily-tool runs the gate before installing the paid-key upgrade path', () => {
    const doc = fs.readFileSync(path.join(ROOT, '.claude/skills/add-tavily-tool/SKILL.md'), 'utf8');
    const at = doc.indexOf(GATE_CMD('/add-tavily-tool'));
    expect(at).toBeGreaterThan(doc.indexOf('## Phase 5: Install the upgrade path'));
    expect(at).toBeLessThan(doc.indexOf('Resolve the OneCLI dashboard URL'));
  });
});
