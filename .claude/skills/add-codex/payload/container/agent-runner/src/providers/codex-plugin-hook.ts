/**
 * Plugin PreToolUse and PostToolUse hooks on Codex.
 *
 * Codex runs this command around a tool call, a sub-agent's included. It hands
 * the call to the runner, which runs the plugins' hooks, and prints the answer
 * the way Codex reads it. `tool_profile` is the portable view of a call (Agent
 * Plugins §7.3.6-7): left out whenever we can't fill it exactly, which the
 * spec asks for.
 *
 * Invoked as: `bun /app/src/providers/codex-plugin-hook.ts` (see codexPluginHookArgs)
 */
import path from 'node:path';

import {
  askToolHooks,
  type ToolEvent,
  type ToolHooksAnswer,
  type ToolHooksRequest,
} from '../plugin-hooks/tool-hooks.js';

interface Profile {
  name: string;
  input: Record<string, unknown>;
}

/** The part of Codex's hook input that is about the call. */
export interface CodexToolCall {
  hook_event_name: ToolEvent;
  /** The folder the tool runs in, which a call can choose: not the agent's. */
  cwd: string;
  tool_use_id: string;
  tool_name: string;
  tool_input: unknown;
  tool_response?: unknown;
}

export function toolHooksRequest(call: CodexToolCall): ToolHooksRequest {
  const { hook_event_name: event, tool_use_id, tool_name, tool_input, tool_response: result } = call;
  const fields = { tool_use_id, tool_name, tool_input };
  const profile = profileCall(call);
  if (event === 'PreToolUse') return { event, fields: { ...fields, ...(profile && { tool_profile: profile }) } };
  // Codex runs no PostToolUse for a failed patch, and does not report a command's exit code.
  const projected = profile?.name === 'file.modify' ? {} : undefined;
  return {
    event,
    fields: { ...fields, tool_result: result, ...(projected && { tool_profile: { ...profile, result: projected } }) },
  };
}

/** What Codex reads from stdout. Nothing when the hooks have no opinion. */
export function codexHookOutput(event: ToolEvent, { deny, context }: ToolHooksAnswer): string {
  const answer =
    event === 'PreToolUse'
      ? deny && { permissionDecision: 'deny', permissionDecisionReason: deny }
      : context && { additionalContext: context };
  return answer ? JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...answer } }) : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The portable view of a call, or undefined when none fits. The runner adds that of an MCP call. */
export function profileCall({ tool_name: tool, tool_input, cwd }: CodexToolCall): Profile | undefined {
  const input = isRecord(tool_input) ? tool_input : {};
  switch (tool) {
    case 'Bash': // Codex's name for its shell tools
      return typeof input.command === 'string' ? { name: 'shell', input: { command: input.command } } : undefined;
    case 'apply_patch': {
      const operations = typeof input.command === 'string' ? patchOperations(input.command, cwd) : [];
      return operations.length > 0 ? { name: 'file.modify', input: { operations } } : undefined;
    }
    case 'view_image':
      return typeof input.path === 'string' && input.path !== ''
        ? { name: 'file.read', input: { path: path.resolve(cwd, input.path) } }
        : undefined;
    default:
      return undefined;
  }
}

/**
 * The files a patch touches; none if a line leaves that in doubt. Codex takes
 * an indented header after an added file, while the same line inside a hunk is
 * text. Lines of text start with "+" or "-", or with a space.
 */
function patchOperations(patch: string, cwd: string): Record<string, string>[] {
  const operations: Record<string, string>[] = [];
  let updated: string | undefined;
  for (const line of patch.split(/\r?\n/)) {
    const header = /^(?![+-])(.*?)\*\*\* (Add File|Update File|Delete File|Move to): ?(.*)$/s.exec(line);
    if (!header) continue;
    const [, before, action, name] = header;
    if (before !== '' || !/^[^\s\u0085](.*[^\s\u0085])?$/.test(name)) return [];
    const file = path.resolve(cwd, name);
    if (action === 'Move to') {
      if (updated === undefined) return [];
      operations.push({ kind: 'move', from: updated, to: file });
      continue;
    }
    updated = action === 'Update File' ? file : undefined;
    operations.push({ kind: { 'Add File': 'write', 'Update File': 'edit' }[action] ?? 'delete', path: file });
  }
  return operations;
}

/** `fields` of an MCP call with its portable view, now that the tool's own `name` is known. */
export function withMcpProfile(fields: Record<string, unknown>, name: string): Record<string, unknown> {
  const { tool_input: input, tool_result: result } = fields;
  const profile = { name: 'mcp', input: { name, arguments: isRecord(input) ? input : {} } };
  if (!('tool_result' in fields)) return { ...fields, tool_profile: profile };
  return isRecord(result) && Array.isArray(result.content)
    ? { ...fields, tool_profile: { ...profile, result } }
    : fields;
}

if (import.meta.main) {
  const call = (await Bun.stdin.json()) as CodexToolCall;
  process.stdout.write(codexHookOutput(call.hook_event_name, await askToolHooks(toolHooksRequest(call))));
}
