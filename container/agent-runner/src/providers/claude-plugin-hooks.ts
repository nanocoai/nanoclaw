/**
 * Plugin PreToolUse and PostToolUse hooks on the Claude Agent SDK.
 *
 * Each hook is its own SDK callback, so Claude Code runs them side by side,
 * lets any deny win, and applies its text limit per hook. `tool_profile` is the
 * portable view of a call (Agent Plugins §7.3.6-7): left out whenever we can't
 * fill it exactly, which the spec asks for.
 */
import path from 'node:path';

import type {
  HookCallback,
  HookCallbackMatcher,
  PostToolUseFailureHookInput,
  PostToolUseHookInput,
  PreToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk';

import { clearContainerToolInFlight } from '../db/container-state.js';
import type { PluginHooks } from '../plugin-hooks/index.js';

/** Longer than any hook gets, so the SDK never ends one first: it would block the call. */
const SDK_TIMEOUT_SECONDS = 120;

interface Profile {
  name: string;
  input: Record<string, unknown>;
}

type ToolCall = Pick<PreToolUseHookInput, 'tool_name' | 'tool_input' | 'cwd' | 'mcp_server'>;

export interface ClaudeToolHooks {
  PreToolUse: HookCallbackMatcher[];
  PostToolUse: HookCallbackMatcher[];
  PostToolUseFailure: HookCallbackMatcher[];
}

export function claudeToolHooks(hooks: PluginHooks | undefined): ClaudeToolHooks {
  const matchers = (callbacks: HookCallback[]): HookCallbackMatcher[] =>
    callbacks.map((callback) => ({ hooks: [callback], timeout: SDK_TIMEOUT_SECONDS }));
  const after = hooks?.forEvent('PostToolUse') ?? [];

  return {
    PreToolUse: matchers(
      (hooks?.forEvent('PreToolUse') ?? []).map((hook) => async (raw) => {
        const input = raw as PreToolUseHookInput;
        const profile = profileCall(input);
        const { deny } = await hooks!.run(
          hook,
          { ...callFields(input), ...(profile && { tool_profile: profile }) },
          input.cwd,
        );
        if (!deny) return {};
        // A denied call gets no PostToolUse, which is what normally clears this.
        // Never let it throw: the SDK would then run the call after all.
        try {
          clearContainerToolInFlight();
        } catch {
          /* the next tool call sets it again */
        }
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: deny,
          },
        };
      }),
    ),
    PostToolUse: matchers(
      after.map((hook) => async (raw) => {
        const input = raw as PostToolUseHookInput;
        const { context } = await hooks!.run(hook, resultFields(input, input.tool_response, resultOf), input.cwd);
        return context ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } } : {};
      }),
    ),
    PostToolUseFailure: matchers(
      after.map((hook) => async (raw) => {
        const input = raw as PostToolUseFailureHookInput;
        if (input.is_interrupt) return {}; // no completed result
        const { context } = await hooks!.run(hook, resultFields(input, { error: input.error }, errorOf), input.cwd);
        return context
          ? { hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: context } }
          : {};
      }),
    ),
  };
}

function callFields(call: ToolCall & { tool_use_id: string }): Record<string, unknown> {
  return { tool_use_id: call.tool_use_id, tool_name: call.tool_name, tool_input: call.tool_input };
}

function resultFields(
  call: ToolCall & { tool_use_id: string },
  result: unknown,
  project: (profile: Profile, result: Record<string, unknown>) => Record<string, unknown> | undefined,
): Record<string, unknown> {
  const profile = profileCall(call);
  const projected = profile && project(profile, isRecord(result) ? result : { content: result });
  return {
    ...callFields(call),
    tool_result: result,
    ...(projected && { tool_profile: { ...profile, result: projected } }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The portable view of a call, or undefined when none fits. Built-in tools never carry `mcp_server`. */
export function profileCall(call: ToolCall): Profile | undefined {
  const input = isRecord(call.tool_input) ? call.tool_input : {};
  const { tool_name: tool, mcp_server: server } = call;

  if (server) {
    const prefix = `mcp__${server.name.replace(/[^a-zA-Z0-9_-]/g, '_')}__`;
    return tool.startsWith(prefix)
      ? { name: 'mcp', input: { name: tool.slice(prefix.length), arguments: input } }
      : undefined;
  }

  const file = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== '' && !value.startsWith('~') ? path.resolve(call.cwd, value) : undefined;
  const modify = (kind: 'write' | 'edit', target: string | undefined): Profile | undefined =>
    target ? { name: 'file.modify', input: { operations: [{ kind, path: target }] } } : undefined;

  switch (tool) {
    case 'Bash':
      return typeof input.command === 'string' ? { name: 'shell', input: { command: input.command } } : undefined;
    case 'Read': {
      const target = file(input.file_path);
      return target ? { name: 'file.read', input: { path: target } } : undefined;
    }
    case 'Write':
      return modify('write', file(input.file_path));
    case 'Edit':
      return modify('edit', file(input.file_path));
    case 'NotebookEdit':
      return modify('edit', file(input.notebook_path));
    case 'WebFetch':
      return typeof input.url === 'string' && /^https?:\/\//i.test(input.url)
        ? { name: 'web.fetch', input: { url: input.url } }
        : undefined;
    case 'WebSearch':
      return typeof input.query === 'string' ? { name: 'web.search', input: { queries: [input.query] } } : undefined;
    default:
      return undefined;
  }
}

/** The portable view of a successful result. */
function resultOf({ name }: Profile, result: Record<string, unknown>): Record<string, unknown> | undefined {
  switch (name) {
    case 'mcp':
      return Array.isArray(result.content) ? result : undefined;
    case 'file.modify':
      return {};
    case 'file.read':
      // Images, PDFs and notebooks come back in shapes the profile can't carry.
      return result.type === 'text' && isRecord(result.file) && typeof result.file.content === 'string'
        ? { content: [{ type: 'text', text: result.file.content }] }
        : undefined;
    case 'web.fetch':
      return Number.isInteger(result.code) && typeof result.result === 'string'
        ? { status_code: result.code, content: [{ type: 'text', text: result.result }] }
        : undefined;
    case 'web.search':
      return Array.isArray(result.results) ? { items: result.results.flatMap(searchItems) } : undefined;
    default:
      return undefined; // shell: Claude Code does not report the exit code
  }
}

function searchItems(entry: unknown): Record<string, string>[] {
  if (!isRecord(entry) || !Array.isArray(entry.content)) return [];
  return entry.content
    .filter(isRecord)
    .flatMap(({ url, title, snippet }) =>
      typeof url === 'string' && url !== '' && typeof title === 'string'
        ? [{ url, title, ...(typeof snippet === 'string' && { snippet }) }]
        : [],
    );
}

/** The portable view of a failed one. The other profiles have no way to say it. */
function errorOf({ name }: Profile, { error }: Record<string, unknown>): Record<string, unknown> | undefined {
  return ['file.read', 'file.modify', 'web.search'].includes(name) ? { error } : undefined;
}
