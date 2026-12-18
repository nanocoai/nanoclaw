import path from 'node:path';

import { readEnvFile } from '../../../../src/env.js';
import { recordProviderCredentials } from '../payload/src/gateway-providers/onecli-provider-credentials.js';
import type {
  GatewayCredentialConnection,
  GatewayCredentialTarget,
  GatewayOAuthCredential,
} from '../../../../setup/gateways/credential-store.js';

export interface KeyInjection {
  headerName: string;
  valueFormat: string;
}

export interface OneCliCredential {
  name: string;
  type: 'openai' | 'generic';
  hostPattern: string;
  /** Exact path the entry is limited to; absent means the whole host. */
  pathPattern?: string;
  injectionConfig?: KeyInjection;
  authMode?: 'oauth';
}

export interface OneCliCredentialConnection {
  find(options?: { confirmHostChange: (previous: string, next: string) => Promise<boolean> }): Promise<string | null>;
  save(value: string, existingId: string | null): Promise<string>;
  keep(existingId: string): Promise<void>;
}

const BEARER: KeyInjection = { headerName: 'Authorization', valueFormat: 'Bearer {value}' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameInjection(value: unknown, expected: KeyInjection): boolean {
  return (
    isRecord(value) &&
    value.headerName === expected.headerName &&
    value.valueFormat === expected.valueFormat &&
    Object.keys(value).every((key) => key === 'headerName' || key === 'valueFormat')
  );
}

function namedSecret(payload: unknown, name: string): Record<string, unknown> | undefined {
  if (!Array.isArray(payload) || !payload.every(isRecord)) {
    throw new Error('OneCLI returned invalid secret metadata.');
  }
  const matches = payload.filter((row) => row.name === name);
  if (matches.length > 1) {
    throw new Error(`Multiple ${name} credentials exist. Resolve duplicates in OneCLI before continuing.`);
  }
  return matches[0];
}

function exactHost(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.includes('*')) return false;
  try {
    const url = new URL(`https://${value}`);
    return url.hostname === value && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/** Read metadata only. Never edit an inherited, ambiguous, or differently scoped credential. */
export function findOneCliCredential(payload: unknown, descriptor: OneCliCredential): string | null {
  const secret = namedSecret(payload, descriptor.name);
  if (!secret) return null;
  const injection = descriptor.injectionConfig;
  // An older provider setup used bearer injection for every generic key. Only
  // that known mistake may be repaired; arbitrary rules belong to the operator.
  const knownKeyMapping =
    !injection || sameInjection(secret.injectionConfig, injection) || sameInjection(secret.injectionConfig, BEARER);
  const mismatches = [
    typeof secret.id !== 'string' || !secret.id.trim() ? 'id' : undefined,
    secret.type !== descriptor.type ? 'type' : undefined,
    secret.hostPattern !== descriptor.hostPattern ? 'hostPattern' : undefined,
    // Legacy OneCLI responses omitted both source fields and only supported
    // inline values. Explicit external or unknown sources remain ineligible.
    secret.valueSource !== undefined && secret.valueSource !== 'inline' ? 'valueSource' : undefined,
    secret.opRef !== undefined && secret.opRef !== null ? 'opRef' : undefined,
    secret.scope !== 'workspace' ? 'scope' : undefined,
    (secret.pathPattern || undefined) !== descriptor.pathPattern ? 'pathPattern' : undefined,
    !knownKeyMapping ? 'injectionConfig' : undefined,
    descriptor.authMode && (!isRecord(secret.metadata) || secret.metadata.authMode !== descriptor.authMode)
      ? 'metadata.authMode'
      : undefined,
  ].filter((field) => field !== undefined);
  if (mismatches.length) {
    throw new Error(
      `The ${descriptor.name} vault entry has unexpected metadata in: ${mismatches.join(', ')}. Check those fields in OneCLI.`,
    );
  }
  return secret.id as string;
}

/** Use this installation's management connection, independently of the global OneCLI CLI configuration. */
export function createOneCliCredentialConnection(
  descriptor: OneCliCredential,
  url?: string,
  apiKey?: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  root = process.cwd(),
): OneCliCredentialConnection {
  // The setup wizard may have written these after src/config was imported.
  const saved = readEnvFile(['ONECLI_URL', 'ONECLI_API_KEY', 'ONECLI_VAULT_ID'], root);
  url ??= process.env.ONECLI_URL || saved.ONECLI_URL;
  apiKey ??= process.env.ONECLI_API_KEY || saved.ONECLI_API_KEY;
  if (!url) throw new Error(`Configure ONECLI_URL before connecting the ${descriptor.name} credential.`);
  const base = new URL(url);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('ONECLI_URL must be an HTTP(S) gateway URL without embedded credentials, query, or fragment.');
  }
  const vaultId = process.env.ONECLI_VAULT_ID || saved.ONECLI_VAULT_ID;
  if (!vaultId) throw new Error(`Configure ONECLI_VAULT_ID before connecting the ${descriptor.name} credential.`);
  const request = async (
    suffix: string,
    method: string,
    body?: unknown,
    collection = '/v1/secrets',
  ): Promise<unknown> => {
    try {
      const response = await fetchImpl(`${base.href.replace(/\/+$/, '')}${collection}${suffix}`, {
        method,
        headers: {
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          'X-Workspace-Id': vaultId,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error();
      return await response.json();
    } catch {
      // API responses can include previews of secrets. Never echo them or a
      // transport error, including when a successful write's response is lost.
      throw new Error(
        `Could not confirm the ${descriptor.name} credential in OneCLI. Check gateway connectivity and management permissions, then retry.`,
      );
    }
  };
  // A host move is explicit and keeps the granted ID. Revalidate the old
  // descriptor on the final read so an edit during prompts cannot be adopted.
  let expected = descriptor;
  const find: OneCliCredentialConnection['find'] = async (options) => {
    const metadata = await request('', 'GET');
    const secret = namedSecret(metadata, descriptor.name);
    if (
      options &&
      expected === descriptor &&
      descriptor.type === 'generic' &&
      descriptor.injectionConfig &&
      !descriptor.authMode &&
      secret &&
      secret.hostPattern !== descriptor.hostPattern &&
      exactHost(secret.hostPattern) &&
      exactHost(descriptor.hostPattern)
    ) {
      const previous = { ...descriptor, hostPattern: secret.hostPattern };
      findOneCliCredential(metadata, previous);
      if (!(await options.confirmHostChange(previous.hostPattern, descriptor.hostPattern))) {
        throw new Error(
          `The ${descriptor.name} credential host change cancelled. Existing credential and defaults are unchanged.`,
        );
      }
      expected = previous;
    }
    return findOneCliCredential(metadata, expected);
  };
  const hostUpdate = () =>
    expected.hostPattern === descriptor.hostPattern ? {} : { hostPattern: descriptor.hostPattern };
  return {
    find,
    async keep(existingId) {
      const metadata = await request('', 'GET');
      if (findOneCliCredential(metadata, expected) !== existingId) {
        throw new Error(`The ${descriptor.name} vault entry changed during setup. Check OneCLI and retry.`);
      }
      const secret = (metadata as Array<Record<string, unknown>>).find((row) => row.id === existingId)!;
      const changes = {
        ...hostUpdate(),
        ...(descriptor.injectionConfig && !sameInjection(secret.injectionConfig, descriptor.injectionConfig)
          ? { injectionConfig: descriptor.injectionConfig }
          : {}),
      };
      if (Object.keys(changes).length) {
        await request(`/${encodeURIComponent(existingId)}`, 'PATCH', changes);
        expected = descriptor;
      }
    },
    async save(value, existingId) {
      if (!value.trim()) throw new Error(`Cannot save an empty ${descriptor.name} credential.`);
      if ((await find()) !== existingId) {
        throw new Error(`The ${descriptor.name} vault entry changed during setup. Check OneCLI and retry.`);
      }
      if (existingId) {
        await request(`/${encodeURIComponent(existingId)}`, 'PATCH', {
          value,
          ...hostUpdate(),
          ...(descriptor.injectionConfig ? { injectionConfig: descriptor.injectionConfig } : {}),
        });
        expected = descriptor;
        return existingId;
      }
      // Added as a vault service, which agent sessions may use at once. A
      // custom key added through /v1/secrets has no permission, so no session gets it.
      const result = await request(
        '',
        'POST',
        descriptor.type === 'openai'
          ? { kind: 'llm_key', provider: 'openai', name: descriptor.name, value }
          : {
              kind: 'api_key',
              name: descriptor.name,
              hostPattern: descriptor.hostPattern,
              ...(descriptor.pathPattern ? { pathPattern: descriptor.pathPattern } : {}),
              value,
              ...(descriptor.injectionConfig ? { injectionConfig: descriptor.injectionConfig } : {}),
            },
        `/v2/vaults/${encodeURIComponent(vaultId)}/services`,
      );
      // Return the ID alone: the create response may also contain a key preview.
      if (!isRecord(result) || typeof result.id !== 'string' || !result.id) {
        throw new Error('OneCLI did not confirm the saved credential ID. Check its entries before retrying.');
      }
      return result.id;
    },
  };
}

/**
 * Native OneCLI translation is confined to this adapter. The seam hands over a
 * destination, a header scheme, and parsed values; the vault id, the PATCH-vs-
 * POST choice, and the stored JSON shape never leave this file.
 */
export function createProviderCredentialConnection(
  target: GatewayCredentialTarget,
  root = process.cwd(),
): GatewayCredentialConnection {
  if (target.kind === 'oauth' && target.oauth.profile !== 'chatgpt') {
    throw new Error(
      `OneCLI stores only the ChatGPT subscription OAuth profile; ${String(target.oauth.profile)} is not supported.`,
    );
  }
  const vault = createOneCliCredentialConnection(
    {
      name: target.name,
      // OneCLI's `openai` type is its native ChatGPT-subscription record: it
      // refreshes the token and injects the account header itself.
      type: target.kind === 'oauth' ? 'openai' : 'generic',
      hostPattern: target.host,
      ...(target.path ? { pathPattern: target.path } : {}),
      ...(target.kind === 'api-key' ? { injectionConfig: target.injection } : { authMode: 'oauth' as const }),
    },
    undefined,
    undefined,
    globalThis.fetch,
    root,
  );
  // OneCLI injects by host pattern; the runtime's placeholder is never matched.
  void target.proxyValue;
  let observed: string | null | undefined;
  const require = (): string | null => {
    if (observed === undefined) throw new Error(`Look up the ${target.name} credential before keeping or saving it.`);
    return observed;
  };
  // Groups running this provider are granted the recorded ids; keeping records too, so a retried login repairs it.
  const record = async (id: string) => {
    if (target.provider) await recordProviderCredentials(path.join(root, 'data'), target.provider, [id]);
  };
  return {
    async find(options) {
      observed = await vault.find(options);
      // An inline OneCLI entry can always be kept: a host move is a metadata PATCH.
      return observed === null ? null : { reusable: true };
    },
    async keep() {
      const id = require();
      if (id === null) throw new Error(`No stored ${target.name} credential to keep; enter a value.`);
      await vault.keep(id);
      await record(id);
    },
    async save(value) {
      const id = require();
      observed = await vault.save(encodeOneCliValue(target, value), id);
      await record(observed);
    },
  };
}

/** OneCLI's `openai` record has its own login-file shape; a parsed chatgpt OAuth login is re-encoded into it. */
export function encodeOneCliValue(target: GatewayCredentialTarget, value: string | GatewayOAuthCredential): string {
  if (target.kind === 'api-key') {
    if (typeof value !== 'string') throw new Error('An API-key connection stores a string value.');
    return value;
  }
  if (typeof value === 'string' || value.profile !== target.oauth.profile) {
    throw new Error(`This connection stores the ${target.oauth.profile} OAuth profile.`);
  }
  // Unattended refresh through the pinned OneCLI is not yet verified; see
  // .claude/skills/add-onecli/references/chatgpt-oauth-refresh.md for the manual procedure.
  return JSON.stringify({
    tokens: {
      access_token: value.accessToken,
      refresh_token: value.refreshToken,
      account_id: value.accountId,
    },
    OPENAI_API_KEY: null,
    last_refresh: new Date().toISOString(),
  });
}
