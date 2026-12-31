/**
 * Runs one hook: a fresh process in the plugin folder, one JSON object on
 * stdin, one answer on stdout (Agent Plugins §7.3.3). Anything else is a
 * failure, and a failed hook has no say: the caller carries on without it.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

import type { HookEvent } from '../plugin-hooks-config.generated.js';
import type { LoadedHook } from './load.js';

/** Stop runs after the reply went out, so it may take longer, e.g. to run tests. */
const TIMEOUT_MS: Record<HookEvent, number> = {
  SessionStart: 30_000,
  UserPromptSubmit: 30_000,
  PreToolUse: 30_000,
  PostToolUse: 30_000,
  Stop: 120_000,
};
const KILL_GRACE_MS = 2_000;
// SIGKILL is not synchronous, and a process that left the group can hold the pipes open.
const REAP_MS = 1_000;
// Output still on its way when the script ends.
const DRAIN_MS = 250;
/** Claude Code replaces a longer context text with a file path and a preview. */
export const MAX_TEXT_CHARS = 10_000;
// Room for MAX_TEXT_CHARS with every character escaped, and then some.
const MAX_STDOUT_BYTES = 128 * 1024;
const MAX_STDERR_CHARS = 300;

/** What a hook asked for. An empty object means it has no opinion. */
export interface HookAnswer {
  context?: string;
  deny?: string;
  continue?: string;
}

/** `stderr` is the script's own text, kept apart because it may quote a message. */
export type HookOutcome = { ok: true; answer: HookAnswer } | { ok: false; error: string; stderr?: string };

const failed = (error: string, stderr?: string): HookOutcome => ({ ok: false, error, ...(stderr && { stderr }) });

export function runHook(
  hook: LoadedHook,
  input: Record<string, unknown>,
  timeoutMs: number = TIMEOUT_MS[hook.event],
): Promise<HookOutcome> {
  try {
    fs.mkdirSync(hook.pluginData, { recursive: true });
  } catch (err) {
    return Promise.resolve(failed(`its data folder can't be created (${(err as NodeJS.ErrnoException).code})`));
  }
  return new Promise<HookOutcome>((resolve) => {
    // Its own process group, so a timeout also ends what the script started.
    const child = spawn(hook.file, hook.args, {
      cwd: hook.pluginRoot,
      detached: true,
      env: { ...process.env, PLUGIN_ROOT: hook.pluginRoot, PLUGIN_DATA: hook.pluginData },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    let killedFor: string | undefined;
    const timers: ReturnType<typeof setTimeout>[] = [];

    let settled = false;
    const settle = (outcome: HookOutcome): void => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(outcome);
    };
    const signalGroup = (signal: NodeJS.Signals): void => {
      try {
        process.kill(-child.pid!, signal);
      } catch {
        /* group already gone */
      }
    };
    const kill = (reason: string): void => {
      if (killedFor !== undefined) return;
      killedFor = reason;
      signalGroup('SIGTERM');
      timers.push(
        setTimeout(() => signalGroup('SIGKILL'), KILL_GRACE_MS),
        setTimeout(() => settle(failed(reason)), KILL_GRACE_MS + REAP_MS),
      );
    };
    const limit = setTimeout(() => kill(`timed out after ${timeoutMs / 1000} seconds`), timeoutMs);
    timers.push(limit);

    child.stdout.on('data', (chunk: Buffer) => {
      if (killedFor !== undefined) return; // discarded anyway; keep draining
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) kill('wrote too much output');
      else stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.toString('utf8');
    });

    child.on('error', (err: NodeJS.ErrnoException) => settle(failed(launchError(hook, err))));
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (killedFor !== undefined) return;
      if (code !== 0) return settle(failed(exitError(code, signal), oneLine(stderr)));
      settle(readAnswer(hook.event, Buffer.concat(stdout)));
    };
    // The script's own end counts: what it left running may hold the pipes open.
    child.on('exit', (code, signal) => {
      clearTimeout(limit);
      timers.push(setTimeout(() => finish(code, signal), DRAIN_MS));
    });
    child.on('close', (code, signal) => {
      if (killedFor === undefined) return finish(code, signal);
      signalGroup('SIGKILL'); // a child that closed the pipes and ignored SIGTERM
      settle(failed(killedFor));
    });

    child.stdin.on('error', () => {}); // a hook may exit without reading its input
    child.stdin.end(JSON.stringify(input));
  }).catch((err) => failed(launchError(hook, err)));
}

function launchError(hook: LoadedHook, err: NodeJS.ErrnoException): string {
  if (err.code === 'EACCES') return `${hook.command} is not executable`;
  if (err.code === 'ENOEXEC') return `${hook.command} has no #! line that says what runs it`;
  // Not the message: it can quote an argument.
  if (err.code !== 'ENOENT') return `could not start (${err.code})`;
  if (hook.file === hook.command) return `${hook.command} is not installed in the agent's container`;
  return fs.existsSync(hook.file)
    ? `the program named on the first line of ${hook.command} is not installed in the agent's container`
    : `${hook.command} is not in the plugin`;
}

function exitError(code: number | null, signal: NodeJS.Signals | null): string {
  if (code === null) return `ended by ${signal}`;
  // How a shell, and `#!/usr/bin/env python3`, report a missing program.
  return code === 127
    ? "exit code 127, a program it needs is not installed in the agent's container"
    : `exit code ${code}`;
}

/** The hook's own text on one log line. */
function oneLine(text: string): string {
  return text.trim() ? JSON.stringify(text.trim().slice(0, MAX_STDERR_CHARS)) : '';
}

/** Read a hook's stdout. Each event takes only the answers the spec gives it. */
export function readAnswer(event: HookEvent, stdout: Uint8Array): HookOutcome {
  let value: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout);
    if (/^[ \t\r\n]*$/.test(text)) return { ok: true, answer: {} };
    value = JSON.parse(text);
  } catch {
    return failed('its output is not valid JSON');
  }
  const answer = matchAnswer(event, value);
  if (!answer) return failed(`its output is not a valid ${event} answer`);
  if (Object.values(answer).some((text) => text.length > MAX_TEXT_CHARS)) {
    return failed(`its text is longer than ${MAX_TEXT_CHARS} characters`);
  }
  return { ok: true, answer };
}

function matchAnswer(event: HookEvent, value: unknown): HookAnswer | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { additional_context: context, decision, reason, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  const isText = (text: unknown): text is string => typeof text === 'string' && text !== '';

  if (event === 'SessionStart' || event === 'UserPromptSubmit' || event === 'PostToolUse') {
    if (isText(context) && decision === undefined && reason === undefined) return { context };
  }
  if (context !== undefined) return null;
  if (event === 'UserPromptSubmit' || event === 'PreToolUse') {
    if (decision === 'deny' && isText(reason)) return { deny: reason };
  }
  // NanoClaw runs without permission prompts, so an allow changes nothing.
  if (event === 'PreToolUse' && decision === 'allow' && reason === undefined) return {};
  if (event === 'Stop' && decision === 'continue' && isText(reason)) return { continue: reason };
  return null;
}
