/**
 * The managing connection setup scripts share: this install's OneCLI API, its
 * key and its vault, from NanoClaw's `.env` (or the environment, which wins).
 * The key manages the vault and answers held calls; it stays on the host.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import type * as Sdk from '@onecli-sh/sdk';
import type { OneCLI } from '@onecli-sh/sdk';

import { readEnvFile } from '../../../../src/env.js';

/**
 * The SDK, loaded when a script first talks to OneCLI: the skill installs it
 * (`nc:dep`) before any script runs, and the scripts' own tests run without it.
 */
export function sdk(): typeof Sdk {
  return createRequire(import.meta.url)('@onecli-sh/sdk') as typeof Sdk;
}

/** An answer from the OneCLI API, read without the SDK's classes. */
export function apiError(err: unknown): { status: number; code: string; issue?: string } | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const { statusCode, code, details } = err as { statusCode?: unknown; code?: unknown; details?: unknown };
  if (typeof statusCode !== 'number' || typeof code !== 'string') return undefined;
  const issue = Array.isArray(details) ? (details[0] as { issue?: unknown } | undefined)?.issue : undefined;
  return { status: statusCode, code, ...(typeof issue === 'string' ? { issue } : {}) };
}

export interface OneCLIConnection {
  client: OneCLI;
  url: string;
  vaultId: string;
}

export function onecliSettings(root = process.cwd()): { url?: string; apiKey?: string; vaultId?: string } {
  const saved = readEnvFile(['ONECLI_URL', 'ONECLI_API_KEY', 'ONECLI_VAULT_ID'], root);
  return {
    url: (process.env.ONECLI_URL || saved.ONECLI_URL)?.replace(/\/+$/, ''),
    apiKey: process.env.ONECLI_API_KEY || saved.ONECLI_API_KEY,
    vaultId: process.env.ONECLI_VAULT_ID || saved.ONECLI_VAULT_ID,
  };
}

/** Throws a message that names the missing setting; never one that holds the key. */
export function onecliConnection(root = process.cwd()): OneCLIConnection {
  const { url, apiKey, vaultId } = onecliSettings(root);
  if (!url || !apiKey || !vaultId) {
    throw new Error(
      'OneCLI is not set up for this install (ONECLI_URL, ONECLI_API_KEY and ONECLI_VAULT_ID in .env): run /add-onecli first.',
    );
  }
  const base = new URL(url);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('ONECLI_URL must be an HTTP(S) API URL without embedded credentials, query, or fragment.');
  }
  return { client: new (sdk().OneCLI)({ key: apiKey, url }), url, vaultId };
}

export interface ServiceRow {
  id: string;
  name: string;
  /** The LLM provider or app (`anthropic`, `openai`, `github`), else `generic`, as 1.x typed a plain key. */
  type: string;
  kind: 'app' | 'api_key' | 'llm_key';
  hostPattern?: string;
}

/** The vault's services, as the provider record matches them. Never a value. */
export async function serviceRows(connection: OneCLIConnection): Promise<ServiceRow[]> {
  const rows: ServiceRow[] = [];
  for await (const service of connection.client.services.iterate(connection.vaultId)) {
    rows.push({
      id: service.id,
      name: service.name,
      type: service.app ?? 'generic',
      kind: service.kind,
      hostPattern: service.hosts[0],
    });
  }
  return rows;
}

export interface AgentGroupRow {
  id: string;
  name: string;
  provider: string | null;
}

/** NanoClaw's agent groups, read-only from the central database. */
export async function agentGroups(root = process.cwd()): Promise<AgentGroupRow[]> {
  const dbPath = path.join(root, 'data', 'v2.db');
  if (!fs.existsSync(dbPath)) return [];
  const { closeDb, initDb } = await import('../../../../src/db/connection.js');
  const db = await initDb(dbPath, { role: 'tool', readonly: true });
  try {
    if (!(await db.hasTable('agent_groups'))) return [];
    return await db.all<AgentGroupRow>('SELECT id, name, agent_provider AS provider FROM agent_groups ORDER BY name');
  } finally {
    await closeDb();
  }
}
