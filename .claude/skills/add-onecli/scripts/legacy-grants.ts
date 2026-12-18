/**
 * What each agent group could use on OneCLI 1.x, saved before the gateway
 * moves to 3.x. OneCLI's 1.x to 3.x move folds every agent of a workspace
 * into one vault and drops which agent held which key, so NanoClaw keeps its
 * own copy: the secrets and app connections granted to each group's 1.x
 * agent (whose identifier is the group id). Setup gives each group the same
 * services once the upgraded OneCLI runs: a 3.x service keeps its secret's or
 * connection's id.
 *
 *   pnpm exec tsx .claude/skills/add-onecli/scripts/legacy-grants.ts
 *
 * Reads the 1.x API at ONECLI_URL from `.env` (with ONECLI_API_KEY and
 * ONECLI_PROJECT_ID when set). Writes data/onecli/legacy-grants.json (0600):
 * ids and names only, never a value. Run it while OneCLI 1.x still runs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { readEnvFile } from '../../../../src/env.js';

export interface LegacyGrants {
  version: 1;
  takenAt: string;
  /** Group id (the 1.x agent identifier) → the secret and connection ids its agent could use. */
  groups: Record<string, { name: string; serviceIds: string[] }>;
  /** Every secret and app connection of the 1.x project, by id. */
  services: Record<string, { name: string }>;
}

export const legacyGrantsFile = (dataDir: string) => path.join(dataDir, 'onecli', 'legacy-grants.json');

export function readLegacyGrants(dataDir: string): LegacyGrants | undefined {
  try {
    const saved = JSON.parse(fs.readFileSync(legacyGrantsFile(dataDir), 'utf8')) as LegacyGrants;
    return saved?.version === 1 && saved.groups && saved.services ? saved : undefined;
  } catch {
    return undefined;
  }
}

type Row = Record<string, unknown>;

/** 1.42 and older answer an unknown route this way; any other 404 is a failure. */
async function isUnknownRoute(res: Response): Promise<boolean> {
  const body = (await res.json().catch(() => null)) as { error?: { type?: unknown; message?: unknown } } | null;
  const error = body?.error;
  return (
    error?.type === 'invalid_request_error' ||
    (typeof error?.message === 'string' && error.message.startsWith('Unrecognized request URL'))
  );
}

/**
 * Read every agent's grants from a OneCLI 1.x API. An agent in `all` mode, or
 * on a gateway older than grants (1.43 and older), could use everything.
 */
export async function readLegacyGateway(
  baseUrl: string,
  opts: { apiKey?: string; projectId?: string } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<Omit<LegacyGrants, 'version' | 'takenAt'>> {
  const base = baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {};
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
  if (opts.projectId) headers['X-Project-Id'] = opts.projectId;
  const get = (pathname: string) => fetchImpl(`${base}${pathname}`, { headers, signal: AbortSignal.timeout(10_000) });
  const list = async (pathname: string): Promise<Row[]> => {
    const res = await get(pathname);
    if (!res.ok) throw new Error(`GET ${pathname} returned ${res.status}`);
    const body = (await res.json()) as unknown;
    const rows = Array.isArray(body) ? body : (body as { data?: unknown }).data;
    if (!Array.isArray(rows)) throw new Error(`GET ${pathname} did not return a list`);
    return rows as Row[];
  };
  const services: LegacyGrants['services'] = {};
  for (const s of await list('/v1/secrets'))
    if (typeof s.id === 'string') services[s.id] = { name: String(s.name ?? '') };
  const connections = await get('/v1/connections');
  if (connections.ok) {
    const body = (await connections.json()) as unknown;
    const rows = Array.isArray(body) ? body : (body as { data?: unknown }).data;
    for (const c of Array.isArray(rows) ? (rows as Row[]) : []) {
      if (typeof c.id === 'string') services[c.id] = { name: String(c.label ?? c.provider ?? '') };
    }
  }
  const everything = Object.keys(services);
  const groups: LegacyGrants['groups'] = {};
  for (const agent of await list('/v1/agents')) {
    if (typeof agent.id !== 'string' || typeof agent.identifier !== 'string') continue;
    const name = String(agent.name ?? agent.identifier);
    const res = await get(`/v1/agents/${encodeURIComponent(agent.id)}/grants`);
    if (res.status === 404 && (await isUnknownRoute(res.clone()))) {
      // A gateway older than grants: every agent got everything.
      groups[agent.identifier] = { name, serviceIds: everything };
      continue;
    }
    if (!res.ok) throw new Error(`GET /v1/agents/${agent.id}/grants returned ${res.status}`);
    const body = (await res.json()) as { mode?: unknown; secrets?: unknown; connections?: unknown };
    if (!Array.isArray(body.secrets))
      throw new Error(`GET /v1/agents/${agent.id}/grants did not return a secrets list`);
    const ids = (rows: unknown, field: 'secretId' | 'connectionId') =>
      (Array.isArray(rows) ? rows : [])
        .map((g) => (g as Record<string, unknown>)[field])
        .filter((id): id is string => typeof id === 'string' && id in services);
    groups[agent.identifier] = {
      name,
      serviceIds:
        (body.mode ?? agent.secretMode) === 'all'
          ? everything
          : [...ids(body.secrets, 'secretId'), ...ids(body.connections, 'connectionId')],
    };
  }
  return { groups, services };
}

export function saveLegacyGrants(dataDir: string, read: Omit<LegacyGrants, 'version' | 'takenAt'>): string {
  const file = legacyGrantsFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const body: LegacyGrants = { version: 1, takenAt: new Date().toISOString(), ...read };
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** Snapshot the 1.x gateway this install's `.env` names. Keeps an earlier snapshot when the read fails. */
export async function snapshotLegacyGrants(root = process.cwd(), fetchImpl: typeof fetch = fetch): Promise<string> {
  const env = readEnvFile(['ONECLI_URL', 'ONECLI_API_KEY', 'ONECLI_PROJECT_ID'], root);
  const url = process.env.ONECLI_URL || env.ONECLI_URL;
  if (!url) throw new Error('ONECLI_URL is not set in .env: there is no OneCLI 1.x gateway to read');
  const read = await readLegacyGateway(
    url,
    {
      apiKey: process.env.ONECLI_API_KEY || env.ONECLI_API_KEY,
      projectId: process.env.ONECLI_PROJECT_ID || env.ONECLI_PROJECT_ID,
    },
    fetchImpl,
  );
  return saveLegacyGrants(path.join(root, 'data'), read);
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
) {
  snapshotLegacyGrants()
    .then((file) => {
      const saved = readLegacyGrants(path.dirname(path.dirname(file)))!;
      const groups = Object.entries(saved.groups).map(([id, g]) => ({
        id,
        name: g.name,
        services: g.serviceIds.length,
      }));
      console.log(JSON.stringify({ file: path.relative(process.cwd(), file), groups }, null, 2));
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
