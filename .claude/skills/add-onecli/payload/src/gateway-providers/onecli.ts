import { normalizeGatewayApprovalSummary } from '../gateway-approval-summary.js';
/** OneCLI typed configuration and supervised native approval adapter. */
import { OneCLI, OneCLIApiError, type Approval } from '@onecli-sh/sdk';

import { DATA_DIR } from '../config.js';
import { combinedCaBundle, stageOnecliFile } from './onecli-files.js';
import { storedAccountId, stubNeedsAccountId, withAccountId, withoutPlanClaim } from './onecli-chatgpt-stub.js';
import {
  adoptSavedProviderCredentials,
  hasSavedProviderNames,
  providerCredentialFile,
  type ProviderCredentialRecord,
  readProviderCredentials,
  RecordLockedError,
  unrecordedModelKeys,
  updateProviderCredentials,
} from './onecli-provider-credentials.js';
import {
  groupEntry,
  groupForSession,
  type GroupSession,
  readSessionRecord,
  updateSessionRecord,
} from './onecli-sessions.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';

import {
  registerGatewayProvider,
  type GatewayApprovalDecision,
  type GatewayApprovalRequest,
  type GatewayApprovalScope,
  type GatewayContribution,
  type GatewaySessionInput,
  type GatewaySessionLease,
} from './gateway-provider-registry.js';

const env = readEnvFile([
  'ONECLI_URL',
  'ONECLI_API_KEY',
  'ONECLI_VAULT_ID',
  'ONECLI_GATEWAY_CONTAINER',
  'ANTHROPIC_BASE_URL',
  'ONECLI_CONSOLE_URL',
]);
const onecliUrl = process.env.ONECLI_URL || env.ONECLI_URL;
const onecliApiKey = process.env.ONECLI_API_KEY || env.ONECLI_API_KEY;
const vaultId = process.env.ONECLI_VAULT_ID || env.ONECLI_VAULT_ID;
const gatewayContainer = process.env.ONECLI_GATEWAY_CONTAINER || env.ONECLI_GATEWAY_CONTAINER || 'onecli-gateway';
const anthropicBaseUrl = process.env.ANTHROPIC_BASE_URL || env.ANTHROPIC_BASE_URL;
const apiBase = (onecliUrl || 'https://api.onecli.sh').replace(/\/+$/, '');
// Made on first use: the SDK refuses to start without a key.
let onecliClient: OneCLI | undefined;
const onecli = () => (onecliClient ??= new OneCLI({ url: apiBase, key: onecliApiKey }));
const healthUrl = new URL('/v1/health', onecliUrl || 'https://api.onecli.sh').toString();
const liveLeases = new Set<{ unavailable?: string; notify?: (reason: string) => void }>();
let healthTimer: NodeJS.Timeout | null = null;
let probing = false;

type OneCLIContribution = Omit<GatewayContribution, 'networkAccess'>;
type GatewayMount = NonNullable<GatewayContribution['mounts']>[number];

/** What a container gets from OneCLI: its agent session's environment, the gateway's certificate, login stand-ins. */
export interface ContainerConfig {
  env: Record<string, string>;
  caCertificate: string;
  caCertificateContainerPath: string;
  credentialStubs?: Array<{ containerPath: string; content: string }>;
}

/** Loopback and the Docker bridge ranges: an address on this host, which a container reaches by the gateway alias. */
export function isHostLocalAddress(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '');
  return (
    bare === 'localhost' ||
    bare === '::1' ||
    /^127\./.test(bare) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(bare) ||
    bare === 'host.docker.internal'
  );
}

/** The session's environment for a container: proxy and API addresses on this host use the alias the driver maps. */
export function containerEnv(sessionEnv: Record<string, string>): Record<string, string> {
  const out = { ...sessionEnv };
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ONECLI_API_HOST']) {
    if (!out[name]) continue;
    const url = new URL(out[name]);
    if (isHostLocalAddress(url.hostname)) url.hostname = 'host.docker.internal';
    out[name] = url.toString().replace(/\/$/, '');
  }
  return out;
}

/**
 * A OneCLI on another host that hands agents a proxy address on this host:
 * every model call would hang. Says what to set on the gateway host.
 */
export function remoteProxyWarning(apiUrl: string, sessionEnv: Record<string, string>): string | undefined {
  const proxy = sessionEnv.HTTPS_PROXY ?? sessionEnv.https_proxy;
  if (!apiUrl || !proxy) return undefined;
  const apiHost = new URL(apiUrl).hostname;
  const proxyHost = new URL(proxy).hostname;
  if (isHostLocalAddress(apiHost) || !isHostLocalAddress(proxyHost)) return undefined;
  return (
    `The remote OneCLI gateway tells agents to use the proxy ${proxyHost}, their own machine, so model calls ` +
    `will hang with no reply. On the gateway host, set ONECLI_AGENT_PROXY_ADDRESS=${apiHost}:10255 ` +
    '(with your ONECLI_GATEWAY_PORT in place of 10255 if you set one) in ~/.onecli/.env and run ' +
    '`docker compose up -d` there: see "Remote gateway" in docs/onecli-upgrades.md.'
  );
}
let remoteProxyWarned = false;

/** Stage immutable per-content files; SDK temporary basenames are shared across agents. */
export function contributionFromConfig(
  config: ContainerConfig,
  groupScope: string,
  dataDir = DATA_DIR,
  accountId?: string,
): OneCLIContribution {
  const env = { ...config.env };
  const mounts: GatewayMount[] = [];
  const mount = (kind: 'ca' | 'combined' | 'stub', content: string, containerPath: string) => {
    mounts.push({
      class: 'allowlisted-extra',
      hostPath: stageOnecliFile(dataDir, kind, content),
      containerPath,
      mode: 'ro',
      groupScope,
    });
  };
  mount('ca', config.caCertificate, config.caCertificateContainerPath);
  // Every setting that replaces a trust store names this one file: the host's roots plus the gateway's certificate.
  if (!env.SSL_CERT_FILE) throw new Error('OneCLI session environment names no certificate bundle');
  mount('combined', combinedCaBundle(config.caCertificate) ?? config.caCertificate, env.SSL_CERT_FILE);
  for (const stub of config.credentialStubs ?? []) {
    const content = withoutPlanClaim(stub.content);
    mount('stub', accountId ? withAccountId(content, accountId) : content, stub.containerPath);
  }
  return { env, mounts };
}

/**
 * The stand-in's fixed account id fails a client's workspace check; OneCLI
 * keeps the real id as secret metadata. An unreachable API stops the spawn,
 * as a failed certificate fetch does; a stored login without one usable
 * id leaves the stand-in unchanged.
 */
export async function stubAccountId(config: ContainerConfig, vault: string): Promise<string | undefined> {
  if (!(config.credentialStubs ?? []).some((stub) => stubNeedsAccountId(stub.content))) return undefined;
  const headers: Record<string, string> = {};
  const apiKey = onecliApiKey ?? process.env.ONECLI_API_KEY;
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  headers['X-Workspace-Id'] = vault;
  const base = (onecliUrl || 'https://api.onecli.sh').replace(/\/+$/, '');
  const response = await fetch(`${base}/v1/secrets`, { headers, signal: AbortSignal.timeout(5_000) });
  if (response.status >= 500) throw new Error(`OneCLI secret metadata unavailable: status ${response.status}`);
  if (!response.ok) {
    log.warn('OneCLI secret metadata refused; login stand-in keeps its placeholder account id', {
      status: response.status,
    });
    return undefined;
  }
  const { accountId, logins } = storedAccountId(await response.json());
  if (!accountId) {
    log.warn('OneCLI login stand-in keeps its placeholder account id', {
      storedLogins: logins,
      hint: 'keep one ChatGPT login in OneCLI (onecli vaults services list / delete), then sign in again',
    });
  }
  return accountId;
}

/** The gateway's certificate, from the API. An unreachable API stops the spawn. */
async function gatewayCa(): Promise<string> {
  const response = await fetch(`${apiBase}/v1/gateway/ca`, { signal: AbortSignal.timeout(5_000) });
  const pem = response.ok ? await response.text() : '';
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) {
    throw new Error(`OneCLI gateway certificate unavailable: status ${response.status}`);
  }
  return pem;
}

/** The Codex login stand-in, for a Codex group. An unreachable API stops the spawn. */
async function credentialStubs(
  provider: string | undefined,
  vault: string,
): Promise<ContainerConfig['credentialStubs']> {
  if (provider !== 'codex') return [];
  const response = await fetch(`${apiBase}/v1/credential-stubs/codex`, {
    headers: { Authorization: `Bearer ${onecliApiKey ?? ''}`, 'X-Workspace-Id': vault },
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`OneCLI Codex login stand-in unavailable: status ${response.status}`);
  const { content } = (await response.json()) as { content?: unknown };
  if (typeof content !== 'string') throw new Error('OneCLI Codex login stand-in has no content');
  return [{ containerPath: '/home/node/.codex/auth.json', content }];
}

export function withProviderEnv(contribution: OneCLIContribution, baseUrl = anthropicBaseUrl): OneCLIContribution {
  if (!baseUrl) return contribution;
  return {
    ...contribution,
    env: { ...contribution.env, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: 'gateway-managed' },
  };
}

/**
 * Claude Code makes no model call without a credential in its env. The
 * gateway puts the real one on the wire, so a Claude agent gets a placeholder
 * of its key's kind, as OneCLI 1.x's container config gave it: a Claude
 * subscription token needs CLAUDE_CODE_OAUTH_TOKEN (the gateway replaces its
 * Authorization header), an API key ANTHROPIC_API_KEY. The key is the one the
 * gateway injects (a vault key before an org key, then the lowest id), and
 * OneCLI keeps its kind as metadata. A custom endpoint gets its own
 * (withProviderEnv). An unreachable API stops the spawn.
 */
export async function claudeAuthEnv(
  provider: string | undefined,
  vault: string,
  dataDir = DATA_DIR,
  baseUrl = anthropicBaseUrl,
): Promise<Record<string, string>> {
  if (provider !== 'claude' || baseUrl) return {};
  const response = await fetch(`${apiBase}/v1/secrets`, {
    headers: { Authorization: `Bearer ${onecliApiKey ?? ''}`, 'X-Workspace-Id': vault },
    signal: AbortSignal.timeout(5_000),
  });
  if (response.status >= 500) throw new Error(`OneCLI secret metadata unavailable: status ${response.status}`);
  const rows: unknown = response.ok ? await response.json() : [];
  const keys = (Array.isArray(rows) ? rows : []).filter(
    (row): row is { id: string; scope?: unknown; metadata?: { authMode?: unknown } | null } =>
      !!row && typeof row === 'object' && row.type === 'anthropic' && typeof row.id === 'string',
  );
  const recorded = new Set(readProviderCredentials(dataDir).providers.claude ?? []);
  const granted = keys.some((key) => recorded.has(key.id)) ? keys.filter((key) => recorded.has(key.id)) : keys;
  const rank = (key: (typeof keys)[number]) => `${key.scope === 'workspace' ? 0 : 1}${key.id}`;
  const injected = granted.sort((a, b) => (rank(a) < rank(b) ? -1 : 1))[0];
  return injected?.metadata?.authMode === 'oauth'
    ? { CLAUDE_CODE_OAUTH_TOKEN: 'placeholder' }
    : { ANTHROPIC_API_KEY: 'placeholder' };
}

function stopHealthMonitor(): void {
  if (healthTimer) clearInterval(healthTimer);
  healthTimer = null;
}

async function probeHealth(): Promise<void> {
  if (probing || liveLeases.size === 0) return;
  probing = true;
  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`status ${response.status}`);
  } catch (err) {
    const reason = 'OneCLI gateway unavailable';
    log.error(reason, { err });
    stopHealthMonitor();
    for (const lease of liveLeases) {
      lease.unavailable = reason;
      lease.notify?.(reason);
    }
  } finally {
    probing = false;
  }
}

function monitorLease(signal: AbortSignal): Pick<GatewaySessionLease, 'onUnavailable'> {
  const lease: { unavailable?: string; notify?: (reason: string) => void } = {};
  liveLeases.add(lease);
  if (!healthTimer) {
    healthTimer = setInterval(() => void probeHealth(), 5_000);
    healthTimer.unref();
  }
  const close = () => {
    liveLeases.delete(lease);
    if (liveLeases.size === 0) stopHealthMonitor();
  };
  if (signal.aborted) close();
  else signal.addEventListener('abort', close, { once: true });
  return {
    onUnavailable(report) {
      lease.notify = report;
      if (lease.unavailable) report(lease.unavailable);
    },
  };
}

export interface ProviderGrantOptions {
  client?: OneCLI;
  dataDir?: string;
}

/** A vault's services in the shape the provider record matches (1.x's secret rows): never a value. */
async function vaultServices(client: OneCLI, vault: string) {
  const services: Array<{ id: string; name: string; type: string; hostPattern?: string }> = [];
  for await (const service of client.services.iterate(vault)) {
    services.push({
      id: service.id,
      name: service.name,
      type: service.app ?? 'generic',
      hostPattern: service.hosts[0],
    });
  }
  return services;
}

/**
 * An agent session receives only the services added to it, so add the
 * model credentials this install recorded for the group's provider; tool
 * secrets and app connections stay opt-in. Runs on every spawn and only adds,
 * so later spawns repair an interrupted setup or a provider switch. Returns the
 * ids added.
 */
export async function grantProviderCredentials(
  session: GroupSession,
  identifier: string,
  provider: string,
  opts: ProviderGrantOptions = {},
): Promise<string[]> {
  const client = opts.client ?? onecli();
  const dataDir = opts.dataDir ?? DATA_DIR;
  const held = new Set((await client.agentSessions.get(session.id)).services.map((s) => s.id));

  let record = readProviderCredentials(dataDir);
  const vault = await vaultServices(client, session.vaultId);
  const live = new Set(vault.map((secret) => secret.id));
  if (!record.matched.includes(provider) && hasSavedProviderNames(provider)) {
    // Duplicate saved names throw here, after the record is read again.
    const adopt = (r: ProviderCredentialRecord) => adoptSavedProviderCredentials(r, provider, vault);
    try {
      record = await updateProviderCredentials(dataDir, adopt, { lockTimeoutMs: 1_000 });
    } catch (err) {
      if (!(err instanceof RecordLockedError)) throw err;
      // Never stall or fail a spawn on the record: use the match now, record it on a later spawn.
      log.warn('OneCLI could not record the matched model credential; using it for this spawn only', {
        agentGroupId: identifier,
        provider,
        lock: `${providerCredentialFile(dataDir)}.lock`,
      });
      // Re-read: the holder may have committed its match before stalling.
      record = readProviderCredentials(dataDir);
      adopt(record);
    }
  }
  const ids = (record.providers[provider] ?? []).filter((id) => live.has(id));
  const missing = ids.filter((id) => !held.has(id));
  for (const id of missing) await client.agentSessions.addService(session.id, id);
  if (ids.length === 0) {
    const unrecorded = unrecordedModelKeys(record, provider, vault);
    if (unrecorded.length) {
      // A group that still holds one (converted on upgrade) works; a new one gets no key.
      const level = unrecorded.some((s) => held.has(s.id)) ? 'warn' : 'error';
      log[level](
        `OneCLI holds a ${provider} model key NanoClaw never recorded, so new groups get no key: ` +
          `run \`pnpm exec tsx setup/index.ts --step gateway-auth ${provider}\` to sign in and record one`,
        { agentGroupId: identifier, provider, unrecorded: unrecorded.map((s) => s.name) },
      );
    } else {
      log.warn(
        'No model credential recorded for this provider is in the OneCLI vault; the group gets none until its login is run again',
        {
          agentGroupId: identifier,
          provider,
        },
      );
    }
  }
  return missing;
}

/** The token's own call says the session is gone (start a new one): over, or unknown. Paused is not. */
function sessionOver(err: unknown): boolean {
  return (
    err instanceof OneCLIApiError &&
    (err.code === 'session_over' || err.code === 'unauthenticated' || err.statusCode === 404)
  );
}

/** Two live sessions on one vault cannot share a name: on a clash the group id goes beside it. */
async function startSession(input: GatewaySessionInput, vault: string, services: string[]) {
  const base = { vaultId: vault, services, noExpiry: true as const };
  const name = (input.groupName || input.key.agentGroupId).slice(0, 64);
  try {
    return await onecli().agentSessions.create({ ...base, name });
  } catch (err) {
    if (!(err instanceof OneCLIApiError && err.statusCode === 409 && err.details[0]?.issue === 'name_taken')) throw err;
    const suffix = ` (${input.key.agentGroupId})`;
    return onecli().agentSessions.create({ ...base, name: `${name.slice(0, 64 - suffix.length)}${suffix}` });
  }
}

type ReadySession = { session: GroupSession; env: Record<string, string> };

/**
 * Each agent group holds one long-lived OneCLI agent session, its token kept
 * in data/onecli/sessions.json. A session that is over is replaced by a new
 * one with the group's grants; a surviving container never gets a new one.
 */
async function groupSession(input: GatewaySessionInput): Promise<ReadySession> {
  const groupId = input.key.agentGroupId;
  const sandboxEnv = async (session: GroupSession) =>
    (await OneCLI.agentSession({ token: session.token, url: apiBase }).sandbox()).env;
  const recorded = readSessionRecord(DATA_DIR).groups[groupId]?.session;
  if (recorded) {
    try {
      return { session: recorded, env: await sandboxEnv(recorded) };
    } catch (err) {
      if (!sessionOver(err)) throw err;
      log.warn('OneCLI agent session is over', { agentGroupId: groupId, sessionId: recorded.id });
    }
  }
  if (input.disposition === 'adopt') {
    throw new Error(`Agent group ${groupId} has no live OneCLI session to adopt; the container restarts`);
  }
  return updateSessionRecord(DATA_DIR, async (record): Promise<ReadySession> => {
    const entry = groupEntry(record, groupId);
    // Another spawn may have started it while this one waited for the lock.
    if (entry.session && entry.session.id !== recorded?.id) {
      return { session: entry.session, env: await sandboxEnv(entry.session) };
    }
    const vault = entry.vaultId ?? vaultId;
    if (!vault) throw new Error('OneCLI is not configured: ONECLI_VAULT_ID must be set (run /add-onecli setup)');
    const live = new Set((await vaultServices(onecli(), vault)).map((service) => service.id));
    const created = await startSession(
      input,
      vault,
      entry.grants.filter((id) => live.has(id)),
    );
    entry.session = { id: created.id, token: created.token, vaultId: vault };
    log.info('OneCLI agent session started', { agentGroupId: groupId, sessionId: created.id });
    return { session: entry.session, env: created.env };
  });
}

// One in-flight agent setup per agent group and provider in this host process:
// concurrent spawns share one session lookup and one grants check.
const agentSetup = new Map<string, Promise<ReadySession>>();

function ensureAgentReady(input: GatewaySessionInput): Promise<ReadySession> {
  const identifier = input.key.agentGroupId;
  const provider = input.provider;
  const key = `${identifier}\0${provider ?? ''}`;
  const inFlight = agentSetup.get(key);
  if (inFlight) return inFlight;
  const setup = (async () => {
    const ready = await groupSession(input);
    if (!provider) return ready;
    let attached: string[];
    try {
      attached = await grantProviderCredentials(ready.session, identifier, provider);
    } catch (err) {
      throw new Error(
        `OneCLI: could not grant the ${provider} model credential to agent group ${identifier} ` +
          `(${(err as Error).message}); the next spawn retries`,
        { cause: err },
      );
    }
    if (attached.length) {
      log.info('OneCLI model credential granted', { agentGroupId: identifier, provider, secrets: attached.length });
    }
    return ready;
  })();
  agentSetup.set(key, setup);
  const clear = () => {
    if (agentSetup.get(key) === setup) agentSetup.delete(key);
  };
  setup.then(clear, clear);
  return setup;
}

async function ensureSession(input: GatewaySessionInput, signal: AbortSignal): Promise<GatewaySessionLease> {
  // The OneCLI agent identifier is always the agent group id — stable across
  // sessions and reversible via getAgentGroup() for approval routing.
  const { session, env: sessionEnv } = await ensureAgentReady(input);
  const warning = remoteProxyWarning(apiBase, sessionEnv);
  if (warning && !remoteProxyWarned) {
    remoteProxyWarned = true;
    log.warn(warning);
  }
  const config: ContainerConfig = {
    env: containerEnv(sessionEnv),
    caCertificate: await gatewayCa(),
    caCertificateContainerPath: sessionEnv.NODE_EXTRA_CA_CERTS,
    credentialStubs: await credentialStubs(input.provider, session.vaultId),
  };
  const accountId = await stubAccountId(config, session.vaultId);
  const claudeEnv = await claudeAuthEnv(input.provider, session.vaultId);
  log.info('OneCLI gateway applied', { agentGroupId: input.key.agentGroupId, sessionId: input.key.sessionId });
  const contribution = withProviderEnv(contributionFromConfig(config, input.key.agentGroupId, DATA_DIR, accountId));
  return {
    ...monitorLease(signal),
    contribution: {
      ...contribution,
      env: { ...contribution.env, ...claudeEnv },
      networkAccess: {
        endpoint: 'host.docker.internal',
        target: { kind: 'runtime', identity: gatewayContainer },
      },
    },
  };
}

async function subscribeApprovals(
  decide: (request: GatewayApprovalRequest) => Promise<GatewayApprovalDecision>,
  signal: AbortSignal,
  _resolved?: (requestId: string) => Promise<void>,
  scope?: GatewayApprovalScope,
): Promise<void> {
  if (!scope) throw new Error('OneCLI approval subscription requires installation ownership scope');
  const subscribedAt = Date.now();
  const client = onecli();
  const seen = new Set<string>();
  const answer = async (request: Approval, agentGroupId: string) => {
    // A held call another install's session made is never answered here, and
    // an ownership read that fails is asked again on the next poll: this copy
    // has no authority over another copy's requests.
    let owned: boolean;
    try {
      owned = await scope.ownsAgentGroup(agentGroupId);
    } catch (err) {
      log.warn('OneCLI approval ownership read failed; retrying', { requestId: request.id, err });
      seen.delete(request.id);
      return;
    }
    if (!owned) return;
    let decision: GatewayApprovalDecision;
    if (signal.aborted || Date.parse(request.createdAt ?? '') < subscribedAt) decision = 'deny';
    else {
      try {
        decision = await decide(toGatewayApprovalRequest(request, agentGroupId));
      } catch (err) {
        log.error('OneCLI approval translation failed closed', { requestId: request.id, err });
        decision = 'deny';
      }
    }
    if (decision === 'unavailable') return;
    try {
      await client.approvals.decide(request.id, { vault: request.vaultId, decision });
    } catch (err) {
      // Answered in the dashboard, or it ran out while the card waited.
      if (!(err instanceof OneCLIApiError && [404, 409].includes(err.statusCode))) {
        log.error('OneCLI approval decision failed', { requestId: request.id, err });
      }
    }
  };
  // Held calls wait in the vaults this install's sessions use. The first read
  // runs before the loop, so a wrong key or a key without approve rejects and
  // core reconnects.
  for (let first = true; !signal.aborted; first = false) {
    try {
      const record = readSessionRecord(DATA_DIR);
      const vaults = new Set(vaultId ? [vaultId] : []);
      for (const entry of Object.values(record.groups)) if (entry.session) vaults.add(entry.session.vaultId);
      const pending = new Set<string>();
      for (const vault of vaults) {
        for (const request of (await client.approvals.list({ vault })).data) {
          pending.add(request.id);
          const agentGroupId = groupForSession(record, request.sessionId);
          if (!agentGroupId || seen.has(request.id)) continue;
          seen.add(request.id);
          void answer(request, agentGroupId);
        }
      }
      for (const id of seen) if (!pending.has(id)) seen.delete(id);
    } catch (err) {
      if (first) throw err;
      log.warn('OneCLI approval poll failed; retrying', { err });
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, 2_000);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

/** A held call as the card reads it; an HTTPS host comes with its port. */
type ApprovalRequest = Pick<Approval['request'], 'method' | 'host' | 'path'> & { summary?: ApprovalSummary };

function toGatewayApprovalRequest(approval: Approval, agentGroupId: string): GatewayApprovalRequest {
  const { action, details, method, host, path } = approval.request;
  const request: ApprovalRequest = {
    method,
    host: host.replace(/:443$/, ''),
    path,
    summary: { action: action ?? undefined, details: details.map(({ label, text }) => ({ label, value: text })) },
  };
  const agentName = approval.sessionName ?? agentGroupId;
  return {
    id: approval.id,
    trigger: 'policy',
    destination: { host: request.host, method: request.method },
    agentGroupId,
    createdAt: approval.createdAt ?? new Date().toISOString(),
    ...(approval.expiresAt ? { expiresAt: approval.expiresAt } : {}),
    summary: normalizeGatewayApprovalSummary(
      { agent: agentName, method: request.method, host: request.host, path: request.path },
      request.summary,
    ),
    title: 'Credentials Request',
    question: buildQuestion(request, agentName),
    audit: { method: request.method, host: request.host, path: request.path },
  };
}

interface ApprovalSummary {
  action?: string;
  details?: { label: string; value: string }[];
}

function safeApprovalText(value: string): string {
  return value.replace(/[<>&`*_~[\]()]/g, '_').replace(/[\0\r]/g, '');
}

function buildQuestion(request: ApprovalRequest, agentName: string): string {
  const lines = [`*Agent:* \`${safeApprovalText(agentName)}\``];
  const summary = (request as ApprovalRequest & { summary?: ApprovalSummary }).summary;
  if (summary?.details?.length) {
    if (summary.action) lines.push(`*Action:* \`${safeApprovalText(summary.action)}\``);
    let budget = 2_200;
    for (const { label, value } of summary.details) {
      if (budget <= 0) break;
      const raw = safeApprovalText(typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value)));
      const shown = raw.slice(0, Math.min(900, budget));
      const safeLabel = safeApprovalText(String(label));
      lines.push(shown.includes('\n') ? `*${safeLabel}:*\n\`\`\`\n${shown}\n\`\`\`` : `*${safeLabel}:* \`${shown}\``);
      budget -= shown.length + String(label).length + 8;
    }
  } else {
    lines.push(`\`${safeApprovalText(`${request.method} ${request.host}${request.path.split(/[?#]/, 1)[0]}`)}\``);
  }
  return lines.join('\n').slice(0, 2_600);
}

registerGatewayProvider({
  kind: 'onecli',
  connections: {
    async connect() {
      const consoleUrl = process.env.ONECLI_CONSOLE_URL || env.ONECLI_CONSOLE_URL;
      return consoleUrl
        ? {
            status: 'action_required' as const,
            action: 'operator_console' as const,
            connect_url: consoleUrl,
            message:
              'Connect the account in OneCLI and grant access to the agent, then retry the original request. A native connect_url returned by the gateway can be used directly.',
          }
        : {
            status: 'unsupported' as const,
            message:
              'Use the native connect_url returned by OneCLI, or ask the operator to set ONECLI_CONSOLE_URL for a console handoff. Do not guess a dashboard URL from an API URL.',
          };
    },
  },
  agentSkills: ['onecli-gateway'],
  sessions: { ensure: ensureSession },
  approvals: { legacyActions: ['onecli_credential'], subscribe: subscribeApprovals },
});
