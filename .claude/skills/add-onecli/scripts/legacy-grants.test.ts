import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  legacyGrantsFile,
  readLegacyGateway,
  readLegacyGrants,
  saveLegacyGrants,
  snapshotLegacyGrants,
} from './legacy-grants.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-legacy-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** A OneCLI 1.x API: secrets, agents, and each agent's grants (or a missing route). */
const legacyApi = (grants: Record<string, Response | (() => Response)>) => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    calls.push({ url: href, headers: (init?.headers ?? {}) as Record<string, string> });
    const { pathname } = new URL(href);
    if (pathname === '/v1/secrets') {
      return json([
        { id: 'sec-claude', name: 'Anthropic', value: 'never read' },
        { id: 'sec-gh', name: 'GitHub' },
        { id: 'sec-tavily', name: 'Tavily' },
      ]);
    }
    if (pathname === '/v1/connections') return json([{ id: 'conn-gh', provider: 'github', label: 'GitHub app' }]);
    if (pathname === '/v1/agents') {
      return json({
        data: [
          { id: 'a1', identifier: 'ag-main', name: 'main' },
          { id: 'a2', identifier: 'ag-side', name: 'side', secretMode: 'all' },
          { id: 'a3', identifier: 'ag-old', name: 'old' },
          { id: 'a4', name: 'no identifier' },
        ],
      });
    }
    const match = /^\/v1\/agents\/([^/]+)\/grants$/.exec(pathname);
    const answer = match ? grants[match[1]] : undefined;
    if (!answer) return json({ error: { type: 'invalid_request_error', message: 'Unrecognized request URL' } }, 404);
    return typeof answer === 'function' ? answer() : answer.clone();
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
};

describe('readLegacyGateway', () => {
  it('reads each agent’s secrets and connections: granted, all, and a gateway older than grants', async () => {
    const { calls, fetchImpl } = legacyApi({
      a1: json({
        mode: 'grants',
        secrets: [{ secretId: 'sec-gh' }, { secretId: 'sec-deleted' }],
        connections: [{ connectionId: 'conn-gh' }],
      }),
      a2: json({ secrets: [] }),
    });
    const read = await readLegacyGateway('http://legacy.test/', { apiKey: 'oc_fake', projectId: 'p1' }, fetchImpl);
    expect(read).toEqual({
      groups: {
        'ag-main': { name: 'main', serviceIds: ['sec-gh', 'conn-gh'] },
        'ag-side': { name: 'side', serviceIds: ['sec-claude', 'sec-gh', 'sec-tavily', 'conn-gh'] },
        // Its grants route is unknown: a gateway that gave every agent everything.
        'ag-old': { name: 'old', serviceIds: ['sec-claude', 'sec-gh', 'sec-tavily', 'conn-gh'] },
      },
      services: {
        'sec-claude': { name: 'Anthropic' },
        'sec-gh': { name: 'GitHub' },
        'sec-tavily': { name: 'Tavily' },
        'conn-gh': { name: 'GitHub app' },
      },
    });
    expect(calls[0]).toMatchObject({
      url: 'http://legacy.test/v1/secrets',
      headers: { Authorization: 'Bearer oc_fake', 'X-Project-Id': 'p1' },
    });
    expect(JSON.stringify(read)).not.toContain('never read');
  });

  it('fails on a grants answer that is not ok, so no partial copy is saved', async () => {
    const { fetchImpl } = legacyApi({ a1: json({}, 500), a2: json({ secrets: [] }), a3: json({ secrets: [] }) });
    await expect(readLegacyGateway('http://legacy.test', {}, fetchImpl)).rejects.toThrow('returned 500');
  });

  it('fails on an agent the gateway does not find, never reading it as everything', async () => {
    const { fetchImpl } = legacyApi({ a1: json({ error: 'Agent not found.' }, 404), a2: json({ secrets: [] }) });
    await expect(readLegacyGateway('http://legacy.test', {}, fetchImpl)).rejects.toThrow('returned 404');
  });
});

describe('the saved copy', () => {
  it('is written 0600 and read back, and a broken file reads as none', () => {
    const data = path.join(dir, 'data');
    const file = saveLegacyGrants(data, {
      groups: { g: { name: 'g', serviceIds: ['s'] } },
      services: { s: { name: 'S' } },
    });
    expect(file).toBe(legacyGrantsFile(data));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(readLegacyGrants(data)).toMatchObject({ version: 1, groups: { g: { serviceIds: ['s'] } } });
    fs.writeFileSync(file, '{not json');
    expect(readLegacyGrants(data)).toBeUndefined();
    expect(readLegacyGrants(path.join(dir, 'missing'))).toBeUndefined();
  });

  it('snapshots the gateway `.env` names, and keeps an earlier copy when the read fails', async () => {
    vi.stubEnv('ONECLI_URL', '');
    vi.stubEnv('ONECLI_API_KEY', '');
    vi.stubEnv('ONECLI_PROJECT_ID', '');
    fs.writeFileSync(path.join(dir, '.env'), 'ONECLI_URL=http://legacy.test\n');
    const { fetchImpl } = legacyApi({ a1: json({ secrets: [{ secretId: 'sec-gh' }] }), a2: json({ secrets: [] }) });
    await snapshotLegacyGrants(dir, fetchImpl);
    const first = readLegacyGrants(path.join(dir, 'data'));
    expect(first?.groups['ag-main'].serviceIds).toEqual(['sec-gh']);
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await expect(snapshotLegacyGrants(dir, down)).rejects.toThrow('fetch failed');
    expect(readLegacyGrants(path.join(dir, 'data'))).toEqual(first);
  });

  it('refuses without ONECLI_URL', async () => {
    vi.stubEnv('ONECLI_URL', '');
    await expect(snapshotLegacyGrants(dir, vi.fn() as unknown as typeof fetch)).rejects.toThrow(
      'ONECLI_URL is not set',
    );
  });
});
