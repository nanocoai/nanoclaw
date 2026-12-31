/**
 * Plugin PreToolUse and PostToolUse hooks on Cursor.
 *
 * Cursor runs this command around a tool call. It hands the call to the runner,
 * which runs the plugins' hooks, and prints the answer the way Cursor reads it.
 * `tool_profile` is the portable view of a call (Agent Plugins §7.3.6-7): left
 * out whenever we can't fill it exactly, which the spec asks for.
 *
 * Invoked as: `bun /app/src/providers/cursor-plugin-hook.ts` (see writeCursorPluginHooks)
 */
import path from 'node:path';

import { askToolHooks, type ToolHooksAnswer, type ToolHooksRequest } from '../plugin-hooks/tool-hooks.js';

/** Cursor drops added context that is longer, all of it. */
const MAX_CONTEXT_CHARS = 10_000;

interface Profile {
  name: string;
  input: Record<string, unknown>;
}

/** The part of Cursor's hook input that is about the call. */
export interface CursorToolCall {
  hook_event_name: 'preToolUse' | 'postToolUse' | 'postToolUseFailure';
  /** The agent's folder: a relative path in the call starts there. */
  workspace_roots: string[];
  tool_use_id: string;
  tool_name: string;
  tool_input: unknown;
  /** postToolUse: the result, as JSON text. */
  tool_output?: string;
  /** postToolUseFailure. */
  error_message?: string;
  failure_type?: 'error' | 'timeout' | 'permission_denied';
}

/**
 * What to ask the runner. Nothing after a call that a hook denied: it never ran.
 * Cursor's `is_interrupt` says nothing here: it is also set on a command that
 * timed out, and Cursor runs no hook for a call that was cancelled.
 */
export function toolHooksRequest(call: CursorToolCall): ToolHooksRequest | undefined {
  const { tool_use_id, tool_name, tool_input, error_message, failure_type } = call;
  const fields = { tool_use_id, tool_name, tool_input };
  const profile = profileCall(call);
  if (call.hook_event_name === 'preToolUse') {
    return { event: 'PreToolUse', fields: { ...fields, ...(profile && { tool_profile: profile }) } };
  }
  if (failure_type === 'permission_denied') return undefined;
  const failed = call.hook_event_name === 'postToolUseFailure';
  const projected = profile && resultOf(profile, failed ? error_message : undefined);
  return {
    event: 'PostToolUse',
    fields: {
      ...fields,
      tool_result: failed ? { error_message, failure_type } : call.tool_output,
      ...(projected && { tool_profile: { ...profile, result: projected } }),
    },
  };
}

/** What Cursor reads from stdout. */
export function cursorHookOutput({ deny, context }: ToolHooksAnswer): Record<string, string> {
  // The agent sees `user_message` for a tool that runs here, and `agent_message` for one that runs at Cursor.
  if (deny) return { permission: 'deny', user_message: deny, agent_message: deny };
  return context ? { additional_context: context.slice(0, MAX_CONTEXT_CHARS) } : {};
}

/** The portable view of a call, or undefined when none fits. */
export function profileCall({ tool_name: tool, tool_input, workspace_roots }: CursorToolCall): Profile | undefined {
  const input = (tool_input ?? {}) as Record<string, unknown>;
  if (tool.startsWith('MCP:')) return { name: 'mcp', input: { name: tool.slice('MCP:'.length), arguments: input } };

  const { command, file_path: file, url } = input;
  const target =
    typeof file === 'string' && file !== '' && !file.startsWith('~')
      ? path.resolve(workspace_roots[0], file)
      : undefined;
  const modify = (kind: 'write' | 'delete'): Profile | undefined =>
    target ? { name: 'file.modify', input: { operations: [{ kind, path: target }] } } : undefined;

  switch (tool) {
    case 'Shell':
      return typeof command === 'string' ? { name: 'shell', input: { command } } : undefined;
    case 'Read':
      return target ? { name: 'file.read', input: { path: target } } : undefined;
    case 'Write': // an edit too: Cursor sends the whole new file
      return modify('write');
    case 'Delete':
      return modify('delete');
    case 'Fetch':
      return typeof url === 'string' && /^https?:\/\//i.test(url) ? { name: 'web.fetch', input: { url } } : undefined;
    default:
      return undefined;
  }
}

/**
 * The portable view of a result, where Cursor reports all of it. It leaves out
 * the text of a file or a page and the structured content of an MCP result, and
 * gives exit code 0 for a command that still runs in the background.
 */
function resultOf({ name }: Profile, error: string | undefined): Record<string, unknown> | undefined {
  if (error !== undefined) return name.startsWith('file.') ? { error } : undefined;
  return name === 'file.modify' ? {} : undefined;
}

if (import.meta.main) {
  const request = toolHooksRequest((await Bun.stdin.json()) as CursorToolCall);
  process.stdout.write(JSON.stringify(cursorHookOutput(request ? await askToolHooks(request) : {})));
}
