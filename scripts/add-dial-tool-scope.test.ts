// Behavior tests for the /add-dial-tool skill's OneCLI steps.
//
// The skill carries its install as `nc:` directive fences (see
// scripts/skill-directives.ts); the conformance suite proves those fences apply
// against a stubbed exec, but says nothing about what the shell inside them
// does. These tests take the real one-liners out of the SKILL.md (the OneCLI
// check, the checked selection, the credential save and the grant step) and
// run them under POSIX `sh` against stub `pnpm` / `ncl` binaries in a
// throwaway project root, then assert the exact commands issued.
//
// The scoping contract under test (the skill's prose says the same):
//   - OneCLI must be set up for this install; the check runs before any write
//     (the check itself is tested in onecli-grants-gate.test.ts);
//   - the checked selection is a capture every install/sign-in/credential step
//     depends on, so a bad answer stops them all;
//   - the key is saved in the install's vault (dial-secret.ts, tested where it
//     lives), then `grant.ts set` makes the chosen groups exactly the groups of
//     this install holding it, in one change; `none` grants it to no group;
//   - unknown ids, `all`/`none` mixing, and listing failures fail loudly instead
//     of silently opening or closing anything.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applySkill } from './skill-apply.js';
import { parseDirectives, type Directive } from './skill-directives.js';

const SKILL_MD = path.resolve(__dirname, '../.claude/skills/add-dial-tool/SKILL.md');
const GATE = '.claude/skills/add-onecli/scripts/check-grants-gateway.sh';
const GRANT = '.claude/skills/add-onecli/scripts/grant.ts';
const WRAPPER = '.claude/skills/add-onecli/scripts/onecli.ts';
const directives = parseDirectives(fs.readFileSync(SKILL_MD, 'utf8'));
const one = (pred: (d: Directive) => boolean): string => {
  const hits = directives.filter(pred);
  if (hits.length !== 1) throw new Error(`expected exactly one matching directive, found ${hits.length}`);
  if (hits[0].body.length !== 1) throw new Error(`directive at line ${hits[0].line} must be a single command`);
  return hits[0].body[0];
};
const isRun = (effect: string, needle: string) => (d: Directive) =>
  d.kind === 'run' && d.attrs.effect === effect && d.body.join('\n').includes(needle);

// The commands under test, as written in the document.
const CMD = {
  versionGuard: one((d) => d.kind === 'run' && d.attrs.capture === 'onecli_gateway'),
  scopeGuard: one((d) => d.kind === 'run' && d.attrs.capture === 'dial_scope'),
  installCli: one(isRun('external', 'npm install -g @getdial/cli')),
  login: one(isRun('external', 'dial auth login {{owner_email}}')),
  verifyOtp: one(isRun('external', 'dial auth verify-otp --code')),
  credential: one(isRun('external', 'dial-secret.ts')),
  grant: one(isRun('external', 'grant.ts set')),
};

let root: string;
let bin: string;
let state: string;
let calls: string;

const GROUPS = [
  { id: 'ag-sales', name: 'Sales' },
  { id: 'ag-support', name: 'Support' },
];
const DIAL = { id: 'svc-dial', name: 'Dial API', kind: 'api_key', app: null, hosts: ['api.getdial.ai'] };

function writeStub(name: string, body: string): void {
  fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "$CALLS"\n${body}\n`, {
    mode: 0o755,
  });
}

function setup(opts: { services?: unknown[]; grantFails?: boolean } = {}): void {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'add-dial-tool-'));
  bin = path.join(root, 'bin');
  state = path.join(root, 'state');
  calls = path.join(root, 'calls.log');
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  fs.writeFileSync(calls, '');
  fs.writeFileSync(path.join(state, 'services.json'), JSON.stringify(opts.services ?? [DIAL]));
  writeStub('ncl', `if [ "$1 $2" = "groups list" ]; then echo '${JSON.stringify({ ok: true, data: GROUPS })}'; fi`);
  // `pnpm exec tsx <script> ...`: grant.ts and the onecli.ts wrapper.
  writeStub(
    'pnpm',
    `
case "$3" in
  *grant.ts) ${opts.grantFails ? 'echo "OneCLI refused" >&2; exit 1' : "echo '[]'"} ;;
  *onecli.ts)
    case "$4 $5 $6" in
      "vaults services list") cat "$STATE/services.json" ;;
      "vaults services delete") jq --arg i "$7" 'map(select(.id != $i))' "$STATE/services.json" > "$STATE/t" && mv "$STATE/t" "$STATE/services.json"; echo '{}' ;;
    esac ;;
esac`,
  );
}

/** Run one document command under a shell with the selection vars substituted. */
function sh(cmd: string, agents = '', shell = 'sh'): { stdout: string; stderr: string; status: number } {
  const substituted = cmd
    .replaceAll('{{dial_agents}}', agents)
    .replaceAll('{{dial_scope}}', agents.replaceAll(' ', ''))
    .replaceAll('{{onecli_gateway}}', '3.3.1')
    .replaceAll('{{dial_secret}}', 'svc-dial')
    .replaceAll('{{dial_ua}}', 'nanoclaw/test')
    .replaceAll('{{owner_email}}', 'operator@example.com')
    .replaceAll('{{otp}}', '123456');
  try {
    const stdout = execFileSync(shell, ['-c', substituted], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls, STATE: state, HOME: root },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout, stderr: '', status: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number };
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', status: err.status ?? 1 };
  }
}

/** The checked selection, then the grant step, as the document orders them. */
function scope(agents: string): { stdout: string; stderr: string; status: number } {
  const guard = sh(CMD.scopeGuard, agents);
  if (guard.status !== 0) return guard;
  return sh(CMD.grant, guard.stdout.trim());
}

const callLines = () => fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean);
const grantCalls = () => callLines().filter((l) => l.includes('grant.ts'));

beforeEach(() => setup());
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('add-dial-tool: the document carries the steps under test', () => {
  it('has exactly the expected single-command directives, and no OneCLI 1.x commands', () => {
    for (const [k, v] of Object.entries(CMD)) expect(v, k).toMatch(/\S/);
    const all = directives.flatMap((d) => d.body).join('\n');
    expect(all).not.toMatch(/onecli (agents|secrets|rules)|attach-secret|detach-secret|dial-policy/);
  });

  it('runs the shared OneCLI check, as /add-vercel and /add-tavily-tool do', () => {
    expect(CMD.versionGuard).toBe(`sh ${GATE} /add-dial-tool`);
  });
});

describe('add-dial-tool: granting Dial to the chosen agents', () => {
  it.each(['sh', 'bash', 'zsh'].filter((s) => spawnSync(s, ['-c', 'true']).status === 0))(
    'makes the chosen groups exactly the holders of the Dial service, in one grant.ts set (%s)',
    (shell) => {
      const r = sh(CMD.grant, 'ag-sales,ag-support', shell);
      expect(r.status).toBe(0);
      expect(r.stdout.trim().split('\n')).toEqual(['allowed:ag-sales', 'allowed:ag-support']);
      expect(grantCalls()).toEqual([`pnpm exec tsx ${GRANT} set svc-dial --group ag-sales --group ag-support`]);
    },
  );

  it('`none` grants Dial to no group, and says so', () => {
    const { stdout, status } = scope('none');
    expect(status).toBe(0);
    expect(stdout.trim()).toBe('withheld:every group');
    expect(grantCalls()).toEqual([`pnpm exec tsx ${GRANT} set svc-dial --none`]);
  });

  it('`all` grants Dial to every group that exists at selection', () => {
    expect(scope('all').status).toBe(0);
    expect(grantCalls()).toEqual([`pnpm exec tsx ${GRANT} set svc-dial --group ag-sales --group ag-support`]);
  });

  it('fails instead of reporting success when the grant fails', () => {
    fs.rmSync(root, { recursive: true, force: true });
    setup({ grantFails: true });
    const r = scope('ag-sales');
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain('allowed:');
    expect(r.stderr).toContain('could not attach the Dial secret');
  });

  it('tolerates spaces in the answer', () => {
    expect(scope('ag-sales, ag-support ,ag-sales').status).toBe(0);
    expect(grantCalls()[0]).toContain('set svc-dial --group ag-sales --group ag-support --group ag-sales');
  });

  it('expands `all` to the groups that exist at selection, and to `none` when there are none', () => {
    expect(sh(CMD.scopeGuard, 'all').stdout.trim()).toBe('ag-sales,ag-support');
    writeStub('ncl', `echo '{"ok":true,"data":[]}'`);
    expect(sh(CMD.scopeGuard, 'all').stdout.trim()).toBe('none');
  });

  it('refuses an unknown agent id instead of guessing', () => {
    const { status } = scope('ag-typo');
    expect(status).not.toBe(0);
    expect(grantCalls()).toEqual([]);
  });

  it('refuses the selection when the groups cannot be listed', () => {
    writeStub('ncl', 'echo "no socket" >&2; exit 1');
    const r = sh(CMD.scopeGuard, 'ag-sales');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('could not list agent groups');
  });

  it('every install, sign-in and credential step depends on the checked selection and the OneCLI check', () => {
    for (const cmd of [CMD.installCli, CMD.login, CMD.verifyOtp, CMD.credential]) {
      expect(cmd).toContain('{{dial_scope}}');
      expect(cmd).toContain('{{onecli_gateway}}');
    }
    const order = directives.filter((d) => d.kind === 'run').map((d) => d.body.join('\n'));
    const at = (cmd: string) => order.indexOf(cmd);
    expect(at(CMD.versionGuard)).toBeLessThan(at(CMD.scopeGuard));
    expect(at(CMD.scopeGuard)).toBeLessThan(at(CMD.installCli));
    expect(at(CMD.installCli)).toBeLessThan(at(CMD.credential));
    expect(at(CMD.credential)).toBeLessThan(at(CMD.grant));
    // The grant step uses only the id the credential step captured, so it waits on that step.
    expect(CMD.grant).toContain("S='{{dial_secret}}'");
  });
});

describe('add-dial-tool: registering the host credential with OneCLI', () => {
  // What the script writes is tested where it lives: .claude/skills/add-dial-tool/scripts/dial-secret.test.ts.
  it('stores the key through the script and captures only its service id', () => {
    const d = directives.find((x) => x.kind === 'run' && x.body.join('\n') === CMD.credential)!;
    expect(d.attrs.capture).toBe('dial_secret');
    expect(new RegExp(String(d.attrs.validate)).test('svc-1')).toBe(true);
    expect(new RegExp(String(d.attrs.validate)).test('sk_live key')).toBe(false);
    expect(CMD.credential).toContain('pnpm exec tsx .claude/skills/add-dial-tool/scripts/dial-secret.ts');
    expect(CMD.credential).not.toMatch(/--value|apiKey|auth\.v1\.json/);
  });
});

// The engine's run-health gate skips wires after a failed step, but not
// effect:external steps: those are gated by depending on a capture that a
// failed guard leaves unbound. Prove it end to end through the engine.
describe('add-dial-tool: the skill engine gates every write on the guards', () => {
  async function apply(exec: (c: string) => string | undefined) {
    const r = fs.mkdtempSync(path.join(os.tmpdir(), 'add-dial-tool-apply-'));
    try {
      fs.mkdirSync(path.join(r, 'container'));
      fs.writeFileSync(path.join(r, 'container/cli-tools.json'), '[]\n');
      fs.writeFileSync(path.join(r, 'package.json'), '{"name":"scratch"}\n');
      fs.writeFileSync(path.join(r, '.env'), '');
      const ran: string[] = [];
      const res = await applySkill(path.dirname(SKILL_MD), r, {
        inputs: { dial_agents: 'all', owner_email: 'operator@example.com', otp: '123456' },
        resolveRemote: () => 'origin',
        exec: (c) => {
          ran.push(c);
          if (c.includes('dial doctor')) return '{"auth":{"signedIn":false}}';
          if (c.includes('(.data|length)==0')) return 'ag-1 (Sales)';
          if (c.includes('package.json')) return 'nanoclaw/2.2.0';
          const out = exec(c);
          if (out === undefined && c.includes('dial-secret.ts')) return 'svc-1';
          return out;
        },
        execStream: async () => ({ ok: true, fields: {} }),
      });
      return { ran, res };
    } finally {
      fs.rmSync(r, { recursive: true, force: true });
    }
  }
  const writes = (ran: string[]) =>
    ran.filter(
      (c) =>
        c.includes('dial-secret.ts') || c.includes('grant.ts set') || c.includes('dial auth') || c.includes('npm install'),
    );

  it('never writes the Dial key or grants it when the OneCLI check fails', async () => {
    const { ran, res } = await apply((c) => {
      if (c.includes('check-grants-gateway.sh')) throw new Error('OneCLI at http://h is 1.45.0, older than 3.0');
      if (c.includes('unknown agent group')) return 'all';
      return undefined;
    });
    expect(ran.some((c) => c.includes('check-grants-gateway.sh'))).toBe(true);
    expect(writes(ran)).toEqual([]);
    expect(res.agentTasks.length).toBeGreaterThan(0);
  });

  it('never installs, signs in, or writes when the selection check fails', async () => {
    const { ran, res } = await apply((c) => {
      if (c.includes('check-grants-gateway.sh')) return '3.3.1';
      if (c.includes('unknown agent group')) throw new Error("unknown agent group 'ag-typo'");
      return undefined;
    });
    expect(ran.some((c) => c.includes('unknown agent group'))).toBe(true);
    expect(writes(ran)).toEqual([]);
    expect(res.agentTasks.length).toBeGreaterThan(0);
  });

  it('grants the new key even when the image build failed, so a replaced key is never left on nobody', async () => {
    const { ran } = await apply((c) => {
      if (c.includes('check-grants-gateway.sh')) return '3.3.1';
      if (c.includes('unknown agent group')) return 'all';
      if (c.includes('container/build.sh')) throw new Error('docker build failed');
      return undefined;
    });
    const key = ran.findIndex((c) => c.includes('dial-secret.ts'));
    const grant = ran.findIndex((c) => c.includes('grant.ts set'));
    expect(key).toBeGreaterThan(-1);
    expect(grant).toBeGreaterThan(key);
    expect(ran[grant]).toContain("S='svc-1'");
  });

  it('never grants when storing the key fails, so no other key is granted', async () => {
    const { ran, res } = await apply((c) => {
      if (c.includes('check-grants-gateway.sh')) return '3.3.1';
      if (c.includes('unknown agent group')) return 'all';
      if (c.includes('dial-secret.ts')) throw new Error('Multiple Dial API credentials exist');
      return undefined;
    });
    expect(ran.some((c) => c.includes('dial-secret.ts'))).toBe(true);
    expect(ran.some((c) => c.includes('grant.ts set'))).toBe(false);
    expect(res.agentTasks.length).toBeGreaterThan(0);
  });

  it('runs every step, in order, when the guards pass: the key is written before it is granted', async () => {
    const { ran } = await apply((c) => {
      if (c.includes('check-grants-gateway.sh')) return '3.3.1';
      if (c.includes('unknown agent group')) return 'all';
      return undefined;
    });
    const seen = writes(ran);
    expect(seen.some((c) => c.includes('dial auth login operator@example.com'))).toBe(true);
    const key = seen.findIndex((c) => c.includes('dial-secret.ts'));
    const grant = seen.findIndex((c) => c.includes('grant.ts set'));
    expect(seen.findIndex((c) => c.includes('npm install'))).toBeLessThan(key);
    expect(key).toBeGreaterThan(-1);
    expect(key).toBeLessThan(grant);
  });
});

describe('add-dial-tool: removal', () => {
  const REMOVE = (() => {
    const doc = fs.readFileSync(path.resolve(__dirname, '../.claude/skills/add-dial-tool/REMOVE.md'), 'utf8');
    const at = doc.indexOf('## 3. Remove the OneCLI credential');
    return /```bash\n([\s\S]*?)```/.exec(doc.slice(at))![1];
  })();
  const services = () => JSON.parse(fs.readFileSync(path.join(state, 'services.json'), 'utf8')) as Array<{ id: string }>;

  it('deletes every Dial API key on api.getdial.ai through the wrapper, and nothing else', () => {
    fs.rmSync(root, { recursive: true, force: true });
    setup({
      services: [
        DIAL,
        { ...DIAL, id: 'svc-dial-old', name: 'Old Dial' },
        { id: 'svc-notes', name: 'Dialogue notes', kind: 'api_key', hosts: ['notes.example.com'] },
        { id: 'svc-app', name: 'Dial app', kind: 'app', app: 'dial', hosts: ['api.getdial.ai'] },
      ],
    });
    expect(sh(REMOVE).status).toBe(0);
    expect(services().map((s) => s.id)).toEqual(['svc-notes', 'svc-app']);
    expect(callLines().filter((l) => l.includes('delete'))).toEqual([
      `pnpm exec tsx ${WRAPPER} vaults services delete svc-dial --yes`,
      `pnpm exec tsx ${WRAPPER} vaults services delete svc-dial-old --yes`,
    ]);
  });

  it('reads a list answered as { data }', () => {
    fs.rmSync(root, { recursive: true, force: true });
    setup();
    fs.writeFileSync(path.join(state, 'services.json'), JSON.stringify({ data: [DIAL] }));
    expect(sh(REMOVE).status).toBe(0);
    expect(callLines()).toContain(`pnpm exec tsx ${WRAPPER} vaults services delete svc-dial --yes`);
  });

  const failures: Array<[string, string]> = [
    ['a failed list', 'echo unauthorized >&2; exit 1'],
    ['an empty list', "printf ' \\n'"],
    ['an unreadable list', `echo '{"data":null}'`],
    ['a failed delete', `case "$5 $6" in "services list") echo '[${JSON.stringify(DIAL)}]' ;; *) exit 1 ;; esac`],
  ];
  const shells = ['sh', 'zsh'].filter((shell) => spawnSync(shell, ['-c', 'true']).status === 0);
  it.each(shells.flatMap((shell) => failures.map(([name, body]) => [shell, name, body])))(
    'under %s, %s stops the removal without closing the calling shell',
    (shell, _name, body) => {
      writeStub('pnpm', body);
      const r = sh(`${REMOVE}\necho "rc=$?"\necho shell-still-open`, '', shell);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('shell-still-open');
      expect(r.stdout).not.toContain('rc=0');
    },
  );
});

describe('add-dial-tool: account and first-run wording', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');

  it('warns that another Dial account switches every agent holding the key', () => {
    const doc = read('.claude/skills/add-dial-tool/SKILL.md');
    const op = doc.slice(doc.indexOf('This host is signed in to Dial as {{connected_email}}'));
    expect(op.slice(0, op.indexOf('```'))).toMatch(
      /different Dial account switches every agent that holds the Dial key/,
    );
    const out = doc.slice(doc.indexOf('```nc:operator when:signed_in=false'));
    expect(out.slice(0, out.indexOf('```', 5))).toMatch(/switches every agent that holds the Dial key/);
  });

  it('tells a first-time /add-dial user that the tool reaches no agent until /add-dial-tool runs', () => {
    const doc = read('.claude/skills/add-dial/SKILL.md');
    const next = doc.slice(doc.indexOf('## Next Steps'), doc.indexOf('## Channel Info'));
    expect(next).toMatch(/before any agent existed, it reaches no agent until/);
    expect(next).toContain('/add-dial-tool');
  });
});
