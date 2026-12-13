import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  groupEntry,
  groupForSession,
  readSessionRecord,
  type SessionRecord,
  SessionRecordLockedError,
  sessionRecordFile,
  updateSessionRecord,
} from './onecli-sessions.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-onecli-sessions-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const session = (id: string, vaultId = 'vault1') => ({ id, token: `oc_agent_${id}`, vaultId });
const write = (content: unknown) => {
  fs.mkdirSync(path.join(dir, 'onecli'), { recursive: true });
  fs.writeFileSync(sessionRecordFile(dir), typeof content === 'string' ? content : JSON.stringify(content));
};

describe('OneCLI session record', () => {
  it('lives at data/onecli/sessions.json and reads as empty when missing', () => {
    expect(sessionRecordFile(dir)).toBe(path.join(dir, 'onecli', 'sessions.json'));
    expect(readSessionRecord(dir)).toEqual({ version: 1, groups: {} });
  });

  it('reads a valid record as written', () => {
    const record: SessionRecord = {
      version: 1,
      groups: {
        g1: { grants: ['svc_1'], session: session('sess1') },
        g2: { vaultId: 'vault2', grants: [] },
      },
    };
    write(record);
    expect(readSessionRecord(dir)).toEqual(record);
  });

  it.each([
    ['not JSON', '{'],
    ['another version', { version: 2, groups: {} }],
    ['no groups', { version: 1 }],
    ['groups as a list', { version: 1, groups: [] }],
    ['an entry without grants', { version: 1, groups: { g1: {} } }],
    ['a grant that is not a plain id', { version: 1, groups: { g1: { grants: ['../x'] } } }],
    [
      'a token of another family',
      { version: 1, groups: { g1: { grants: [], session: { ...session('s'), token: 'oc_key_x' } } } },
    ],
    [
      'a session without a vault',
      { version: 1, groups: { g1: { grants: [], session: { id: 's', token: 'oc_agent_s' } } } },
    ],
    ['a vault id with a slash', { version: 1, groups: { g1: { vaultId: 'a/b', grants: [] } } }],
  ])('refuses %s rather than start a second session', (_name, content) => {
    write(content);
    expect(() => readSessionRecord(dir)).toThrow();
  });

  it('names the file in the refusal', () => {
    write({ version: 1, groups: { g1: { grants: 'x' } } });
    expect(() => readSessionRecord(dir)).toThrow(`${sessionRecordFile(dir)} must map agent group ids`);
  });

  it('rethrows a file it cannot read', () => {
    fs.mkdirSync(sessionRecordFile(dir), { recursive: true });
    expect(() => readSessionRecord(dir)).toThrow(/EISDIR/);
  });

  it('gives a group without an entry an empty one, kept in the record', () => {
    const record: SessionRecord = { version: 1, groups: {} };
    const entry = groupEntry(record, 'g1');
    expect(entry).toEqual({ grants: [] });
    entry.grants.push('svc_1');
    expect(groupEntry(record, 'g1')).toBe(entry);
    expect(record.groups.g1.grants).toEqual(['svc_1']);
  });

  it('finds the group a session belongs to from this record only', () => {
    const record: SessionRecord = {
      version: 1,
      groups: { g1: { grants: [], session: session('sess1') }, g2: { grants: [] } },
    };
    expect(groupForSession(record, 'sess1')).toBe('g1');
    expect(groupForSession(record, 'sessX')).toBeUndefined();
    expect(groupForSession(record, null)).toBeUndefined();
    expect(groupForSession(record, '')).toBeUndefined();
  });
});

describe('OneCLI session record updates', () => {
  it('writes the change owner-only in a private directory, returns the result, and leaves no lock or temp file', async () => {
    const result = await updateSessionRecord(dir, (record) => {
      groupEntry(record, 'g1').session = session('sess1');
      return 'done';
    });
    expect(result).toBe('done');
    expect(readSessionRecord(dir).groups.g1).toEqual({ grants: [], session: session('sess1') });
    expect(fs.statSync(sessionRecordFile(dir)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(dir, 'onecli')).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(path.join(dir, 'onecli'))).toEqual(['sessions.json']);
  });

  it('awaits an async change before writing', async () => {
    await updateSessionRecord(dir, async (record) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      groupEntry(record, 'g1').grants.push('svc_1');
    });
    expect(readSessionRecord(dir).groups.g1.grants).toEqual(['svc_1']);
  });

  it('writes nothing and releases the lock when the change throws', async () => {
    write({ version: 1, groups: { g1: { grants: ['keep'] } } });
    await expect(
      updateSessionRecord(dir, (record) => {
        groupEntry(record, 'g1').grants.push('lost');
        throw new Error('session start failed');
      }),
    ).rejects.toThrow('session start failed');
    expect(readSessionRecord(dir).groups.g1.grants).toEqual(['keep']);
    expect(fs.existsSync(`${sessionRecordFile(dir)}.lock`)).toBe(false);
  });

  it('refuses to change an unreadable record and releases the lock', async () => {
    write('{"version":7}');
    await expect(updateSessionRecord(dir, () => undefined)).rejects.toThrow('must map agent group ids');
    expect(fs.readFileSync(sessionRecordFile(dir), 'utf8')).toBe('{"version":7}');
    expect(fs.existsSync(`${sessionRecordFile(dir)}.lock`)).toBe(false);
  });

  it('waits for a held lock without blocking the event loop, then fails naming it, and never takes it over', async () => {
    fs.mkdirSync(path.join(dir, 'onecli'), { recursive: true });
    const lock = `${sessionRecordFile(dir)}.lock`;
    fs.writeFileSync(lock, 'elsewhere 1');
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    try {
      const error = await updateSessionRecord(dir, () => undefined, { lockTimeoutMs: 100 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SessionRecordLockedError);
      expect((error as Error).message).toContain(lock);
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(3);
    expect(fs.readFileSync(lock, 'utf8')).toBe('elsewhere 1');
    expect(fs.existsSync(sessionRecordFile(dir))).toBe(false);
  });

  it('proceeds once a held lock is released', async () => {
    fs.mkdirSync(path.join(dir, 'onecli'), { recursive: true });
    const lock = `${sessionRecordFile(dir)}.lock`;
    fs.writeFileSync(lock, 'elsewhere 1');
    setTimeout(() => fs.rmSync(lock), 50);
    await updateSessionRecord(dir, (record) => void groupEntry(record, 'g1'), { lockTimeoutMs: 2_000 });
    expect(readSessionRecord(dir).groups.g1).toEqual({ grants: [] });
  });

  it('names its writer in the lock while it holds it', async () => {
    let seen = '';
    await updateSessionRecord(dir, () => {
      seen = fs.readFileSync(`${sessionRecordFile(dir)}.lock`, 'utf8');
    });
    expect(seen).toBe(`${os.hostname()} ${process.pid}`);
  });

  it('never drops a group when separate processes update at the same time', async () => {
    const moduleUrl = new URL('./onecli-sessions.ts', import.meta.url).href;
    const script = `import {updateSessionRecord, groupEntry} from ${JSON.stringify(moduleUrl)};
      await updateSessionRecord(process.argv[1], (r) => { groupEntry(r, process.argv[2]).grants.push('svc_' + process.argv[2]); });`;
    const groups = ['g1', 'g2', 'g3', 'g4', 'g5'];
    await Promise.all(
      groups.map((group) =>
        promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, dir, group]),
      ),
    );
    const record = readSessionRecord(dir);
    expect(Object.keys(record.groups).sort()).toEqual(groups);
    for (const group of groups) expect(record.groups[group].grants).toEqual([`svc_${group}`]);
  });
});
