/**
 * Which agent groups get which OneCLI services, beyond their model key, and
 * what agents may do with a service.
 *
 *   grant.ts list
 *   grant.ts add <service> (--group <agent-group-id>... | --all-groups)
 *   grant.ts remove <service> (--group <agent-group-id>... | --all-groups)
 *   grant.ts set <service> (--group <agent-group-id>... | --all-groups | --none)
 *   grant.ts level <service> [allow|ask|never] [--tool <tool>=<allow|ask|never>]...
 *
 * <service> is its id or its exact name in the group's vault. A grant is kept
 * in data/onecli/sessions.json, so a new session for the group starts with
 * it, and is added to (or taken from) the group's live session at once. The
 * gateway applies it from the session's next call. `set` gives the service to
 * exactly the groups named and takes it from every other group, without a gap
 * for a group that keeps it. A level is the service's,
 * in the install's vault, for every session given it: `ask` holds each call
 * for a person (NanoClaw sends the approval card). With no level, `level`
 * prints the service's levels and its app's tools. Output is JSON.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  groupEntry,
  readSessionRecord,
  updateSessionRecord,
} from '../payload/src/gateway-providers/onecli-sessions.js';
import { agentGroups, apiError, onecliConnection, type AgentGroupRow, type OneCLIConnection } from './onecli-api.js';

const dataDir = (root: string) => path.join(root, 'data');

type Level = 'allow' | 'ask' | 'never';
const LEVELS: readonly string[] = ['allow', 'ask', 'never'];
const isLevel = (value: string | undefined): value is Level => !!value && LEVELS.includes(value);

export interface GrantArgs {
  action: 'list' | 'add' | 'remove' | 'set' | 'level';
  service?: string;
  groups: string[];
  allGroups: boolean;
  none: boolean;
  level?: Level;
  tools: Array<{ tool: string; level: Level }>;
}

const USAGE =
  'usage: grant.ts list | (add|remove) <service> (--group <id>... | --all-groups) | set <service> (--group <id>... | --all-groups | --none) | level <service> [allow|ask|never] [--tool <tool>=<level>]...';

const ACTIONS: readonly string[] = ['list', 'add', 'remove', 'set', 'level'];
const isAction = (value: string | undefined): value is GrantArgs['action'] => !!value && ACTIONS.includes(value);

export function parseGrantArgs(argv: string[]): GrantArgs {
  const [action, ...rest] = argv;
  if (!isAction(action)) throw new Error(USAGE);
  const groups: string[] = [];
  const tools: GrantArgs['tools'] = [];
  let allGroups = false;
  let none = false;
  let service: string | undefined;
  let level: Level | undefined;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--group') {
      const id = rest[++i];
      if (!id) throw new Error('--group needs an agent group id');
      groups.push(id);
    } else if (rest[i] === '--tool' && action === 'level') {
      const [tool, toolLevel] = (rest[++i] ?? '').split('=');
      if (!tool || !isLevel(toolLevel)) throw new Error('--tool needs <tool>=<allow|ask|never>');
      tools.push({ tool, level: toolLevel });
    } else if (rest[i] === '--all-groups') allGroups = true;
    else if (rest[i] === '--none' && action === 'set') none = true;
    else if (!service) service = rest[i];
    else if (action === 'level' && !level && isLevel(rest[i])) level = rest[i] as Level;
    else throw new Error(`unexpected argument: ${rest[i]}`);
  }
  if (action === 'level' && !service) throw new Error(USAGE);
  if (action === 'level' && tools.length && !level) throw new Error('level needs the service level with --tool');
  if ((action === 'add' || action === 'remove') && (!service || (!allGroups && groups.length === 0))) {
    throw new Error(`${action} needs a service and --group <id> or --all-groups`);
  }
  if (action === 'set') {
    const choices = (groups.length ? 1 : 0) + (allGroups ? 1 : 0) + (none ? 1 : 0);
    if (!service || choices !== 1)
      throw new Error('set needs a service and one of --group <id>..., --all-groups or --none');
  }
  return { action, service, groups, allGroups, none, level, tools };
}

/** Read, or set, what agent sessions may do with a service of the install's vault. */
export async function serviceLevel(connection: OneCLIConnection, args: GrantArgs) {
  const service = await resolveService(connection, connection.vaultId, args.service!);
  const { client } = connection;
  let permissions = await client.services.getPermissions(service.id);
  if (args.level) {
    // The write replaces every tool's level: keep the ones not named here.
    const tools = new Map<string, Level>();
    for (const { tool, level } of permissions.tools) if (level) tools.set(tool, level);
    for (const { tool, level } of args.tools) tools.set(tool, level);
    permissions = await client.services.setPermissions(service.id, {
      service: args.level,
      tools: [...tools].map(([tool, level]) => ({ tool, level })),
    });
  }
  return {
    service: service.id,
    name: service.name,
    level: permissions.service,
    tools: permissions.tools.map(({ tool, name, level }) => ({ tool, name, level })),
  };
}

async function resolveService(connection: OneCLIConnection, vaultId: string, ref: string) {
  const matches = [];
  for await (const service of connection.client.services.iterate(vaultId)) {
    if (service.id === ref || service.name === ref) matches.push(service);
  }
  if (matches.length > 1) throw new Error(`More than one service in the vault is named ${ref}: use its id`);
  if (!matches[0]) throw new Error(`No service ${ref} in vault ${vaultId}`);
  return matches[0];
}

export async function listGrants(connection: OneCLIConnection, groups: AgentGroupRow[], root: string) {
  const record = readSessionRecord(dataDir(root));
  const services = [];
  for await (const service of connection.client.services.iterate(connection.vaultId)) {
    services.push({ id: service.id, name: service.name, kind: service.kind, host: service.hosts[0] ?? null });
  }
  return {
    vault: connection.vaultId,
    services,
    groups: groups.map((group) => {
      const entry = record.groups[group.id];
      return {
        id: group.id,
        name: group.name,
        provider: group.provider,
        vault: entry?.vaultId ?? connection.vaultId,
        session: entry?.session?.id ?? null,
        grants: entry?.grants ?? [],
      };
    }),
  };
}

export async function changeGrant(
  connection: OneCLIConnection,
  args: GrantArgs,
  groups: AgentGroupRow[],
  root: string,
): Promise<Array<{ group: string; service: string; session: string | null; changed: boolean }>> {
  const known = new Map(groups.map((group) => [group.id, group]));
  const unknown = args.groups.filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`Unknown agent group: ${unknown.join(', ')} (grant.ts list shows them)`);
  const chosen = new Set(args.allGroups ? groups.map((group) => group.id) : args.groups);
  // `set` visits every group: the chosen ones get the service, the rest lose it.
  const plan: Array<{ groupId: string; give: boolean }> =
    args.action === 'set'
      ? groups.map((group) => ({ groupId: group.id, give: chosen.has(group.id) }))
      : [...chosen].map((groupId) => ({ groupId, give: args.action === 'add' }));
  const results = [];
  for (const { groupId, give } of plan) {
    const result = await updateSessionRecord(dataDir(root), async (record) => {
      const entry = groupEntry(record, groupId);
      const service = await resolveService(connection, entry.vaultId ?? connection.vaultId, args.service!);
      const had = entry.grants.includes(service.id);
      entry.grants = give
        ? [...new Set([...entry.grants, service.id])]
        : entry.grants.filter((id) => id !== service.id);
      const session = entry.session?.id ?? null;
      if (session) {
        try {
          if (give) await connection.client.agentSessions.addService(session, service.id);
          else await connection.client.agentSessions.removeService(session, service.id);
        } catch (err) {
          // An ended session takes nothing: the group's next one starts with its grants.
          const status = apiError(err)?.status;
          if (status !== 404 && status !== 409) throw err;
        }
      }
      return { group: groupId, service: service.id, session, changed: give !== had };
    });
    results.push(result);
  }
  return results;
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
) {
  void (async () => {
    const root = process.cwd();
    const args = parseGrantArgs(process.argv.slice(2));
    const connection = onecliConnection(root);
    const groups = await agentGroups(root);
    const output =
      args.action === 'list'
        ? await listGrants(connection, groups, root)
        : args.action === 'level'
          ? await serviceLevel(connection, args)
          : await changeGrant(connection, args, groups, root);
    console.log(JSON.stringify(output, null, 2));
  })().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
