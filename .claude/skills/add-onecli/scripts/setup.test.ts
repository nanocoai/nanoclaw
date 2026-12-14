import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OneCLI } from '@onecli-sh/sdk';

import { readSessionRecord, updateSessionRecord } from '../payload/src/gateway-providers/onecli-sessions.js';
import { recordProviderCredentials } from '../payload/src/gateway-providers/onecli-provider-credentials.js';
import { apiFailure, service, type FakeService } from './fake-onecli.js';
import { saveLegacyGrants } from './legacy-grants.js';
import {
  adoptUpgradedGroups,
  allowModelKeys,
  checkKey,
  createOwnerKey,
  installerUrls,
  legacyComposeInstalled,
  localApiUrl,
  majorOf,
  pollApiHealth,
  resolveVault,
  SetupStop,
} from './setup.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-setup-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

async function* each<T>(rows: T[]): AsyncGenerator<T> {
  for (const row of rows) yield row;
}

interface FakeVault {
  id: string;
  name: string;
}
interface FakeSession {
  name: string;
  vault: { id: string };
  kind?: string | null;
  runtime?: string | null;
  startedBy: { person?: unknown; keyName?: string | null };
}

/** The SDK client setup uses, with vaults, their services and ended sessions in memory. */
const fakeClient = (
  vaults: FakeVault[] = [],
  services: Record<string, FakeService[]> = {},
  sessions: FakeSession[] = [],
) => {
  const client = {
    vaults: {
      list: vi.fn(async () => ({ data: vaults.slice(0, 1) })),
      get: vi.fn(async (id: string) => {
        const vault = vaults.find((candidate) => candidate.id === id);
        if (!vault) throw apiFailure(404, 'NOT_FOUND');
        return vault;
      }),
      iterate: vi.fn(() => each(vaults)),
      create: vi.fn(async ({ name }: { name: string }) => ({ id: 'vault-new', name })),
    },
    approvals: { list: vi.fn(async () => ({ data: [] })) },
    services: { iterate: vi.fn((vault: string) => each(services[vault] ?? [])) },
    agentSessions: { iterate: vi.fn((_filter: { status: string }) => each(sessions)) },
  };
  return { client, sdk: client as unknown as OneCLI };
};

describe('installer output and versions', () => {
  it('reads the installer’s dashboard and API addresses', () => {
    const output = 'OneCLI is running!\n\n  Dashboard: http://127.0.0.1:10254\n  API:       http://127.0.0.1:10256  \n';
    expect(installerUrls(output)).toEqual({ dashboard: 'http://127.0.0.1:10254', api: 'http://127.0.0.1:10256' });
    expect(installerUrls('nothing here')).toEqual({ dashboard: undefined, api: undefined });
  });

  it('reads the major version', () => {
    expect(majorOf('3.3.1')).toBe(3);
    expect(majorOf(' v12.0.0 ')).toBe(12);
    expect(majorOf('1.45.2')).toBe(1);
    expect(majorOf('latest')).toBeNull();
    expect(majorOf(undefined)).toBeNull();
    expect(majorOf(null)).toBeNull();
  });
});

describe('pollApiHealth', () => {
  const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it('is ok for a 3.x API that names its version', async () => {
    const fetchImpl = answer(200, { version: '3.3.1' });
    expect(await pollApiHealth('http://onecli.test', Date.now() + 1000, fetchImpl)).toEqual({
      status: 'ok',
      version: '3.3.1',
    });
    expect(fetchImpl).toHaveBeenCalledWith('http://onecli.test/v1/health', expect.anything());
  });

  it('is legacy for an older major or an answer with no version', async () => {
    expect(await pollApiHealth('http://onecli.test', Date.now() + 1000, answer(200, { version: '1.45.0' }))).toEqual({
      status: 'legacy',
      version: '1.45.0',
    });
    expect(await pollApiHealth('http://onecli.test', Date.now() + 1000, answer(200, { status: 'ok' }))).toEqual({
      status: 'legacy',
      version: undefined,
    });
  });

  it('is unreachable when nothing answers before the deadline', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await pollApiHealth('http://onecli.test', Date.now() + 50, fetchImpl)).toEqual({ status: 'unreachable' });
    expect(await pollApiHealth('http://onecli.test', Date.now() - 1, fetchImpl)).toEqual({ status: 'unreachable' });
  });

  it('keeps an earlier refusal when a retry fails', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockRejectedValue(new TypeError('fetch failed'));
    expect(await pollApiHealth('http://onecli.test', Date.now() + 1200, fetchImpl)).toEqual({
      status: 'legacy',
      version: undefined,
    });
  });

  it('waits for an API that is still starting, and never calls it older', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ version: '3.3.1' })));
    expect(await pollApiHealth('http://onecli.test', Date.now() + 3000, fetchImpl)).toEqual({
      status: 'ok',
      version: '3.3.1',
    });
    const starting = vi.fn(async () => new Response('{}', { status: 503 }));
    expect(await pollApiHealth('http://onecli.test', Date.now() + 50, starting)).toEqual({ status: 'unreachable' });
  });
});

describe('the local install', () => {
  it('finds the API from ~/.onecli/.env, with defaults', () => {
    expect(localApiUrl(dir)).toBe('http://127.0.0.1:10256');
    fs.writeFileSync(path.join(dir, '.env'), 'ONECLI_BIND_HOST=0.0.0.0\nONECLI_API_PORT=20256\n');
    expect(localApiUrl(dir)).toBe('http://0.0.0.0:20256');
    fs.writeFileSync(path.join(dir, '.env'), 'ONECLI_BIND_HOST=::1\n');
    expect(localApiUrl(dir)).toBe('http://[::1]:10256');
  });

  it('tells a 1.x all-in-one compose file from a 3.x one', () => {
    expect(legacyComposeInstalled(dir)).toBe(false);
    const compose = path.join(dir, 'docker-compose.yml');
    fs.writeFileSync(compose, 'services:\n  onecli:\n    container_name: onecli\n');
    expect(legacyComposeInstalled(dir)).toBe(true);
    fs.writeFileSync(compose, 'services:\n  app:\n    image: ghcr.io/onecli/onecli:1.45.0\n');
    expect(legacyComposeInstalled(dir)).toBe(true);
    fs.writeFileSync(
      compose,
      'services:\n  api:\n    container_name: onecli-api\n    image: ghcr.io/onecli/onecli-api:3.3.1\n  gateway:\n    container_name: onecli-gateway\n',
    );
    expect(legacyComposeInstalled(dir)).toBe(false);
  });
});

describe('createOwnerKey', () => {
  const login = { email: 'admin@nanoclaw.local', password: 'fixture-password', name: 'NanoClaw admin' };
  const signedUp = () =>
    new Response('{}', {
      status: 200,
      headers: [
        ['set-cookie', 'better-auth.session_token=fixture-session; Path=/; HttpOnly'],
        ['set-cookie', 'better-auth.session_data=fixture-data; Path=/'],
      ],
    });
  const routes = (handlers: Record<string, (init?: RequestInit) => Response>) => {
    const calls: Array<{ path: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(url)).pathname;
      calls.push({ path: pathname, init: init! });
      const handler = handlers[pathname];
      return handler ? handler(init) : new Response('{}', { status: 404 });
    });
    return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
  };

  it('signs up, confirms the password, makes a manage+approve key and signs out', async () => {
    const { calls, fetchImpl } = routes({
      '/auth/sign-up/email': signedUp,
      '/v2/session/confirmation': () => new Response(null, { status: 204 }),
      '/v2/keys': () => new Response(JSON.stringify({ key: 'oc_key_fixture' }), { status: 201 }),
      '/auth/sign-out': () => new Response('{}'),
    });
    const key = await createOwnerKey(
      'http://127.0.0.1:10256',
      'http://127.0.0.1:10254/o/x',
      login,
      'NanoClaw (host)',
      fetchImpl,
    );
    expect(key).toBe('oc_key_fixture');
    expect(calls.map((call) => call.path)).toEqual([
      '/auth/sign-up/email',
      '/v2/session/confirmation',
      '/v2/keys',
      '/auth/sign-out',
    ]);
    const cookie = 'better-auth.session_token=fixture-session; better-auth.session_data=fixture-data';
    for (const call of calls.slice(1)) {
      expect(call.init.headers).toMatchObject({ Cookie: cookie, Origin: 'http://127.0.0.1:10254' });
    }
    expect(calls[0].init.headers).not.toHaveProperty('Cookie');
    expect(JSON.parse(calls[2].init.body as string)).toEqual({
      name: 'NanoClaw (host)',
      permissions: ['manage', 'approve'],
      expiresInDays: null,
    });
    expect(calls.every((call) => call.init.redirect === 'error')).toBe(true);
  });

  it.each([
    [403, { error: { code: 'FORBIDDEN' } }],
    [400, { code: 'SIGNUP_ONE_PERSON', message: 'One person only' }],
  ])('stops with a hint when the install already has an owner (%i)', async (status, body) => {
    const { calls, fetchImpl } = routes({
      '/auth/sign-up/email': () => new Response(JSON.stringify(body), { status }),
    });
    const made = createOwnerKey('http://api.test', 'http://dash.test', login, 'k', fetchImpl);
    await expect(made).rejects.toBeInstanceOf(SetupStop);
    await expect(made).rejects.toMatchObject({
      code: 'onecli_owner_exists',
      hint: expect.stringContaining('http://dash.test'),
    });
    expect(calls).toHaveLength(1);
  });

  it('signs in with a saved login instead of signing up', async () => {
    const { calls, fetchImpl } = routes({
      '/auth/sign-in/email': signedUp,
      '/v2/session/confirmation': () => new Response(null, { status: 204 }),
      '/v2/keys': () => new Response(JSON.stringify({ key: 'oc_key_fixture' }), { status: 201 }),
      '/auth/sign-out': () => new Response('{}'),
    });
    await expect(createOwnerKey('http://api.test', 'http://dash.test', login, 'k', fetchImpl, true)).resolves.toBe(
      'oc_key_fixture',
    );
    expect(calls.map((call) => call.path)).toEqual([
      '/auth/sign-in/email',
      '/v2/session/confirmation',
      '/v2/keys',
      '/auth/sign-out',
    ]);
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ email: login.email, password: login.password });
  });

  it('signs in again when the first confirmation is refused, as on an install upgraded from 1.x', async () => {
    // The first signed-in request hands the 1.x data to the new person and answers 401.
    const fresh = () =>
      new Response('{}', { headers: [['set-cookie', 'better-auth.session_token=adopted; Path=/; HttpOnly']] });
    let confirmations = 0;
    const { calls, fetchImpl } = routes({
      '/auth/sign-up/email': signedUp,
      '/auth/sign-in/email': fresh,
      '/v2/session/confirmation': () =>
        ++confirmations === 1
          ? new Response(JSON.stringify({ error: { code: 'unauthenticated' } }), { status: 401 })
          : new Response(null, { status: 204 }),
      '/v2/keys': () => new Response(JSON.stringify({ key: 'oc_key_fixture' }), { status: 201 }),
      '/auth/sign-out': () => new Response('{}'),
    });
    await expect(createOwnerKey('http://api.test', 'http://dash.test', login, 'k', fetchImpl)).resolves.toBe(
      'oc_key_fixture',
    );
    expect(calls.map((call) => call.path)).toEqual([
      '/auth/sign-up/email',
      '/v2/session/confirmation',
      '/auth/sign-out',
      '/auth/sign-in/email',
      '/v2/session/confirmation',
      '/v2/keys',
      '/auth/sign-out',
    ]);
    expect(calls[2].init.headers).toMatchObject({ Cookie: expect.stringContaining('fixture-session') });
    for (const call of calls.slice(4)) {
      expect(call.init.headers).toMatchObject({ Cookie: 'better-auth.session_token=adopted' });
    }
  });

  it('stops after one more sign-in when the confirmation is still refused', async () => {
    const { calls, fetchImpl } = routes({
      '/auth/sign-up/email': signedUp,
      '/auth/sign-in/email': signedUp,
      '/v2/session/confirmation': () =>
        new Response(JSON.stringify({ error: { code: 'unauthenticated' } }), { status: 401 }),
      '/auth/sign-out': () => new Response('{}'),
    });
    await expect(createOwnerKey('http://api.test', 'http://dash.test', login, 'k', fetchImpl)).rejects.toThrow(
      'OneCLI password confirmation failed: unauthenticated',
    );
    expect(calls.filter((call) => call.path === '/v2/session/confirmation')).toHaveLength(2);
    expect(calls.at(-1)?.path).toBe('/auth/sign-out');
  });

  it('signs up with a saved login that does not sign in, as on a fresh OneCLI', async () => {
    const { calls, fetchImpl } = routes({
      '/auth/sign-in/email': () => new Response(JSON.stringify({ code: 'INVALID_EMAIL_OR_PASSWORD' }), { status: 401 }),
      '/auth/sign-up/email': signedUp,
      '/v2/session/confirmation': () => new Response(null, { status: 204 }),
      '/v2/keys': () => new Response(JSON.stringify({ key: 'oc_key_fixture' }), { status: 201 }),
      '/auth/sign-out': () => new Response('{}'),
    });
    await expect(createOwnerKey('http://api.test', 'http://dash.test', login, 'k', fetchImpl, true)).resolves.toBe(
      'oc_key_fixture',
    );
    expect(calls.slice(0, 2).map((call) => call.path)).toEqual(['/auth/sign-in/email', '/auth/sign-up/email']);
  });

  it('stops when the email is taken and the saved login does not sign in', async () => {
    const { fetchImpl } = routes({
      '/auth/sign-in/email': () => new Response(JSON.stringify({ code: 'INVALID_EMAIL_OR_PASSWORD' }), { status: 401 }),
      '/auth/sign-up/email': () =>
        new Response(JSON.stringify({ code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL' }), { status: 422 }),
    });
    await expect(
      createOwnerKey('http://api.test', 'http://dash.test', login, 'k', fetchImpl, true),
    ).rejects.toMatchObject({ code: 'onecli_owner_exists' });
  });

  it('replaces this install’s unsaved key when its name is taken', async () => {
    let creates = 0;
    const { calls, fetchImpl } = routes({
      '/auth/sign-in/email': signedUp,
      '/v2/session/confirmation': () => new Response(null, { status: 204 }),
      '/v2/keys': (init) =>
        init?.method === 'POST'
          ? ++creates === 1
            ? new Response(JSON.stringify({ error: { code: 'conflict' } }), { status: 409 })
            : new Response(JSON.stringify({ key: 'oc_key_fixture' }), { status: 201 })
          : new Response(
              JSON.stringify({
                data: [
                  { id: 'key_other', name: 'Other' },
                  { id: 'key_lost', name: 'k' },
                ],
                nextCursor: null,
              }),
            ),
      '/v2/keys/key_lost': (init) => new Response(null, { status: init?.method === 'DELETE' ? 204 : 405 }),
      '/auth/sign-out': () => new Response('{}'),
    });
    await expect(createOwnerKey('http://api.test', 'http://dash.test', login, 'k', fetchImpl, true)).resolves.toBe(
      'oc_key_fixture',
    );
    expect(calls.map((call) => `${call.init.method ?? 'GET'} ${call.path}`)).toEqual([
      'POST /auth/sign-in/email',
      'POST /v2/session/confirmation',
      'POST /v2/keys',
      'GET /v2/keys',
      'DELETE /v2/keys/key_lost',
      'POST /v2/keys',
      'POST /auth/sign-out',
    ]);
  });

  it('signs out even when making the key fails', async () => {
    const { calls, fetchImpl } = routes({
      '/auth/sign-up/email': signedUp,
      '/v2/session/confirmation': () => new Response(null, { status: 204 }),
      '/v2/keys': () => new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), { status: 429 }),
      '/auth/sign-out': () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(createOwnerKey('http://api.test', 'http://dash.test', login, 'k', fetchImpl)).rejects.toThrow(
      'OneCLI key creation failed: RATE_LIMITED',
    );
    expect(calls.at(-1)?.path).toBe('/auth/sign-out');
  });

  it('refuses a sign-up with no session and an answer with no key', async () => {
    const noCookie = routes({ '/auth/sign-up/email': () => new Response('{}') });
    await expect(createOwnerKey('http://api.test', 'http://dash.test', login, 'k', noCookie.fetchImpl)).rejects.toThrow(
      /no session cookie/,
    );
    const noKey = routes({
      '/auth/sign-up/email': signedUp,
      '/v2/session/confirmation': () => new Response(null, { status: 204 }),
      '/v2/keys': () => new Response(JSON.stringify({ key: 'sk-not-a-onecli-key' }), { status: 201 }),
      '/auth/sign-out': () => new Response('{}'),
    });
    await expect(createOwnerKey('http://api.test', 'http://dash.test', login, 'k', noKey.fetchImpl)).rejects.toThrow(
      'OneCLI answered no key',
    );
    expect(noKey.calls.at(-1)?.path).toBe('/auth/sign-out');
  });
});

describe('checkKey', () => {
  it('is ok for a key that lists vaults and approvals', async () => {
    expect(await checkKey(fakeClient().sdk)).toBe('ok');
  });

  it.each([
    ['vaults', 401, 'unauthenticated'],
    ['vaults', 403, 'no_manage'],
    ['approvals', 403, 'no_approve'],
  ] as const)('maps a %s %i to %s', async (resource, status, state) => {
    const { client, sdk } = fakeClient();
    client[resource].list.mockRejectedValueOnce(apiFailure(status));
    expect(await checkKey(sdk)).toBe(state);
  });

  it('throws anything else', async () => {
    const { client, sdk } = fakeClient();
    client.approvals.list.mockRejectedValueOnce(apiFailure(500));
    await expect(checkKey(sdk)).rejects.toMatchObject({ statusCode: 500 });
  });
});

describe('resolveVault', () => {
  const nano = { id: 'vault-nano', name: 'NanoClaw' };
  const work = { id: 'vault-work', name: 'Work' };
  const home = { id: 'vault-home', name: 'Home' };
  const data = () => path.join(dir, 'data');

  it('uses the configured vault first', async () => {
    const { sdk } = fakeClient([nano, work]);
    expect(await resolveVault(sdk, { configured: 'vault-work', legacyInstall: true, dataDir: data() })).toEqual({
      id: 'vault-work',
      name: 'Work',
      how: 'configured',
    });
  });

  it('falls back to the vault named NanoClaw when the configured one is gone', async () => {
    const { sdk } = fakeClient([work, nano]);
    expect(await resolveVault(sdk, { configured: 'vault-gone', legacyInstall: false, dataDir: data() })).toMatchObject({
      id: 'vault-nano',
      how: 'named',
    });
  });

  it('rethrows a configured vault refused for another reason', async () => {
    const { client, sdk } = fakeClient([nano]);
    client.vaults.get.mockRejectedValueOnce(apiFailure(403, 'FORBIDDEN'));
    await expect(
      resolveVault(sdk, { configured: 'vault-nano', legacyInstall: false, dataDir: data() }),
    ).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('stops on two vaults named NanoClaw', async () => {
    const { sdk } = fakeClient([nano, { id: 'vault-nano-2', name: 'NanoClaw' }]);
    await expect(resolveVault(sdk, { legacyInstall: false, dataDir: data() })).rejects.toMatchObject({
      code: 'onecli_vault_ambiguous',
    });
  });

  it('after an upgrade, picks the vault holding the most recorded model keys', async () => {
    await recordProviderCredentials(data(), 'claude', ['svc-claude', 'svc-claude-2']);
    await recordProviderCredentials(data(), 'codex', ['svc-codex']);
    const { client, sdk } = fakeClient([work, home], {
      'vault-work': [service({ id: 'svc-codex', name: 'Codex' })],
      'vault-home': [service({ id: 'svc-claude', name: 'Anthropic' }), service({ id: 'svc-claude-2', name: 'Other' })],
    });
    expect(await resolveVault(sdk, { legacyInstall: true, dataDir: data() })).toEqual({
      id: 'vault-home',
      name: 'Home',
      how: 'upgraded',
    });
    expect(client.vaults.create).not.toHaveBeenCalled();
  });

  it('after an upgrade with nothing recorded, counts keys under the names setup saves', async () => {
    const { sdk } = fakeClient([work, home], {
      'vault-work': [service({ id: 'svc-a', name: 'Anthropic' }), service({ id: 'svc-c', name: 'Codex' })],
      'vault-home': [service({ id: 'svc-t', name: 'Tavily' })],
    });
    expect(await resolveVault(sdk, { legacyInstall: true, dataDir: data() })).toMatchObject({
      id: 'vault-work',
      how: 'upgraded',
    });
  });

  it('makes a NanoClaw vault otherwise', async () => {
    const holder = { 'vault-work': [service({ id: 'svc-a', name: 'Anthropic' })] };
    for (const legacyInstall of [false, true]) {
      const { client, sdk } = fakeClient([work], legacyInstall ? {} : holder);
      expect(await resolveVault(sdk, { legacyInstall, dataDir: data() })).toEqual({
        id: 'vault-new',
        name: 'NanoClaw',
        how: 'created',
      });
      expect(client.vaults.create).toHaveBeenCalledExactlyOnceWith({ name: 'NanoClaw' });
    }
  });
});

describe('adoptUpgradedGroups', () => {
  const data = () => path.join(dir, 'data');
  const upgraded = (name: string, vault: string): FakeSession => ({
    name,
    vault: { id: vault },
    kind: null,
    runtime: null,
    startedBy: { person: null, keyName: null },
  });
  const snapshot = (groups: Record<string, string[]>, secrets: string[]) =>
    saveLegacyGrants(data(), {
      groups: Object.fromEntries(Object.entries(groups).map(([id, ids]) => [id, { name: id, serviceIds: ids }])),
      services: Object.fromEntries(secrets.map((id) => [id, { name: id }])),
    });
  const unset = { service: null, allow: 0, ask: 0, never: 0 } as const;
  const asks = { service: 'ask', allow: 0, ask: 0, never: 0 } as const;

  it('gives each group exactly what its 1.x agent held, from the saved copy', async () => {
    await recordProviderCredentials(data(), 'claude', ['svc-claude']);
    snapshot(
      { 'ag-main': ['svc-claude', 'svc-gh'], 'ag-side': ['svc-claude', 'svc-tavily'], 'ag-ops': ['svc-vercel'] },
      ['svc-claude', 'svc-gh', 'svc-tavily', 'svc-vercel'],
    );
    const { client, sdk } = fakeClient(
      [],
      {
        // The move made one vault for main and side and set what they did not share to ask.
        'vault-install': [
          service({ id: 'svc-claude', name: 'Anthropic' }),
          service({ id: 'svc-gh', name: 'GitHub', permissionSummary: asks }),
          service({ id: 'svc-tavily', name: 'Tavily', permissionSummary: asks }),
          service({ id: 'svc-new', name: 'Added later' }),
        ],
        'vault-ops': [service({ id: 'svc-vercel', name: 'Vercel' })],
      },
      [
        upgraded('main', 'vault-install'),
        upgraded('side', 'vault-install'),
        upgraded('ops', 'vault-ops'),
        // Labelled or started by someone: not the upgrade's.
        { ...upgraded('side', 'vault-ops'), kind: 'claude' },
        { ...upgraded('main', 'vault-ops'), startedBy: { person: { id: 'u1' } } },
      ],
    );
    const groups = [
      { id: 'ag-main', name: 'main' },
      { id: 'ag-side', name: 'side' },
      { id: 'ag-ops', name: 'ops' },
    ];
    expect(await adoptUpgradedGroups(sdk, groups, 'vault-install', data())).toEqual({
      adopted: 3,
      ungranted: ['Added later'],
      snapshot: true,
    });
    expect(client.agentSessions.iterate).toHaveBeenCalledWith({ status: 'ended' });
    expect(readSessionRecord(data()).groups).toEqual({
      'ag-main': { grants: ['svc-gh'] },
      'ag-side': { grants: ['svc-tavily'] },
      'ag-ops': { vaultId: 'vault-ops', grants: ['svc-vercel'] },
    });
  });

  it('without a saved copy, grants only from a vault the move made for one agent', async () => {
    await recordProviderCredentials(data(), 'claude', ['svc-claude']);
    const { sdk } = fakeClient(
      [],
      {
        'vault-install': [
          service({ id: 'svc-claude', name: 'Anthropic' }),
          service({ id: 'svc-gh', name: 'GitHub', permissionSummary: asks }),
          service({ id: 'svc-tavily', name: 'Tavily', permissionSummary: asks }),
        ],
        'vault-ops': [
          service({ id: 'svc-vercel', name: 'Vercel' }),
          service({ id: 'svc-unheld', name: 'Unheld', permissionSummary: unset }),
        ],
      },
      [upgraded('main', 'vault-install'), upgraded('side', 'vault-install'), upgraded('ops', 'vault-ops')],
    );
    const groups = [
      { id: 'ag-main', name: 'main' },
      { id: 'ag-side', name: 'side' },
      { id: 'ag-ops', name: 'ops' },
      { id: 'ag-new', name: 'new' },
    ];
    expect(await adoptUpgradedGroups(sdk, groups, 'vault-install', data())).toEqual({
      adopted: 1,
      ungranted: ['GitHub', 'Tavily'],
      snapshot: false,
    });
    // main and side shared a vault: neither gets the other's key.
    expect(readSessionRecord(data()).groups).toEqual({
      'ag-ops': { vaultId: 'vault-ops', grants: ['svc-vercel'] },
    });
  });

  it('keeps a group with no saved grants in its old vault with nothing', async () => {
    snapshot({ 'ag-main': [] }, []);
    const { sdk } = fakeClient([], { 'vault-ops': [service({ id: 'svc-vercel', name: 'Vercel' })] }, [
      upgraded('main', 'vault-ops'),
      upgraded('other', 'vault-ops'),
    ]);
    expect(await adoptUpgradedGroups(sdk, [{ id: 'ag-main', name: 'main' }], 'vault-install', data())).toMatchObject({
      adopted: 1,
    });
    expect(readSessionRecord(data()).groups['ag-main']).toEqual({ vaultId: 'vault-ops', grants: [] });
  });

  it('leaves groups already in the record alone, and reads no sessions when all are', async () => {
    await updateSessionRecord(data(), (record) => {
      record.groups['ag-main'] = { grants: ['svc-kept'] };
    });
    const { client, sdk } = fakeClient([], { 'vault-ops': [service({ id: 'svc-vercel', name: 'Vercel' })] }, [
      upgraded('main', 'vault-ops'),
    ]);
    expect(await adoptUpgradedGroups(sdk, [{ id: 'ag-main', name: 'main' }], 'vault-install', data())).toEqual({
      adopted: 0,
      ungranted: [],
      snapshot: false,
    });
    expect(client.agentSessions.iterate).not.toHaveBeenCalled();
    expect(readSessionRecord(data()).groups['ag-main']).toEqual({ grants: ['svc-kept'] });
  });
});

describe('allowModelKeys', () => {
  it('sets recorded model keys at ask or unset to allow, keeping tool levels, and nothing else', async () => {
    const data = path.join(dir, 'data');
    await recordProviderCredentials(data, 'claude', ['svc-claude', 'svc-claude-2', 'svc-claude-3', 'svc-blocked']);
    const level = (service: 'allow' | 'ask' | 'never' | null) => ({ service, allow: 0, ask: 0, never: 0 });
    const { client, sdk } = fakeClient([], {
      'vault-1': [
        service({ id: 'svc-claude', name: 'Anthropic', permissionSummary: level('ask') }),
        service({ id: 'svc-claude-2', name: 'Anthropic 2', permissionSummary: level(null) }),
        service({ id: 'svc-claude-3', name: 'Anthropic 3', permissionSummary: level('allow') }),
        service({ id: 'svc-blocked', name: 'Blocked', permissionSummary: level('never') }),
        service({ id: 'svc-gh', name: 'GitHub', permissionSummary: level('ask') }),
      ],
    });
    const getPermissions = vi.fn(async () => ({
      service: 'ask',
      tools: [
        { tool: 't1', level: 'never', name: 't1', class: 'write', description: '' },
        { tool: 't2', level: null, name: 't2', class: 'read', description: '' },
      ],
    }));
    const setPermissions = vi.fn(async () => ({}));
    Object.assign(client.services, { getPermissions, setPermissions });
    expect(await allowModelKeys(sdk, 'vault-1', data)).toEqual(['Anthropic', 'Anthropic 2']);
    expect(setPermissions.mock.calls).toEqual([
      ['svc-claude', { service: 'allow', tools: [{ tool: 't1', level: 'never' }] }],
      ['svc-claude-2', { service: 'allow', tools: [{ tool: 't1', level: 'never' }] }],
    ]);
  });

  it('also sets the keys a 1.x agent held to allow, but not apps or keys no agent held', async () => {
    const data = path.join(dir, 'data');
    saveLegacyGrants(data, {
      groups: {
        'ag-a': { name: 'A', serviceIds: ['svc-tavily', 'svc-gmail'] },
        'ag-b': { name: 'B', serviceIds: ['svc-echo'] },
      },
      services: { 'svc-tavily': { name: 'Tavily' }, 'svc-gmail': { name: 'Gmail' }, 'svc-echo': { name: 'Echo' } },
    });
    const level = (service: 'allow' | 'ask' | 'never' | null) => ({ service, allow: 0, ask: 0, never: 0 });
    const { client, sdk } = fakeClient([], {
      'vault-1': [
        service({ id: 'svc-tavily', name: 'Tavily', permissionSummary: level('ask') }),
        service({ id: 'svc-echo', name: 'Echo', permissionSummary: level('never') }),
        service({ id: 'svc-gmail', name: 'Gmail', kind: 'app', permissionSummary: level('ask') }),
        service({ id: 'svc-unheld', name: 'Unheld', permissionSummary: level('ask') }),
      ],
    });
    const setPermissions = vi.fn(async () => ({}));
    Object.assign(client.services, {
      getPermissions: vi.fn(async () => ({ service: 'ask', tools: [] })),
      setPermissions,
    });
    expect(await allowModelKeys(sdk, 'vault-1', data)).toEqual(['Tavily']);
    expect(setPermissions.mock.calls).toEqual([['svc-tavily', { service: 'allow', tools: [] }]]);
  });
});
