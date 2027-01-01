/**
 * Transport-agnostic dispatcher. Both the socket server (host caller) and
 * the per-session DB poller (container caller) call dispatch() with the
 * same frame and a transport-supplied CallerContext.
 *
 * Every command passes the guard before its handler runs — the decision
 * (allow / hold / deny) comes from the command's catalog entry, derived at
 * registration (see cli/guard.ts). Dispatch keeps the mechanics: arg
 * auto-fill, the sessions-get/-history existence-oracle guard, `--help` interception,
 * parseArgs, and post-handler row filtering. An approved replay re-enters
 * here carrying the verified approval row as its grant — the guard re-checks
 * the structural checks live, and the `approved: true` boolean no longer
 * exists.
 */
import { escapeInvisibles, quoteForCard } from '../card-text.js';
import { cardQuestionTooLong } from '../channels/ask-question.js';
import { getContainerConfig } from '../db/container-configs.js';
import { getAgentGroup } from '../db/agent-groups.js';
import { getMessagingGroupAgentByPair } from '../db/messaging-groups.js';
import { getSession } from '../db/sessions.js';
import { guard, type GuardActor } from '../guard/index.js';
import { registerApprovalHandler, requestApproval } from '../modules/approvals/index.js';
import type { PendingApproval } from '../types.js';
import type { CallerContext, ErrorCode, RequestFrame, ResponseFrame } from './frame.js';
import { normalizeArgs } from './args.js';
import { localizeIsoTimestamps } from './format.js';
import { getResource } from './crud.js';
import { listVerbs, renderVerbHelp } from './help-render.js';
import { commandGuard, listCommands, lookup } from './registry.js';

type DispatchOptions = {
  /** Verified approval row when a command is replayed after approval. */
  grant?: PendingApproval;
};

function actorFor(ctx: CallerContext): GuardActor {
  return ctx.caller === 'host'
    ? { kind: 'host' }
    : { kind: 'agent', agentGroupId: ctx.agentGroupId, sessionId: ctx.sessionId };
}

/**
 * Warn on stderr when an explicitly-passed auto-fill arg differs from the
 * value group scope will lock it to. Gated strictly on differing values —
 * matching-value passes are harmless redundancy and would train operators
 * to ignore the warning.
 */
function warnIfOverridden(key: string, provided: unknown, locked: unknown): void {
  if (provided !== undefined && provided !== locked) {
    process.stderr.write(
      `warning: --${key} (${provided}) overridden by group scope (${locked}). ` +
        `Cross-group changes must be submitted from the target group's CLI.\n`,
    );
  }
}

export async function dispatch(
  req: RequestFrame,
  ctx: CallerContext,
  opts: DispatchOptions = {},
): Promise<ResponseFrame> {
  // Canonical keys from here on: auto-fill, the guard and the handler all
  // read the same object, so no spelling of a flag can reach one but not
  // another.
  try {
    req = { ...req, args: normalizeArgs(req.args) };
  } catch (e) {
    return err(req.id, 'invalid-args', errMsg(e));
  }

  let cmd = lookup(req.command);

  // Fallback: if the full command isn't registered, find the LONGEST registered
  // command that is a dash-prefix of req.command; the remainder is the target ID,
  // kept intact (dashes and all). This lets clients join all positional args with
  // dashes — e.g. `ncl groups get abc123` → "groups-get-abc123" → "groups-get" +
  // id "abc123", and crucially `ncl tasks cancel task-374f-...-442` →
  // "tasks-cancel" + id "task-374f-...-442" (a dashed id is no longer shredded).
  // Trimming from the end (longest→shortest) means a multi-segment verb like
  // "groups-config-add-mcp-server" still matches before any shorter prefix.
  if (!cmd) {
    let shortened = req.command;
    let idx: number;
    while ((idx = shortened.lastIndexOf('-')) > 0) {
      shortened = shortened.slice(0, idx);
      const fallback = lookup(shortened);
      if (fallback) {
        const tail = req.command.slice(shortened.length + 1); // full remainder = id, dashes intact
        cmd = fallback;
        req = { ...req, command: shortened, args: { ...req.args, id: req.args.id ?? tail } };
        break;
      }
    }
  }

  if (!cmd) {
    return err(req.id, 'unknown-command', unknownCommandMessage(req.command));
  }

  // Group-scope mechanics for agent callers (visibility, not policy — the
  // allow/hold/deny decisions live in the guard decision, cli/guard.ts).
  // Read once: the auto-fill and the post-handler filter must agree.
  const agentCliScope =
    ctx.caller === 'agent' ? ((await getContainerConfig(ctx.agentGroupId))?.cli_scope ?? 'group') : undefined;
  if (ctx.caller === 'agent') {
    if (agentCliScope === 'group') {
      // Auto-fill agent-group-related args so the agent doesn't need
      // to pass its own group ID explicitly. Warn (stderr) whenever an
      // explicitly-passed value differs from the locked value: the caller
      // believes they're targeting one group/resource but the write (or,
      // for agent_group_id/group, the guard's subsequent deny) lands
      // somewhere else. Gated strictly on differing values so matching
      // redundant flags stay silent.
      warnIfOverridden('agent_group_id', req.args.agent_group_id, ctx.agentGroupId);
      warnIfOverridden('group', req.args.group, ctx.agentGroupId);
      const fill: Record<string, unknown> = {
        agent_group_id: req.args.agent_group_id ?? ctx.agentGroupId,
        group: req.args.group ?? ctx.agentGroupId,
      };
      // Only auto-fill --id for resources where it IS the agent group ID
      // (groups, destinations). For sessions/members --id is a different key.
      if (cmd.resource === 'groups' || cmd.resource === 'destinations') {
        warnIfOverridden('id', req.args.id, ctx.agentGroupId);
        fill.id = req.args.id ?? ctx.agentGroupId;
      }

      // Group-scoped agents may only inspect or update the wiring for the
      // conversation they are currently serving. Never trust a caller ID.
      if (req.args.help !== true && (req.command === 'wirings-get' || req.command === 'wirings-update')) {
        const wiring = await getMessagingGroupAgentByPair(ctx.messagingGroupId, ctx.agentGroupId);
        if (!wiring) return err(req.id, 'forbidden', 'Wiring not found for this conversation.');
        warnIfOverridden('id', req.args.id, wiring.id);
        fill.id = wiring.id;
      }
      req = { ...req, args: { ...req.args, ...fill } };

      // Fail-closed pre-handler check for sessions-get/-history: returns
      // "not found" regardless of whether the UUID exists in another group,
      // preventing an existence oracle across group boundaries. (history
      // also self-scopes in its handler — this is defense-in-depth.)
      if (
        cmd.resource === 'sessions' &&
        (req.command === 'sessions-get' || req.command === 'sessions-history') &&
        req.args.id
      ) {
        const s = await getSession(req.args.id as string);
        if (!s || s.agent_group_id !== ctx.agentGroupId) {
          return err(req.id, 'handler-error', `session not found: ${req.args.id}`);
        }
      }
    }
  }

  const decision = await guard(commandGuard(cmd.name), {
    actor: actorFor(ctx),
    payload: req.args,
    grant: opts.grant ?? null,
  });

  if (decision.effect === 'deny') {
    return err(req.id, 'forbidden', decision.reason);
  }

  // `--help` interception: answer with the command's generated help instead of
  // executing. Placed after the guard's deny (a group-scoped agent can't probe
  // forbidden resources) and BEFORE hold execution — asking for help on an
  // approval-gated verb must never mint an approval card.
  if (req.args.help === true) {
    // Carry the help text in `human` too, so both clients print it verbatim
    // as clean multi-line text instead of a JSON-stringified blob.
    const helpText = commandHelp(cmd.name, cmd.resource, cmd.description);
    return { id: req.id, ok: true, data: helpText, human: helpText };
  }

  if (decision.effect === 'hold') {
    if (ctx.caller !== 'agent') {
      // Holds only arise for agent callers; anything else is a guard bug —
      // fail closed rather than card a ghost.
      return err(req.id, 'forbidden', decision.reason);
    }
    const session = await getSession(ctx.sessionId);
    if (!session) {
      return err(req.id, 'handler-error', 'Session not found.');
    }
    const agentGroup = await getAgentGroup(ctx.agentGroupId);
    const agentName = agentGroup?.name ?? ctx.agentGroupId;

    // Arguments are agent-controlled: JSON-encode each flag and value inside a
    // code fence so no value can add lines, pass as another flag, or close the
    // fence and reach the card's markup.
    const argSummary = Object.entries(req.args)
      .map(([k, v]) => `--${/^[\w-]+$/.test(k) ? k : JSON.stringify(k)} ${JSON.stringify(v)}`)
      .join(' ');
    const commandLine = escapeInvisibles(`ncl ${req.command}${argSummary ? ' ' + argSummary : ''}`);
    const title = `CLI: ${req.command}`;
    const question = `Agent ${quoteForCard(agentName)} wants to run:\n` + '```\n' + commandLine + '\n```';
    // The approver must see every argument; answer the agent now instead of
    // carding a command that can't be shown in full.
    const tooLong = cardQuestionTooLong(title, question);
    if (tooLong) return err(req.id, 'invalid-args', `${tooLong}. Shorten the arguments and try again.`);

    await requestApproval({
      session,
      agentName,
      action: 'cli_command',
      payload: { frame: { id: req.id, command: req.command, args: req.args }, callerContext: ctx },
      title,
      question,
    });

    return err(req.id, 'approval-pending', 'Approval request sent to admin. You will be notified of the result.');
  }

  let parsed: unknown;
  try {
    parsed = cmd.parseArgs(req.args);
  } catch (e) {
    return err(req.id, 'invalid-args', errMsg(e));
  }

  try {
    let data = await cmd.handler(parsed, ctx);

    // Post-handler group-scope enforcement. Applies only to the auto-generated
    // `list` / `get` handlers (`cmd.generic`), which return raw DB rows carrying
    // the resource's `scopeField`:
    //   - `list` → drop rows that don't belong to the caller's agent group
    //              (covers `groups list`, where the generic list handler ignores
    //              the auto-filled `--id`)
    //   - `get`  → reject if the single row belongs to another group
    // Custom operations return ad-hoc shapes (e.g. `groups config get` → a config
    // object with no `id`) and are NOT checked here — they would be falsely
    // rejected, and they're already pinned to the caller's group by the
    // pre-handler `--id` auto-fill (groups/destinations) or gated behind approval,
    // so they can't reach another group's data anyway.
    // Filter unless this request began at `global`: a scope that changed
    // mid-request (e.g. `disabled` to `group`) must not skip the filter.
    if (ctx.caller === 'agent' && cmd.resource && cmd.generic) {
      if (agentCliScope !== 'global') {
        const def = getResource(cmd.resource);
        const groupField = def?.scopeField;
        if (!groupField) {
          // Fail closed: a whitelisted resource exposing list/get must declare
          // `scopeField` so its rows can be filtered.
          return err(req.id, 'forbidden', `"${cmd.resource}" is not available in group scope.`);
        }
        if (Array.isArray(data)) {
          data = data.filter(
            (row) =>
              typeof row === 'object' &&
              row !== null &&
              (row as Record<string, unknown>)[groupField] === ctx.agentGroupId,
          );
        } else if (data && typeof data === 'object') {
          if ((data as Record<string, unknown>)[groupField] !== ctx.agentGroupId) {
            return err(req.id, 'forbidden', 'Resource belongs to a different agent group.');
          }
        }
      }
    }

    // Server-render the human view once, so every transport — host CLI and
    // the Bun container client (which can't import host formatters) — prints
    // one canonical rendering. Runs after scope filtering; a throwing
    // formatter degrades to plain `data`, never fails the response.
    if (cmd.formatHuman) {
      try {
        return { id: req.id, ok: true, data, human: cmd.formatHuman(data) };
      } catch {
        // fall through to the plain frame
      }
    }
    return { id: req.id, ok: true, data };
  } catch (e) {
    return err(req.id, 'handler-error', errMsg(e));
  }
}

registerApprovalHandler('cli_command', async ({ payload, approval, notify }) => {
  const frame = payload.frame as RequestFrame;
  const callerContext = parseCallerContext(payload.callerContext) ?? { caller: 'host' };
  const response = await dispatch(frame, callerContext, { grant: approval });

  if (response.ok) {
    const localized = localizeIsoTimestamps(response.data);
    const data = typeof localized === 'string' ? localized : JSON.stringify(localized, null, 2);
    await notify(`Your \`ncl ${frame.command}\` request was approved and executed.\n\n${data}`);
  } else {
    await notify(`Your \`ncl ${frame.command}\` request was approved but failed: ${response.error.message}`);
  }
});

function parseCallerContext(value: unknown): CallerContext | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (record.caller === 'host') return { caller: 'host' };
  if (
    record.caller === 'agent' &&
    typeof record.sessionId === 'string' &&
    typeof record.agentGroupId === 'string' &&
    typeof record.messagingGroupId === 'string'
  ) {
    return {
      caller: 'agent',
      sessionId: record.sessionId,
      agentGroupId: record.agentGroupId,
      messagingGroupId: record.messagingGroupId,
      // An explicit null (the host found no thread) stays null: only an absent one is unknown.
      ...(typeof record.threadId === 'string' || record.threadId === null ? { threadId: record.threadId } : {}),
    };
  }
  return undefined;
}

/** Help text for a resolved command: deep verb help when derivable, else description. */
function commandHelp(name: string, resource: string | undefined, description: string): string {
  if (resource && name.startsWith(`${resource}-`)) {
    const res = getResource(resource);
    const verb = name.slice(resource.length + 1);
    const deep = res && renderVerbHelp(res, verb);
    if (deep) return deep;
    // Custom-operation KEYS may contain spaces ('config update') while command
    // names are dash-joined ('groups-config-update'). Resolve by matching keys
    // normalized the same way registerResource builds command names.
    if (res?.customOperations) {
      const spaced = Object.keys(res.customOperations).find((k) => k.replace(/ /g, '-') === verb);
      const deepSpaced = spaced && renderVerbHelp(res, spaced);
      if (deepSpaced) return deepSpaced;
    }
  }
  return description;
}

/**
 * Unknown-command error that carries its fix: if the command names a known
 * resource, list that resource's verbs; otherwise suggest the closest
 * registered command. Resource detection walks dash-prefixes longest-first,
 * same as the ID fallback above, so multi-word plurals (messaging-groups,
 * user-dms) resolve.
 */
function unknownCommandMessage(command: string): string {
  const parts = command.split('-');
  for (let i = parts.length; i > 0; i--) {
    const prefix = parts.slice(0, i).join('-');
    const res = getResource(prefix);
    if (res) {
      return (
        `no command "${command}" — verbs for ${res.plural}: ${listVerbs(res).join(', ')}. ` +
        `Run \`ncl ${res.plural} help <verb>\` for flags and examples.`
      );
    }
  }
  const names = listCommands()
    .filter((c) => c.access !== 'hidden')
    .map((c) => c.name);
  const closest = closestName(command, names);
  return `no command "${command}"${closest ? ` — did you mean "${closest}"?` : ''} Run \`ncl help\`.`;
}

/** Closest name by edit distance, only when convincingly close (≤2 edits). */
function closestName(input: string, names: string[]): string | undefined {
  let best: string | undefined;
  let bestDist = 3;
  for (const name of names) {
    if (Math.abs(name.length - input.length) >= bestDist) continue;
    const d = editDistance(input, name, bestDist);
    if (d < bestDist) {
      bestDist = d;
      best = name;
    }
  }
  return best;
}

function editDistance(a: string, b: string, cap: number): number {
  const prev = new Array(b.length + 1).fill(0).map((_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    let rowMin = prev[0];
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
      rowMin = Math.min(rowMin, prev[j]);
    }
    if (rowMin >= cap) return cap;
  }
  return prev[b.length];
}

function err(id: string, code: ErrorCode, message: string): ResponseFrame {
  return { id, ok: false, error: { code, message } };
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
