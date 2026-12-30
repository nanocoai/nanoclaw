/**
 * PreToolUse and PostToolUse for a provider that reports tool calls to another
 * process: a hook command, or a plugin inside its own server. That process asks
 * the runner over a unix socket, so the hooks still run in the runner, with its
 * session id, its heartbeat and its log.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PluginHooks } from './index.js';

export type ToolEvent = 'PreToolUse' | 'PostToolUse';

/** `fields` are the event's own (Agent Plugins §7.3.6-7): tool_use_id, tool_name, tool_input, tool_result, tool_profile. */
export interface ToolHooksRequest {
  event: ToolEvent;
  fields: Record<string, unknown>;
}

export interface ToolHooksAnswer {
  /** Why the call is blocked: one line per hook that denied it. */
  deny?: string;
  context?: string;
}

/** Longer than any tool hook gets, for a provider that puts its own limit on the asking process. */
export const TOOL_HOOKS_TIMEOUT_SECONDS = 120;

/**
 * One runner per container. On Linux a name without a file (the leading NUL),
 * so there is nothing the agent can delete to make its hooks go quiet. The
 * file is for running the tests on a Mac.
 */
export const TOOL_HOOKS_SOCKET =
  process.platform === 'linux' ? '\0nanoclaw-plugin-hooks' : path.join(os.tmpdir(), 'nanoclaw-plugin-hooks.sock');

/**
 * Answer tool events with `hooks`. Returns a function that stops it. `complete`
 * may return better `fields` for a request: the provider in the runner can know
 * more about a call than the process that reports it.
 */
export function serveToolHooks(
  hooks: PluginHooks,
  socket = TOOL_HOOKS_SOCKET,
  complete?: (request: ToolHooksRequest) => Promise<Record<string, unknown>>,
): () => void {
  if (!socket.startsWith('\0')) fs.rmSync(socket, { force: true }); // left by a run that was killed
  const server = Bun.serve({
    unix: socket,
    async fetch(request, self) {
      self.timeout(request, 0); // a hook may take longer than the default 10 seconds
      const asked = (await request.json()) as ToolHooksRequest;
      const { event } = asked;
      if (event !== 'PreToolUse' && event !== 'PostToolUse') return new Response(null, { status: 400 });
      // The hooks run also when this fails, with the fields as they came.
      const fields = (await complete?.(asked).catch(() => undefined)) ?? asked.fields;
      const answers = await Promise.all(hooks.forEvent(event).map((hook) => hooks.run(hook, fields)));
      const join = (texts: (string | undefined)[]): string | undefined => texts.filter(Boolean).join('\n') || undefined;
      const answer: ToolHooksAnswer = {
        deny: join(answers.map(({ deny }) => deny)),
        context: join(answers.map(({ context }) => context)),
      };
      return Response.json(answer);
    },
  });
  return () => void server.stop(true);
}

/** Ask the runner. Like a hook that fails, a runner that can't answer has no say. */
export async function askToolHooks(request: ToolHooksRequest, socket = TOOL_HOOKS_SOCKET): Promise<ToolHooksAnswer> {
  try {
    const response = await fetch('http://runner/', { unix: socket, method: 'POST', body: JSON.stringify(request) });
    return response.ok ? ((await response.json()) as ToolHooksAnswer) : {};
  } catch {
    return {};
  }
}
