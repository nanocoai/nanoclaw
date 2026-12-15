import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import type { Approval, OneCLI } from '@onecli-sh/sdk';

import type { GatewayApprovalRequest, GatewaySessionInput } from './gateway-provider-registry.js';
import type { SessionRecord } from './onecli-sessions.js';

// A OneCLI in memory: one vault's services, its agent sessions, and its held calls.
const api = vi.hoisted(() => ({
  services: [] as Array<{ id: string; name: string; app: string | null; hosts: string[]; vaultId: string }>,
  sessions: new Map<string, { id: string; token: string; vaultId: string; services: string[] }>(),
  /** Token -> the error its own calls answer with (e.g. session_over). */
  tokenErrors: new Map<string, { status: number; code: string }>(),
  calls: [] as string[],
  create: vi.fn(),
  get: vi.fn(),
  addService: vi.fn(),
  sandbox: vi.fn(),
  list: vi.fn(),
  decide: vi.fn(),
  nextId: 0,
}));

vi.mock('@onecli-sh/sdk', () => {
  class OneCLIApiError extends Error {
    constructor(
      readonly statusCode: number,
      readonly code: string,
      readonly details: Array<{ issue?: string }> = [],
    ) {
      super(`OneCLI ${statusCode} ${code}`);
    }
  }
  class OneCLI {
    services = {
      iterate: async function* (vault: string) {
        api.calls.push(`GET /v2/vaults/${vault}/services`);
        for (const service of api.services) if (service.vaultId === vault) yield service;
      },
    };
    agentSessions = { create: api.create, get: api.get, addService: api.addService };
    approvals = { list: api.list, decide: api.decide };
    static agentSession({ token }: { token: string }) {
      return { sandbox: () => api.sandbox(token) };
    }
  }
  return { OneCLI, OneCLIApiError };
});
// Per run, so parallel runs never share one data directory.
const { ADAPTER_DATA } = vi.hoisted(() => ({
  ADAPTER_DATA: `/tmp/nanoclaw-onecli-adapter-${process.pid}-${Date.now()}`,
}));
vi.mock('../config.js', async (original) => ({
  ...(await original<typeof import('../config.js')>()),
  DATA_DIR: ADAPTER_DATA,
}));

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));
vi.mock('../env.js', () => ({
  readEnvFile: () => ({
    ONECLI_URL: 'http://localhost:1',
    ONECLI_API_KEY: 'unused',
    ONECLI_VAULT_ID: 'vault1',
    ANTHROPIC_BASE_URL: 'https://anthropic.example.com',
  }),
}));

import {
  claudeAuthEnv,
  containerEnv,
  contributionFromConfig,
  grantProviderCredentials,
  isHostLocalAddress,
  remoteProxyWarning,
  withProviderEnv,
} from './onecli.js';
import { recordProviderCredentials } from './onecli-provider-credentials.js';
import { log } from '../log.js';
import { getGatewayProviderRegistration } from './gateway-provider-registry.js';

const provider = getGatewayProviderRegistration('onecli')!;
const scope = { ownsAgentGroup: vi.fn(async (id: string) => id === 'g1') };
const subscribe = (decide: Parameters<typeof provider.approvals.subscribe>[0], signal: AbortSignal) =>
  provider.approvals.subscribe(decide, signal, undefined, scope);
const groupInput = (group: string, provider = 'claude'): GatewaySessionInput => ({
  key: { installSlug: 'install', agentGroupId: group, sessionId: `s-${group}` },
  runtimeIdentity: `install/${group}/s-${group}`,
  groupName: group,
  provider,
  containerName: 'fixture-agent',
  capabilities: {} as never,
});
const input = (sessionId: string): GatewaySessionInput => ({
  key: { installSlug: 'install', agentGroupId: 'g1', sessionId },
  runtimeIdentity: `install/g1/${sessionId}`,
  groupName: 'Group One',
  containerName: 'fixture-agent',
  capabilities: {} as never,
});

const PEM = '-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----\n';
const sessionEnv = (token: string): Record<string, string> => ({
  HTTPS_PROXY: `http://x:${token}@127.0.0.1:10255`,
  HTTP_PROXY: `http://x:${token}@127.0.0.1:10255`,
  ONECLI_API_HOST: 'http://localhost:10256',
  ONECLI_AGENT_TOKEN: token,
  NODE_EXTRA_CA_CERTS: '/tmp/onecli/gateway-ca.pem',
  SSL_CERT_FILE: '/tmp/onecli/ca-bundle.pem',
  NO_PROXY: 'localhost,127.0.0.1',
});

/** The mocked SDK's error, as the adapter's own `instanceof` sees it. */
async function apiError(status: number, code: string, details: Array<{ issue?: string }> = []): Promise<Error> {
  const { OneCLIApiError } = await import('@onecli-sh/sdk');
  const Ctor = OneCLIApiError as unknown as new (s: number, c: string, d: Array<{ issue?: string }>) => Error;
  return new Ctor(status, code, details);
}

const sessionsFile = () => path.join(ADAPTER_DATA, 'onecli', 'sessions.json');
const readSessions = (): SessionRecord => JSON.parse(fs.readFileSync(sessionsFile(), 'utf8'));
function writeSessions(record: SessionRecord): void {
  fs.mkdirSync(path.dirname(sessionsFile()), { recursive: true, mode: 0o700 });
  fs.writeFileSync(sessionsFile(), JSON.stringify(record), { mode: 0o600 });
}
function addService(id: string, name: string, app: string | null = null, vaultId = 'vault1') {
  api.services.push({ id, name, app, hosts: [`${id}.example.com`], vaultId });
}
/** A session OneCLI already holds, as an earlier spawn left it. */
function liveSession(id: string, services: string[] = [], vaultId = 'vault1') {
  const token = `oc_agent_${id}`;
  api.sessions.set(id, { id, token, vaultId, services });
  return { id, token, vaultId };
}

let fetchMock: MockInstance<typeof fetch>;
let fetchRoutes: Record<string, (init?: RequestInit) => Response | Promise<Response>>;
const fetched = (pathname: string) => fetchMock.mock.calls.some(([url]) => new URL(String(url)).pathname === pathname);

beforeEach(() => {
  vi.clearAllMocks();
  fs.rmSync(ADAPTER_DATA, { recursive: true, force: true });
  api.services.length = 0;
  api.sessions.clear();
  api.tokenErrors.clear();
  api.calls.length = 0;
  api.nextId = 0;
  api.sandbox.mockImplementation(async (token: string) => {
    const err = api.tokenErrors.get(token);
    if (err) throw await apiError(err.status, err.code);
    return { env: sessionEnv(token) };
  });
  api.create.mockImplementation(async (body: { vaultId: string; services: string[] }) => {
    api.calls.push('POST /v2/agent-sessions');
    const id = `ses${++api.nextId}`;
    const token = `oc_agent_tok${api.nextId}`;
    api.sessions.set(id, { id, token, vaultId: body.vaultId, services: [...body.services] });
    return { id, token, env: sessionEnv(token) };
  });
  api.get.mockImplementation(async (id: string) => {
    api.calls.push(`GET /v2/agent-sessions/${id}`);
    return { id, services: (api.sessions.get(id)?.services ?? []).map((service) => ({ id: service })) };
  });
  api.addService.mockImplementation(async (id: string, service: string) => {
    api.calls.push(`PUT /v2/agent-sessions/${id}/services/${service}`);
    api.sessions.get(id)!.services.push(service);
  });
  api.list.mockResolvedValue({ data: [], truncated: false });
  api.decide.mockResolvedValue({});
  fetchRoutes = {
    '/v1/gateway/ca': () => new Response(PEM),
    '/v1/health': () => Response.json({ status: 'ok' }),
    '/v1/secrets': () => Response.json([]),
  };
  fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const { pathname } = new URL(String(url));
    api.calls.push(`fetch ${pathname}`);
    const route = fetchRoutes[pathname];
    if (!route) throw new Error(`unexpected fetch ${String(url)}`);
    return route(init);
  });
});

afterEach(() => {
  vi.useRealTimers();
  fetchMock.mockRestore();
  fs.rmSync(ADAPTER_DATA, { recursive: true, force: true });
});

describe('OneCLI gateway package', () => {
  const approval = (id: string, sessionId: string | null, overrides: Partial<Approval> = {}): Approval => ({
    id,
    app: null,
    createdAt: new Date(Date.now() + 1_000).toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    request: { action: null, details: [], host: 'api.example.test', method: 'POST', path: '/resource' },
    serviceId: null,
    sessionId,
    sessionName: 'Group One',
    status: 'pending',
    tool: null,
    vaultId: 'vault1',
    ...overrides,
  });
  const twoGroups = () =>
    writeSessions({
      version: 1,
      groups: {
        'copy-a': { grants: [], session: { id: 'ses-a', token: 'oc_agent_a', vaultId: 'vault1' } },
        'copy-b': { grants: [], session: { id: 'ses-b', token: 'oc_agent_b', vaultId: 'vault1' } },
        g1: { grants: [], session: { id: 'ses-g1', token: 'oc_agent_g1', vaultId: 'vault1' } },
      },
    });

  it.each(['copy-a', 'copy-b'])('leaves foreign requests untouched: %s', async (owned) => {
    twoGroups();
    const requests = ['copy-a', 'copy-b'].flatMap((group) =>
      [false, true].map((stale) =>
        approval(`${group}-${stale ? 'stale' : 'fresh'}`, `ses-${group.slice(-1)}`, {
          createdAt: new Date(stale ? 0 : Date.now() + 1000).toISOString(),
          sessionName: group,
        }),
      ),
    );
    api.list.mockResolvedValue({ data: requests, truncated: false });
    const controller = new AbortController();
    const decide = vi.fn(async () => 'approve' as const);
    const running = provider.approvals.subscribe(decide, controller.signal, undefined, {
      ownsAgentGroup: async (id: string) => id === owned,
    });
    try {
      await vi.waitFor(() => expect(api.decide).toHaveBeenCalledTimes(2));
      expect(api.decide.mock.calls.sort(([a], [b]) => a.localeCompare(b))).toEqual([
        [`${owned}-fresh`, { vault: 'vault1', decision: 'approve' }],
        [`${owned}-stale`, { vault: 'vault1', decision: 'deny' }],
      ]);
      expect(decide).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      await running;
    }
  });

  it('submits no decision if installation ownership cannot be read, and asks again on the next poll', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    twoGroups();
    api.list.mockResolvedValue({ data: [approval('a1', 'ses-g1')], truncated: false });
    const ownsAgentGroup = vi.fn().mockRejectedValueOnce(new Error('ownership unavailable')).mockResolvedValue(false);
    const controller = new AbortController();
    const decide = vi.fn(async () => 'approve' as const);
    const running = provider.approvals.subscribe(decide, controller.signal, undefined, { ownsAgentGroup });
    await vi.advanceTimersByTimeAsync(0);
    expect(decide).not.toHaveBeenCalled();
    expect(api.decide).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ownsAgentGroup).toHaveBeenCalledTimes(2);
    expect(api.decide).not.toHaveBeenCalled();
    controller.abort();
    await running;
  });

  it('keeps same-basename stubs separate across destinations and agents on the real filesystem', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-stubs-'));
    try {
      const config = {
        env: { SSL_CERT_FILE: '/tmp/bundle.pem' },
        caCertificate: 'CA',
        caCertificateContainerPath: '/tmp/ca.pem',
        credentialStubs: [
          { containerPath: '/first/config.json', content: 'first-stub' },
          { containerPath: '/second/config.json', content: 'second-stub' },
        ],
      };
      const first = contributionFromConfig(config, 'g1', root);
      const second = contributionFromConfig(
        { ...config, credentialStubs: [{ containerPath: '/first/config.json', content: 'other-agent' }] },
        'g2',
        root,
      );
      const a = first.mounts!.find((m) => m.containerPath === '/first/config.json')!;
      const b = first.mounts!.find((m) => m.containerPath === '/second/config.json')!;
      expect(a.hostPath).not.toBe(b.hostPath);
      expect(fs.readFileSync(a.hostPath, 'utf8')).toBe('first-stub');
      expect(fs.readFileSync(b.hostPath, 'utf8')).toBe('second-stub');
      expect(second.mounts!.find((m) => m.containerPath === '/first/config.json')!.hostPath).not.toBe(a.hostPath);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('propagates approval startup failure so core can reconnect', async () => {
    api.list.mockRejectedValueOnce(await apiError(403, 'forbidden'));
    await expect(subscribe(async () => 'deny', new AbortController().signal)).rejects.toThrow('403');
  });

  it('owns endpoint configuration and returns a typed session contribution', async () => {
    const controller = new AbortController();
    const lease = await provider.sessions.ensure(input('s1'), controller.signal);

    expect(api.create).toHaveBeenCalledWith({ vaultId: 'vault1', services: [], noExpiry: true, name: 'Group One' });
    expect(lease.contribution).toMatchObject({
      env: {
        HTTPS_PROXY: 'http://x:oc_agent_tok1@host.docker.internal:10255',
        ANTHROPIC_BASE_URL: 'https://anthropic.example.com',
        ANTHROPIC_AUTH_TOKEN: 'gateway-managed',
      },
      networkAccess: {
        endpoint: 'host.docker.internal',
        target: { kind: 'runtime', identity: 'onecli-gateway' },
      },
    });
    expect(JSON.stringify(lease.contribution)).not.toContain('unused');
    expect(readSessions().groups.g1).toEqual({
      grants: [],
      session: { id: 'ses1', token: 'oc_agent_tok1', vaultId: 'vault1' },
    });
    expect(fs.statSync(sessionsFile()).mode & 0o777).toBe(0o600);
    expect(withProviderEnv({}, '')).toEqual({});
    controller.abort();
  });

  it('an adopted session (no provider given) reads and writes no grants', async () => {
    writeSessions({ version: 1, groups: { g1: { grants: [], session: liveSession('sesG1') } } });
    const controller = new AbortController();
    await provider.sessions.ensure(input('s1'), controller.signal);
    expect(api.calls).toEqual(['fetch /v1/gateway/ca']);
    controller.abort();
  });

  it('a new group gets only the model credential for its provider, before its container config', async () => {
    writeRecord(ADAPTER_DATA, { claude: ['sec-model'], codex: ['sec-codex'] });
    for (const { id, name } of DEFAULT_VAULT) addService(id, name);
    const controller = new AbortController();
    await provider.sessions.ensure(groupInput('g1'), controller.signal);
    expect(api.calls).toEqual([
      'GET /v2/vaults/vault1/services',
      'POST /v2/agent-sessions',
      'GET /v2/agent-sessions/ses1',
      'GET /v2/vaults/vault1/services',
      'PUT /v2/agent-sessions/ses1/services/sec-model',
      'fetch /v1/gateway/ca',
    ]);
    expect(api.sessions.get('ses1')!.services).toEqual(['sec-model']);
    controller.abort();
  });

  let data: string;
  beforeEach(() => {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-grants-'));
  });
  afterEach(() => fs.rmSync(data, { recursive: true, force: true }));
  const grant = (gateway: ReturnType<typeof fakeGateway>, provider = 'claude') =>
    grantProviderCredentials(SESSION, 'g1', provider, { client: gateway.client, dataDir: data });
  const attached = (gateway: ReturnType<typeof fakeGateway>) =>
    gateway.calls.filter((c) => c.startsWith('PUT ')).map((c) => c.split('/').at(-1));

  it('never attaches tool secrets or app connections: a Vercel or Dial secret stays opt-in', async () => {
    writeRecord(data, { claude: ['sec-model'] });
    const gateway = fakeGateway();
    await expect(grant(gateway)).resolves.toEqual(['sec-model']);
    expect(attached(gateway)).toEqual(['sec-model']);
  });

  it('a group that switched provider gets the new provider credential and keeps the old grant', async () => {
    writeRecord(data, { claude: ['sec-model'], codex: ['sec-codex'] });
    const gateway = fakeGateway({ held: ['sec-model'] });
    await expect(grant(gateway, 'codex')).resolves.toEqual(['sec-codex']);
    expect(gateway.held).toEqual(['sec-model', 'sec-codex']);
  });

  it('attaches nothing when the agent already holds its model credential', async () => {
    writeRecord(data, { claude: ['sec-model'] });
    const gateway = fakeGateway({ held: ['sec-model', 'sec-vercel'] });
    await expect(grant(gateway)).resolves.toEqual([]);
    expect(attached(gateway)).toEqual([]);
  });

  it('a login saved after the group existed is attached on the next spawn', async () => {
    const vault = [{ id: 'sec-model', name: 'Anthropic' }];
    const gateway = fakeGateway({ held: ['sec-model'], vault });
    await expect(grant(gateway, 'codex')).resolves.toEqual([]);
    // `/add-codex` saves and records its credential while the group exists.
    vault.push({ id: 'sec-codex', name: 'Codex' });
    writeRecord(data, { claude: ['sec-model'], codex: ['sec-codex'] });
    await expect(grant(gateway, 'codex')).resolves.toEqual(['sec-codex']);
  });

  it('two installs on one gateway: only this install’s recorded credential, never the other’s same-named one', async () => {
    writeRecord(data, { claude: ['sec-model'] });
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-model', name: 'Anthropic' },
        { id: 'sec-other-install', name: 'Anthropic' },
      ],
    });
    await expect(grant(gateway)).resolves.toEqual(['sec-model']);
  });

  it('after the real writer records this install id, the first spawn attaches only that id, not another same-named key', async () => {
    await recordProviderCredentials(data, 'claude', ['sec-own']);
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-own', name: 'Anthropic' },
        { id: 'sec-other-install', name: 'Anthropic' },
      ],
    });
    await expect(grant(gateway)).resolves.toEqual(['sec-own']);
    expect(readRecord(data)).toEqual({ providers: { claude: ['sec-own'] }, matched: ['claude'] });
  });

  it('an unrecorded install with duplicate saved names refuses to guess, attaches nothing, and names the ids', async () => {
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-a', name: 'Anthropic' },
        { id: 'sec-b', name: 'Anthropic' },
      ],
    });
    await expect(grant(gateway)).rejects.toThrow(/sec-a.*sec-b|sec-b.*sec-a/);
    expect(gateway.calls.some((c) => c.startsWith('PUT'))).toBe(false);
    expect(fs.existsSync(path.join(data, 'onecli', 'provider-credentials.json'))).toBe(false);
  });

  it('an install with no record matches the secrets NanoClaw saved once per provider, then records them', async () => {
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-model', name: 'Anthropic' },
        { id: 'sec-codex', name: 'Codex' },
        { id: 'sec-oc', name: 'OpenCode openrouter' },
        { id: 'sec-vercel', name: 'Vercel API Token' },
      ],
    });
    await expect(grant(gateway)).resolves.toEqual(['sec-model']);
    await expect(grant(gateway, 'opencode')).resolves.toEqual(['sec-oc']);
    expect(readRecord(data)).toEqual({
      providers: { claude: ['sec-model'], opencode: ['sec-oc'] },
      matched: ['claude', 'opencode'],
    });
  });

  it('matches names only: a typed key under another name may be one user’s, so it is not adopted', async () => {
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-model', name: 'Anthropic', type: 'anthropic' },
        { id: 'sec-bob', name: 'Anthropic (Bob)', type: 'anthropic' },
        { id: 'sec-chatgpt', name: 'OpenCode ChatGPT', type: 'openai' },
      ],
    });
    await expect(grant(gateway)).resolves.toEqual(['sec-model']);
    await expect(grant(gateway, 'codex')).resolves.toEqual([]);
  });

  it('an older Claude key under another name is not adopted: the host errors with the login that fixes it', async () => {
    // Older setup accepted any type=anthropic secret, so an upgraded install's key may not be named Anthropic.
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-renamed', name: 'Claude key', type: 'anthropic' },
        { id: 'sec-vercel', name: 'Vercel API Token', type: 'generic' },
      ],
    });
    await expect(grant(gateway)).resolves.toEqual([]);
    expect(attached(gateway)).toEqual([]);
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('pnpm exec tsx setup/index.ts --step gateway-auth claude'),
      expect.objectContaining({ provider: 'claude', unrecorded: ['Claude key'] }),
    );
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('No model credential'), expect.anything());
  });

  it('a converted group that still holds the unrecorded key gets a warning, not an error, and keeps working', async () => {
    const gateway = fakeGateway({
      held: ['sec-renamed'],
      vault: [{ id: 'sec-renamed', name: 'Claude key', type: 'anthropic' }],
    });
    await expect(grant(gateway)).resolves.toEqual([]);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('--step gateway-auth claude'),
      expect.objectContaining({ unrecorded: ['Claude key'] }),
    );
  });

  it('names only Codex-shaped keys for a Codex group, never another provider’s', async () => {
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-chatgpt', name: 'My ChatGPT', type: 'generic', hostPattern: 'chatgpt.com' },
        { id: 'sec-oc', name: 'OpenCode ChatGPT', type: 'openai' },
      ],
    });
    await expect(grant(gateway, 'codex')).resolves.toEqual([]);
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('--step gateway-auth codex'),
      expect.objectContaining({ unrecorded: ['My ChatGPT'] }),
    );
  });

  it('an unrecorded install adopts both Cursor entries once for a Cursor group, and nothing else', async () => {
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-model', name: 'Anthropic' },
        { id: 'sec-cursor', name: 'Cursor' },
        { id: 'sec-cursor-models', name: 'Cursor models' },
        { id: 'sec-notes', name: 'Cursor notes' },
      ],
    });
    await expect(grant(gateway, 'cursor')).resolves.toEqual(['sec-cursor', 'sec-cursor-models']);
    expect(readRecord(data)).toEqual({
      providers: { cursor: ['sec-cursor', 'sec-cursor-models'] },
      matched: ['cursor'],
    });
  });

  it('a provider with no saved names is never marked matched, so names added in a later release still adopt once', async () => {
    const gateway = fakeGateway({ vault: [{ id: 'sec-model', name: 'Anthropic' }] });
    await expect(grant(gateway, 'ollama')).resolves.toEqual([]);
    expect(fs.existsSync(path.join(data, 'onecli', 'provider-credentials.json'))).toBe(false);
  });

  it('matches by name only once: after this install’s credential is deleted, another same-named one is not adopted', async () => {
    writeRecord(data, { claude: ['sec-gone'] });
    const gateway = fakeGateway({ vault: [{ id: 'sec-other', name: 'Anthropic' }] });
    await expect(grant(gateway)).resolves.toEqual([]);
    expect(readRecord(data)).toEqual({ providers: { claude: ['sec-gone'] }, matched: ['claude'] });
  });

  it('a login recorded before the first spawn wins over the legacy name match', async () => {
    await recordProviderCredentials(data, 'opencode', ['sec-oc']);
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-oc', name: 'OpenCode openrouter' },
        { id: 'sec-chatgpt', name: 'OpenCode ChatGPT', type: 'openai' },
      ],
    });
    await expect(grant(gateway, 'opencode')).resolves.toEqual(['sec-oc']);
    expect(readRecord(data)).toEqual({ providers: { opencode: ['sec-oc'] }, matched: ['opencode'] });
  });

  it('a held record lock never fails or stalls the spawn: the matched credential is attached and the lock named', async () => {
    fs.mkdirSync(path.join(data, 'onecli'), { recursive: true });
    fs.writeFileSync(path.join(data, 'onecli', 'provider-credentials.json.lock'), 'other-host 1');
    const gateway = fakeGateway({ vault: [{ id: 'sec-model', name: 'Anthropic' }] });
    await expect(grant(gateway)).resolves.toEqual(['sec-model']);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not record'),
      expect.objectContaining({
        provider: 'claude',
        lock: path.join(data, 'onecli', 'provider-credentials.json.lock'),
      }),
    );
    expect(fs.existsSync(path.join(data, 'onecli', 'provider-credentials.json'))).toBe(false);
  });

  it('with the lock held, a match another writer already committed is used as recorded, not widened', async () => {
    fs.mkdirSync(path.join(data, 'onecli'), { recursive: true });
    fs.writeFileSync(path.join(data, 'onecli', 'provider-credentials.json.lock'), 'other-host 1');
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-recorded', name: 'Claude for work' },
        { id: 'sec-legacy', name: 'Anthropic' },
      ],
      // The lock holder commits its own recorded id and then dies holding the lock.
      onVaultRead: () => writeRecord(data, { claude: ['sec-recorded'] }),
    });
    await expect(grant(gateway)).resolves.toEqual(['sec-recorded']);
  });

  it('a login that records its id while this spawn reads the vault wins over the legacy match', async () => {
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-recorded', name: 'Claude for work' },
        { id: 'sec-legacy', name: 'Anthropic' },
      ],
      // A setup script records its id (the real writer leaves `matched` unset) mid-spawn.
      onVaultRead: () => recordProviderCredentials(data, 'claude', ['sec-recorded']),
    });
    await expect(grant(gateway)).resolves.toEqual(['sec-recorded']);
    expect(readRecord(data)).toEqual({ providers: { claude: ['sec-recorded'] }, matched: ['claude'] });
  });

  it('a recorded id that left the vault is not replaced by a name match, even before the match ran', async () => {
    writeRecord(data, { claude: ['sec-gone'] }, []);
    const gateway = fakeGateway({ vault: [{ id: 'sec-other', name: 'Anthropic' }] });
    await expect(grant(gateway)).resolves.toEqual([]);
    expect(readRecord(data)).toEqual({ providers: { claude: ['sec-gone'] }, matched: ['claude'] });
  });

  it.each([
    ['under the lock', false],
    ['with the lock held', true],
  ])('a login recorded after the vault was read keeps its id although that read misses it (%s)', async (_n, held) => {
    if (held) {
      fs.mkdirSync(path.join(data, 'onecli'), { recursive: true });
      fs.writeFileSync(path.join(data, 'onecli', 'provider-credentials.json.lock'), 'other-host 1');
    }
    const gateway = fakeGateway({
      vault: [{ id: 'sec-other', name: 'Anthropic' }],
      // This install's login saves and records sec-own after the vault list was taken.
      onVaultRead: () => writeRecord(data, { claude: ['sec-own'] }, []),
    });
    await expect(grant(gateway)).resolves.toEqual([]);
    expect(gateway.calls.some((c) => c.includes('sec-other'))).toBe(false);
    if (!held) expect(readRecord(data)).toEqual({ providers: { claude: ['sec-own'] }, matched: ['claude'] });
  });

  it('duplicate names do not fail the spawn when a login records one of them meanwhile', async () => {
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-a', name: 'Anthropic' },
        { id: 'sec-b', name: 'Anthropic' },
      ],
      onVaultRead: () => recordProviderCredentials(data, 'claude', ['sec-a']),
    });
    await expect(grant(gateway)).resolves.toEqual(['sec-a']);
  });

  it('a match another host finished meanwhile is not repeated (checked again under the lock)', async () => {
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-recorded', name: 'Claude for work' },
        { id: 'sec-legacy', name: 'Anthropic' },
      ],
      // Another host process records its id and finishes the match while this one reads the vault.
      onVaultRead: () => writeRecord(data, { claude: ['sec-recorded'] }),
    });
    await expect(grant(gateway)).resolves.toEqual(['sec-recorded']);
    expect(readRecord(data)).toEqual({ providers: { claude: ['sec-recorded'] }, matched: ['claude'] });
  });

  it('after the one-time match, only recorded ids count (a renamed or new same-named secret adds nothing)', async () => {
    writeRecord(data, { codex: ['sec-codex'] });
    const gateway = fakeGateway({
      vault: [
        { id: 'sec-codex', name: 'renamed by the operator' },
        { id: 'sec-openai', name: 'OpenAI' },
      ],
    });
    await expect(grant(gateway, 'codex')).resolves.toEqual(['sec-codex']);
  });

  it('with no model credential for the provider, warns and lets the spawn go on (keyless endpoints)', async () => {
    const gateway = fakeGateway({ vault: [{ id: 'sec-vercel', name: 'Vercel API Token' }] });
    await expect(grant(gateway, 'opencode')).resolves.toEqual([]);
    expect(attached(gateway)).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('No model credential'), {
      agentGroupId: 'g1',
      provider: 'opencode',
    });
  });

  it('refuses to guess when the record file is unreadable', async () => {
    fs.mkdirSync(path.join(data, 'onecli'), { recursive: true });
    fs.writeFileSync(path.join(data, 'onecli', 'provider-credentials.json'), '{"claude": "sec-model"}');
    await expect(grant(fakeGateway())).rejects.toThrow(/must hold provider names/);
  });

  it('an interrupted first setup is repaired by the next spawn; nothing is deleted', async () => {
    writeRecord(ADAPTER_DATA, { claude: ['sec-model'] });
    addService('sec-model', 'sec-model');
    addService('sec-vercel', 'sec-vercel');
    api.addService.mockRejectedValueOnce(await apiError(503, 'unavailable'));
    const first = new AbortController();
    const second = new AbortController();
    try {
      await expect(provider.sessions.ensure(groupInput('g1'), first.signal)).rejects.toThrow(
        /could not grant the claude model credential to agent group g1.*the next spawn retries/,
      );
      expect(api.sessions.get('ses1')!.services).toEqual([]);
      expect(fetched('/v1/gateway/ca')).toBe(false);
      await provider.sessions.ensure(groupInput('g1'), second.signal);
      expect(api.sessions.get('ses1')!.services).toEqual(['sec-model']);
      expect(api.create).toHaveBeenCalledTimes(1);
    } finally {
      first.abort();
      second.abort();
    }
  });

  it('concurrent spawns for one group share one session start and one grants check, and all wait for it', async () => {
    writeRecord(ADAPTER_DATA, { claude: ['sec-model'] });
    addService('sec-model', 'Anthropic');
    const add = api.addService.getMockImplementation()!;
    api.addService.mockImplementationOnce(async (id: string, service: string) => {
      await new Promise((r) => setTimeout(r, 20));
      await add(id, service);
      api.calls.push('granted');
    });
    const first = new AbortController();
    const second = new AbortController();
    try {
      await Promise.all([
        provider.sessions.ensure(groupInput('g1'), first.signal).then(() => api.calls.push('ready 1')),
        provider.sessions.ensure(groupInput('g1'), second.signal).then(() => api.calls.push('ready 2')),
      ]);
      const granted = api.calls.indexOf('granted');
      expect(granted).toBeGreaterThan(-1);
      expect(api.calls.indexOf('ready 1')).toBeGreaterThan(granted);
      expect(api.calls.indexOf('ready 2')).toBeGreaterThan(granted);
      expect(api.create).toHaveBeenCalledTimes(1);
      expect(api.get).toHaveBeenCalledTimes(1);
    } finally {
      first.abort();
      second.abort();
    }
  });

  it('a failed grant fails every concurrent spawn for the group', async () => {
    writeRecord(ADAPTER_DATA, { claude: ['sec-model'] });
    addService('sec-model', 'Anthropic');
    api.addService.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 20));
      throw await apiError(500, 'internal');
    });
    const first = new AbortController();
    const second = new AbortController();
    try {
      const results = await Promise.allSettled([
        provider.sessions.ensure(groupInput('g1'), first.signal),
        provider.sessions.ensure(groupInput('g1'), second.signal),
      ]);
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
      expect(fetched('/v1/gateway/ca')).toBe(false);
    } finally {
      first.abort();
      second.abort();
    }
  });

  describe('Claude login placeholder', () => {
    const secrets = (...rows: Array<Record<string, unknown>>) => {
      fetchRoutes['/v1/secrets'] = () => Response.json(rows);
    };
    const key = (id: string, authMode: string, scope = 'workspace') => ({
      id,
      type: 'anthropic',
      scope,
      metadata: { authMode },
    });

    it('gives a Claude agent the placeholder of its key kind when no custom endpoint is set', async () => {
      secrets(key('sec-api', 'api-key'));
      await expect(claudeAuthEnv('claude', 'vault1', ADAPTER_DATA, '')).resolves.toEqual({
        ANTHROPIC_API_KEY: 'placeholder',
      });
      secrets(key('sec-oauth', 'oauth'), { id: 'sec-openai', type: 'openai', metadata: { authMode: 'api-key' } });
      await expect(claudeAuthEnv('claude', 'vault1', ADAPTER_DATA, '')).resolves.toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: 'placeholder',
      });
      expect(fetchMock).toHaveBeenCalledWith('http://localhost:1/v1/secrets', {
        headers: { Authorization: 'Bearer unused', 'X-Workspace-Id': 'vault1' },
        signal: expect.any(AbortSignal),
      });
    });

    it('follows the key the gateway injects: recorded, then the vault one, then the lowest id', async () => {
      secrets(key('sec-b', 'oauth'), key('sec-a', 'api-key'), key('sec-0org', 'api-key', 'organization'));
      await expect(claudeAuthEnv('claude', 'vault1', ADAPTER_DATA, '')).resolves.toEqual({
        ANTHROPIC_API_KEY: 'placeholder',
      });
      await recordProviderCredentials(ADAPTER_DATA, 'claude', ['sec-b', 'sec-0org']);
      await expect(claudeAuthEnv('claude', 'vault1', ADAPTER_DATA, '')).resolves.toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: 'placeholder',
      });
    });

    it('defaults to the API key placeholder for a key with no kind or a refused read, and stops on an API outage', async () => {
      secrets({ id: 'sec-legacy', type: 'anthropic', metadata: null });
      await expect(claudeAuthEnv('claude', 'vault1', ADAPTER_DATA, '')).resolves.toEqual({
        ANTHROPIC_API_KEY: 'placeholder',
      });
      fetchRoutes['/v1/secrets'] = () => new Response('no', { status: 403 });
      await expect(claudeAuthEnv('claude', 'vault1', ADAPTER_DATA, '')).resolves.toEqual({
        ANTHROPIC_API_KEY: 'placeholder',
      });
      fetchRoutes['/v1/secrets'] = () => new Response('down', { status: 503 });
      await expect(claudeAuthEnv('claude', 'vault1', ADAPTER_DATA, '')).rejects.toThrow('status 503');
    });

    it('leaves other agents and a custom endpoint alone, without a read', async () => {
      await expect(claudeAuthEnv('codex', 'vault1', ADAPTER_DATA, '')).resolves.toEqual({});
      await expect(claudeAuthEnv(undefined, 'vault1', ADAPTER_DATA, '')).resolves.toEqual({});
      await expect(claudeAuthEnv('claude', 'vault1', ADAPTER_DATA, 'https://anthropic.example.com')).resolves.toEqual(
        {},
      );
      expect(fetched('/v1/secrets')).toBe(false);
    });
  });

  describe('ChatGPT login stand-in', () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const stubContent = JSON.stringify({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        id_token: `${encode({ alg: 'HS256' })}.${encode({
          'https://api.openai.com/auth': {
            chatgpt_plan_type: 'free',
            chatgpt_user_id: 'onecli-managed',
            chatgpt_account_id: 'onecli-managed',
          },
        })}.c2ln`,
        access_token: 'onecli-managed',
        refresh_token: 'onecli-managed',
        account_id: 'onecli-managed',
      },
    });
    const withStub = () => {
      fetchRoutes['/v1/credential-stubs/codex'] = () => Response.json({ content: stubContent });
    };
    const codexGroup = () => groupInput('g1', 'codex');
    const stagedStub = (lease: Awaited<ReturnType<typeof provider.sessions.ensure>>) =>
      JSON.parse(
        fs.readFileSync(
          lease.contribution.mounts!.find((m) => m.containerPath === '/home/node/.codex/auth.json')!.hostPath,
          'utf8',
        ),
      );
    const authClaims = (staged: { tokens: { id_token: string } }) =>
      JSON.parse(Buffer.from(staged.tokens.id_token.split('.')[1], 'base64url').toString())[
        'https://api.openai.com/auth'
      ];

    it('stages the stored login workspace id from OneCLI secret metadata', async () => {
      withStub();
      fetchRoutes['/v1/secrets'] = () =>
        Response.json([
          { type: 'anthropic', metadata: { authMode: 'oauth' } },
          { type: 'openai', metadata: { authMode: 'oauth', accountId: 'ws-real-1' } },
        ]);
      const controller = new AbortController();
      try {
        const lease = await provider.sessions.ensure(codexGroup(), controller.signal);
        expect(fetchMock).toHaveBeenCalledWith('http://localhost:1/v1/secrets', {
          headers: { Authorization: 'Bearer unused', 'X-Workspace-Id': 'vault1' },
          signal: expect.any(AbortSignal),
        });
        const staged = stagedStub(lease);
        expect(staged.tokens.account_id).toBe('ws-real-1');
        expect(staged.tokens.access_token).toBe('onecli-managed');
        // A made-up free plan hides plan-gated tools such as image generation.
        expect(authClaims(staged)).toEqual({ chatgpt_user_id: 'onecli-managed', chatgpt_account_id: 'ws-real-1' });
      } finally {
        controller.abort();
      }
    });

    it('stops the spawn when OneCLI cannot serve the stand-in or the metadata, as for the certificate', async () => {
      fetchRoutes['/v1/credential-stubs/codex'] = () => new Response('', { status: 503 });
      await expect(provider.sessions.ensure(codexGroup(), new AbortController().signal)).rejects.toThrow(
        'OneCLI Codex login stand-in unavailable',
      );
      withStub();
      fetchRoutes['/v1/secrets'] = () => new Response('', { status: 503 });
      await expect(provider.sessions.ensure(codexGroup(), new AbortController().signal)).rejects.toThrow(
        'OneCLI secret metadata unavailable',
      );
      fetchRoutes['/v1/gateway/ca'] = () => new Response('', { status: 503 });
      await expect(provider.sessions.ensure(input('s1'), new AbortController().signal)).rejects.toThrow(
        'OneCLI gateway certificate unavailable',
      );
    });

    it('keeps the placeholder and warns when the metadata is refused or names no single login', async () => {
      for (const response of [
        new Response('', { status: 403 }),
        Response.json([
          { type: 'openai', metadata: { authMode: 'oauth', accountId: 'ws-1' } },
          { type: 'openai', metadata: { authMode: 'oauth', accountId: 'ws-2' } },
        ]),
      ]) {
        withStub();
        fetchRoutes['/v1/secrets'] = () => response;
        vi.mocked(log.warn).mockClear();
        const controller = new AbortController();
        try {
          const lease = await provider.sessions.ensure(codexGroup(), controller.signal);
          expect(stagedStub(lease).tokens.account_id).toBe('onecli-managed');
          expect(authClaims(stagedStub(lease))).not.toHaveProperty('chatgpt_plan_type');
          expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('placeholder account id'), expect.anything());
        } finally {
          controller.abort();
        }
      }
    });

    it('does not ask OneCLI for metadata when no stand-in needs it', async () => {
      const controller = new AbortController();
      try {
        await provider.sessions.ensure(input('s1'), controller.signal);
        expect(fetched('/v1/secrets')).toBe(false);
        expect(fetched('/v1/credential-stubs/codex')).toBe(false);
      } finally {
        controller.abort();
      }
    });
  });

  it('shares one health monitor across live leases and reports failure to each session', async () => {
    vi.useFakeTimers();
    fetchRoutes['/v1/health'] = () => Promise.reject(new Error('offline'));
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = await provider.sessions.ensure(input('s1'), firstController.signal);
    const second = await provider.sessions.ensure(input('s2'), secondController.signal);
    const unavailable = vi.fn();
    first.onUnavailable?.(unavailable);
    second.onUnavailable?.(unavailable);

    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/health'))).toHaveLength(1);
    expect(unavailable).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);

    firstController.abort();
    secondController.abort();
  });

  it('translates native approvals once and stops the subscription on cancellation', async () => {
    twoGroups();
    const native = approval('native-1', 'ses-g1', {
      sessionName: 'Group <@U123>',
      request: {
        action: null,
        details: [],
        host: 'api.example.test:443',
        method: 'POST',
        path: '/resource',
      },
    });
    api.list.mockResolvedValue({
      data: [native, approval('stale', 'ses-g1', { createdAt: new Date(0).toISOString() })],
    });
    const decide = vi.fn(async (_request: GatewayApprovalRequest) => 'approve' as const);
    const controller = new AbortController();
    const subscription = subscribe(decide, controller.signal);
    await vi.waitFor(() => expect(api.decide).toHaveBeenCalledTimes(2));

    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'native-1',
        trigger: 'policy',
        destination: { host: 'api.example.test', method: 'POST' },
        agentGroupId: 'g1',
        createdAt: native.createdAt,
        title: 'Credentials Request',
        audit: { method: 'POST', host: 'api.example.test', path: '/resource' },
      }),
    );
    expect(decide.mock.calls[0][0].question).not.toContain('<@U123>');
    expect(api.decide).toHaveBeenCalledWith('native-1', { vault: 'vault1', decision: 'approve' });
    expect(api.decide).toHaveBeenCalledWith('stale', { vault: 'vault1', decision: 'deny' });
    expect(decide).toHaveBeenCalledTimes(1);

    controller.abort();
    await subscription;
  });

  it('leaves an unavailable card unanswered and ignores a call answered elsewhere', async () => {
    twoGroups();
    api.list.mockResolvedValue({ data: [approval('unavailable', 'ses-g1'), approval('gone', 'ses-g1')] });
    api.decide.mockRejectedValueOnce(await apiError(409, 'conflict'));
    const decide = vi.fn(async (request: GatewayApprovalRequest) =>
      request.id === 'unavailable' ? ('unavailable' as const) : ('deny' as const),
    );
    const controller = new AbortController();
    const subscription = subscribe(decide, controller.signal);
    await vi.waitFor(() => expect(api.decide).toHaveBeenCalledTimes(1));
    expect(api.decide).toHaveBeenCalledWith('gone', { vault: 'vault1', decision: 'deny' });
    expect(log.error).not.toHaveBeenCalled();
    controller.abort();
    await subscription;
  });
});

describe('OneCLI agent sessions', () => {
  beforeEach(() => {
    addService('sec-model', 'Anthropic', 'anthropic');
    addService('sec-tavily', 'Tavily');
    writeRecord(ADAPTER_DATA, { claude: ['sec-model'] });
  });

  it('starts a new group with the services granted to it and reuses its session on later spawns', async () => {
    writeSessions({ version: 1, groups: { g1: { grants: ['sec-tavily', 'sec-gone'] } } });
    const controller = new AbortController();
    await provider.sessions.ensure(groupInput('g1'), controller.signal);
    await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ services: ['sec-tavily'] }));
    expect(api.sessions.get('ses1')!.services).toEqual(['sec-tavily', 'sec-model']);
    expect(api.sandbox).toHaveBeenCalledWith('oc_agent_tok1');
  });

  it('starts the group on the vault its entry names', async () => {
    addService('sec-model2', 'Anthropic', 'anthropic', 'vault2');
    writeRecord(ADAPTER_DATA, { claude: ['sec-model2'] });
    writeSessions({ version: 1, groups: { g1: { vaultId: 'vault2', grants: [] } } });
    const controller = new AbortController();
    await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ vaultId: 'vault2' }));
    expect(api.sessions.get('ses1')!.services).toEqual(['sec-model2']);
  });

  it.each([
    [410, 'session_over'],
    [401, 'unauthenticated'],
    [404, 'not_found'],
  ])('replaces a session whose token answers %s %s', async (status, code) => {
    const old = liveSession('sesOld', ['sec-model']);
    api.tokenErrors.set(old.token, { status, code });
    writeSessions({ version: 1, groups: { g1: { grants: ['sec-tavily'], session: old } } });
    const controller = new AbortController();
    const lease = await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ services: ['sec-tavily'] }));
    expect(readSessions().groups.g1).toEqual({
      grants: ['sec-tavily'],
      session: { id: 'ses1', token: 'oc_agent_tok1', vaultId: 'vault1' },
    });
    expect(lease.contribution.env!.HTTPS_PROXY).toContain('oc_agent_tok1');
  });

  it('fails the spawn for a paused or unreachable session and never starts another', async () => {
    const old = liveSession('sesOld');
    writeSessions({ version: 1, groups: { g1: { grants: [], session: old } } });
    for (const [status, code] of [
      [403, 'session_paused'],
      [500, 'internal'],
    ] as const) {
      api.tokenErrors.set(old.token, { status, code });
      await expect(provider.sessions.ensure(groupInput('g1'), new AbortController().signal)).rejects.toThrow(code);
    }
    expect(api.create).not.toHaveBeenCalled();
  });

  it('never starts a session for a surviving container', async () => {
    const adopt = { ...groupInput('g1'), disposition: 'adopt' as const, provider: undefined };
    await expect(provider.sessions.ensure(adopt, new AbortController().signal)).rejects.toThrow(
      'no live OneCLI session to adopt',
    );
    const old = liveSession('sesOld');
    api.tokenErrors.set(old.token, { status: 410, code: 'session_over' });
    writeSessions({ version: 1, groups: { g1: { grants: [], session: old } } });
    await expect(provider.sessions.ensure(adopt, new AbortController().signal)).rejects.toThrow(
      'no live OneCLI session to adopt',
    );
    expect(api.create).not.toHaveBeenCalled();
  });

  it('gives a session the group id beside its name when a live session already has the name', async () => {
    api.create.mockRejectedValueOnce(await apiError(409, 'conflict', [{ issue: 'name_taken' }]));
    const controller = new AbortController();
    await provider.sessions.ensure({ ...groupInput('g1'), groupName: 'x'.repeat(80) }, controller.signal);
    controller.abort();
    expect(api.create.mock.calls.map(([body]) => body.name)).toEqual([
      'x'.repeat(64),
      `${'x'.repeat(64 - ' (g1)'.length)} (g1)`,
    ]);
    api.create.mockRejectedValueOnce(await apiError(409, 'conflict', [{ issue: 'something_else' }]));
    await expect(provider.sessions.ensure(groupInput('g2'), new AbortController().signal)).rejects.toThrow('409');
  });

  it('uses a session another spawn recorded while this one waited for the lock', async () => {
    const old = liveSession('sesOld');
    writeSessions({ version: 1, groups: { g1: { grants: [], session: old } } });
    const fresh = liveSession('sesNew');
    api.sandbox.mockImplementationOnce(async () => {
      writeSessions({ version: 1, groups: { g1: { grants: [], session: fresh } } });
      throw await apiError(410, 'session_over');
    });
    const controller = new AbortController();
    const lease = await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();
    expect(api.create).not.toHaveBeenCalled();
    expect(lease.contribution.env!.HTTPS_PROXY).toContain('oc_agent_sesNew');
  });

  it('refuses to start a second session when the record cannot be read', async () => {
    fs.mkdirSync(path.dirname(sessionsFile()), { recursive: true });
    fs.writeFileSync(sessionsFile(), '{"version":2}');
    await expect(provider.sessions.ensure(groupInput('g1'), new AbortController().signal)).rejects.toThrow(
      'must map agent group ids',
    );
    expect(api.create).not.toHaveBeenCalled();
  });

  it('mounts the certificate alone at NODE_EXTRA_CA_CERTS and a bundle holding it at SSL_CERT_FILE', async () => {
    const controller = new AbortController();
    const lease = await provider.sessions.ensure(groupInput('g1'), controller.signal);
    controller.abort();
    const ca = lease.contribution.mounts!.find((m) => m.containerPath === '/tmp/onecli/gateway-ca.pem')!;
    const bundle = lease.contribution.mounts!.find((m) => m.containerPath === '/tmp/onecli/ca-bundle.pem')!;
    expect(fs.readFileSync(ca.hostPath, 'utf8')).toBe(PEM);
    expect(fs.readFileSync(bundle.hostPath, 'utf8')).toContain(PEM.trim());
    expect(lease.contribution.mounts).toHaveLength(2);
    expect(() =>
      contributionFromConfig({ env: {}, caCertificate: PEM, caCertificateContainerPath: '/ca.pem' }, 'g1'),
    ).toThrow('names no certificate bundle');
  });

  it.each([
    ['localhost', true],
    ['127.8.0.1', true],
    ['[::1]', true],
    ['172.17.0.1', true],
    ['host.docker.internal', true],
    ['172.32.0.1', false],
    ['10.0.0.5', false],
    ['onecli.example.com', false],
  ])('%s is an address of this host: %s', (host, local) => {
    expect(isHostLocalAddress(host)).toBe(local);
  });

  it('points host-local proxy and API addresses at the container alias and leaves a remote one alone', () => {
    const env = containerEnv({ ...sessionEnv('oc_agent_abc'), https_proxy: 'http://x:t@gateway.example.com:10255' });
    expect(env.HTTPS_PROXY).toBe('http://x:oc_agent_abc@host.docker.internal:10255');
    expect(env.ONECLI_API_HOST).toBe('http://host.docker.internal:10256');
    expect(env.https_proxy).toBe('http://x:t@gateway.example.com:10255');
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1');
  });

  it('warns when a remote OneCLI hands agents an address on this host, and only then', () => {
    const env = (proxy: string) => ({ HTTPS_PROXY: `http://x:oc_agent_abc@${proxy}:10255` });
    const warning = remoteProxyWarning('http://onecli.example.com:10256', env('127.0.0.1'));
    expect(warning).toContain('ONECLI_AGENT_PROXY_ADDRESS=onecli.example.com:10255');
    expect(warning).not.toContain('oc_agent_abc');
    expect(remoteProxyWarning('http://onecli.example.com:10256', env('onecli.example.com'))).toBeUndefined();
    expect(remoteProxyWarning('http://172.17.0.1:10256', env('172.17.0.1'))).toBeUndefined();
    expect(remoteProxyWarning('http://onecli.example.com:10256', {})).toBeUndefined();
  });
});

const compatibilityFixtures = JSON.parse(fs.readFileSync('gateway-compat/onecli-summary/fixtures.json', 'utf8')) as {
  name: string;
  request: { host: string; method: string; path: string };
  summary: { action: string; details: { label: string; value: string }[] };
}[];

it.each(compatibilityFixtures)('preserves native OneCLI approval content: $name', async (fixture) => {
  writeSessions({
    version: 1,
    groups: { g1: { grants: [], session: { id: 'ses-g1', token: 'oc_agent_g1', vaultId: 'vault1' } } },
  });
  api.list.mockResolvedValue({
    data: [
      {
        id: 'native-fixture',
        app: null,
        createdAt: new Date(Date.now() + 1000).toISOString(),
        expiresAt: new Date(Date.now() + 30000).toISOString(),
        request: {
          ...fixture.request,
          action: fixture.summary.action,
          details: fixture.summary.details.map(({ label, value }) => ({ label, text: value })),
        },
        serviceId: null,
        sessionId: 'ses-g1',
        sessionName: 'Nano',
        status: 'pending',
        tool: null,
        vaultId: 'vault1',
      },
    ],
  });
  const decide = vi.fn(async (_request: GatewayApprovalRequest) => 'deny' as const);
  const controller = new AbortController();
  const subscription = subscribe(decide, controller.signal);
  await vi.waitFor(() => expect(decide).toHaveBeenCalled());
  expect(decide.mock.calls[0][0].summary).toEqual({
    agent: 'Nano',
    action: fixture.summary.action,
    details: fixture.summary.details,
    resource: `${fixture.request.method} ${fixture.request.host}${fixture.request.path}`,
    reason: 'The gateway policy requires human approval for this request.',
  });
  controller.abort();
  await subscription;
});

const SESSION = { id: 'ses-g1', token: 'oc_agent_g1', vaultId: 'vault1' };
const DEFAULT_VAULT: Array<{ id: string; name: string; type?: string; hostPattern?: string }> = [
  { id: 'sec-model', name: 'Anthropic' },
  { id: 'sec-codex', name: 'Codex' },
  { id: 'sec-vercel', name: 'Vercel API Token' },
  { id: 'sec-dial', name: 'Dial' },
];

/** Writes a record; providers listed in `matched` (default: all of them) are past their one-time name match. */
function writeRecord(dataDir: string, providers: Record<string, string[]>, matched = Object.keys(providers)): void {
  fs.mkdirSync(path.join(dataDir, 'onecli'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, 'onecli', 'provider-credentials.json'), JSON.stringify({ providers, matched }));
}

function readRecord(dataDir: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'onecli', 'provider-credentials.json'), 'utf8'));
}

/** The group's session (ses-g1) on a vault, as the SDK client reads and changes them. */
function fakeGateway(
  opts: {
    /** Service ids the group's session already holds. */
    held?: string[];
    vault?: Array<{ id: string; name: string; type?: string; hostPattern?: string }>;
    /** Runs once the vault was read, as another writer would meanwhile. */
    onVaultRead?: () => unknown;
  } = {},
) {
  const calls: string[] = [];
  const held = [...(opts.held ?? [])];
  const client = {
    services: {
      iterate: async function* (vault: string) {
        calls.push(`GET /v2/vaults/${vault}/services`);
        for (const s of opts.vault ?? DEFAULT_VAULT) {
          yield {
            id: s.id,
            name: s.name,
            app: s.type && s.type !== 'generic' ? s.type : null,
            hosts: s.hostPattern ? [s.hostPattern] : [],
          };
        }
        await opts.onVaultRead?.();
      },
    },
    agentSessions: {
      get: async (id: string) => {
        calls.push(`GET /v2/agent-sessions/${id}`);
        return { id, services: held.map((service) => ({ id: service })) };
      },
      addService: async (id: string, service: string) => {
        calls.push(`PUT /v2/agent-sessions/${id}/services/${service}`);
        held.push(service);
      },
    },
  };
  return { calls, held, client: client as unknown as OneCLI };
}
