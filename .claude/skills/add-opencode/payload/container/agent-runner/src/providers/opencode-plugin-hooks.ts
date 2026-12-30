/**
 * Plugin PreToolUse and PostToolUse hooks on OpenCode. OpenCode's own server
 * loads this file as one of its plugins, calls it around every tool call, also
 * those of Task children, and it asks the runner, which runs the hooks.
 *
 * `tool_profile` is the portable view of a call (Agent Plugins §7.3.6-7): left
 * out whenever we can't fill it exactly, which the spec asks for.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { askToolHooks } from '../plugin-hooks/tool-hooks.js';

interface Profile {
  name: string;
  input: Record<string, unknown>;
}

interface ToolCall {
  tool: string;
  sessionID: string;
  callID: string;
}

/** What a tool returned: `output` for OpenCode's own tools, `content` for an MCP tool. */
interface ToolResult {
  output?: string;
  metadata?: unknown;
  content?: Record<string, unknown>[];
}

interface ToolPart extends ToolCall {
  id: string;
  type: string;
  state: { status: string; input: unknown; error?: string; metadata?: { interrupted?: boolean } };
}

export function openCodeToolHooks(directory: string, ask = askToolHooks) {
  let mcpServers: string[] = [];
  /** Calls that started and have not been reported to PostToolUse, with the id the hooks know them by. */
  const running = new Map<string, string>();
  /** The text of every error seen, by part id: OpenCode reads the stored error again on every step. */
  const errors = new Map<string, string>();

  const key = (call: ToolCall): string => `${call.sessionID}/${call.callID}`;
  // Our own id: some model servers use the same call id again.
  const callFields = (id: string, call: ToolCall, input: unknown): Record<string, unknown> => ({
    tool_use_id: id,
    tool_name: call.tool,
    tool_input: input,
  });
  /** Ask PostToolUse, once per call. Returns what it adds, ready to go next to the result. */
  const after = async (
    call: ToolCall,
    input: unknown,
    result: ToolResult | { error: string },
  ): Promise<string | undefined> => {
    const id = running.get(key(call));
    if (id === undefined) return undefined;
    running.delete(key(call));
    const profile = profileCall(call.tool, input, directory, mcpServers);
    const projected = profile && ('error' in result ? errorOf(profile, result) : resultOf(profile, result));
    const { context } = await ask({
      event: 'PostToolUse',
      fields: {
        ...callFields(id, call, input),
        tool_result: result,
        ...(projected && { tool_profile: { ...profile, result: projected } }),
      },
    });
    // Only '<' can close the block.
    return context && `<plugin-context>\n${context.replace(/</g, '&lt;')}\n</plugin-context>`;
  };

  return {
    async config(config: { mcp?: Record<string, unknown> }): Promise<void> {
      mcpServers = Object.keys(config.mcp ?? {});
    },

    async 'tool.execute.before'(call: ToolCall, { args }: { args: unknown }): Promise<void> {
      const id = randomUUID();
      const profile = profileCall(call.tool, args, directory, mcpServers);
      const { deny } = await ask({
        event: 'PreToolUse',
        fields: { ...callFields(id, call, args), ...(profile && { tool_profile: profile }) },
      });
      // OpenCode gives the model this text as the result of the call.
      if (deny) throw new Error(`Blocked by a plugin hook: ${deny}`);
      running.set(key(call), id);
    },

    async 'tool.execute.after'(call: ToolCall & { args: unknown }, result: ToolResult): Promise<void> {
      const context = await after(call, call.args, result);
      if (!context) return;
      // In front of an MCP result, because OpenCode cuts the end off a long one afterwards.
      if (result.content) result.content.unshift({ type: 'text', text: context });
      else result.output = `${result.output}\n\n${context}`;
    },

    /**
     * A call that failed skips `tool.execute.after`. This is the first moment
     * after it, just before the model sees the error.
     */
    async 'experimental.chat.messages.transform'(
      _input: unknown,
      { messages }: { messages: { parts: { type: string }[] }[] },
    ): Promise<void> {
      const parts = messages.flatMap((message) => message.parts.filter(isToolPart));
      await Promise.all(
        parts.map(async (part) => {
          const { state } = part;
          if (state.status !== 'error' || state.error === undefined) return;
          // An error from an earlier step may carry the same call id as a call that runs now.
          if (!errors.has(part.id)) {
            errors.set(part.id, state.error);
            if (state.metadata?.interrupted) running.delete(key(part));
            const context = await after(part, state.input, { error: state.error });
            if (context) errors.set(part.id, `${state.error}\n\n${context}`);
          }
          state.error = errors.get(part.id);
        }),
      );
    },
  };
}

/** The shape OpenCode loads. */
export default {
  id: 'nanoclaw-plugin-hooks',
  server: async ({ directory }: { directory: string }) => openCodeToolHooks(directory),
};

function isToolPart(part: { type: string }): part is ToolPart {
  return part.type === 'tool';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDirectory(file: string): boolean {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** The portable view of a call, or undefined when none fits. */
export function profileCall(
  tool: string,
  args: unknown,
  directory: string,
  mcpServers: string[] = [],
): Profile | undefined {
  const input = isRecord(args) ? args : {};
  const file = typeof input.filePath === 'string' && input.filePath ? path.resolve(directory, input.filePath) : '';
  const modify = (kind: 'write' | 'edit'): Profile | undefined =>
    file ? { name: 'file.modify', input: { operations: [{ kind, path: file }] } } : undefined;

  switch (tool) {
    case 'bash':
      return typeof input.command === 'string' ? { name: 'shell', input: { command: input.command } } : undefined;
    case 'read':
      // The same tool lists a folder.
      return file && !isDirectory(file) ? { name: 'file.read', input: { path: file } } : undefined;
    case 'write':
      return modify('write');
    case 'edit':
      // With nothing to replace, the tool writes a new file.
      return modify(input.oldString === '' ? 'write' : 'edit');
    case 'apply_patch': {
      const operations = typeof input.patchText === 'string' ? patchOperations(input.patchText, directory) : [];
      return operations.length > 0 ? { name: 'file.modify', input: { operations } } : undefined;
    }
    case 'webfetch':
      return typeof input.url === 'string' && /^https?:\/\//.test(input.url)
        ? { name: 'web.fetch', input: { url: input.url } }
        : undefined;
    case 'websearch':
      return typeof input.query === 'string' ? { name: 'web.search', input: { queries: [input.query] } } : undefined;
  }

  // An MCP tool is called <server>_<tool>, so `a_b_c` can belong to server `a` or `a_b`.
  const prefixes = mcpServers
    .map((server) => `${server.replace(/[^a-zA-Z0-9_-]/g, '_')}_`)
    .filter((prefix) => tool.startsWith(prefix));
  return prefixes.length === 1
    ? { name: 'mcp', input: { name: tool.slice(prefixes[0].length), arguments: input } }
    : undefined;
}

/** The files a patch names. Read the way OpenCode reads it: a header is a line that starts with `***`. */
function patchOperations(patch: string, directory: string): Record<string, string>[] {
  const lines = patch.split(/\r?\n/);
  const begin = lines.findIndex((line) => line.trim() === '*** Begin Patch');
  const end = lines.findIndex((line) => line.trim() === '*** End Patch');
  if (begin === -1) return [];
  return lines.slice(begin + 1, Math.max(end, 0)).flatMap((line, index, body) => {
    const [, action, name] = /^\*\*\* (Add|Update|Delete) File:(.*)$/.exec(line) ?? [];
    if (!name?.trim()) return [];
    const file = path.resolve(directory, name.trim());
    if (action === 'Add') return [{ kind: 'write', path: file }];
    if (action === 'Delete') return [{ kind: 'delete', path: file }];
    const target = /^\*\*\* Move to:(.*)$/.exec(body[index + 1] ?? '')?.[1].trim();
    if (!target) return [{ kind: 'edit', path: file }];
    const move = { kind: 'move', from: file, to: path.resolve(directory, target) };
    const next = body.findIndex((other, at) => at > index + 1 && other.startsWith('***'));
    const changes = body.slice(index + 2, next === -1 ? undefined : next).some((other) => other.startsWith('@@'));
    return changes ? [{ kind: 'edit', path: file }, move] : [move];
  });
}

/** The portable view of a successful result. */
function resultOf({ name }: Profile, result: ToolResult): Record<string, unknown> | undefined {
  const metadata = isRecord(result.metadata) ? result.metadata : {};
  switch (name) {
    case 'mcp':
      return Array.isArray(result.content) ? { ...result } : undefined;
    case 'shell':
      // No code when the command was stopped.
      return Number.isInteger(metadata.exit)
        ? { output: result.output === '(no output)' ? '' : result.output, exit_code: metadata.exit }
        : undefined;
    case 'file.modify':
      return {};
    case 'file.read':
      // Images and PDFs come back in a shape we leave out.
      return isRecord(metadata.display) && typeof metadata.display.text === 'string'
        ? { content: [{ type: 'text', text: metadata.display.text }] }
        : undefined;
    default:
      return undefined; // web: OpenCode reports no status code, and search results only as one text
  }
}

/** The portable view of a failed one. The other profiles have no way to say it. */
function errorOf({ name }: Profile, { error }: { error: string }): Record<string, unknown> | undefined {
  return name === 'file.read' || name === 'file.modify' ? { error } : undefined;
}
