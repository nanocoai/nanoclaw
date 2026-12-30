/**
 * The hooks of this group's plugins, as the runner uses them. SessionStart,
 * UserPromptSubmit and Stop belong to the poll loop and are the same for every
 * provider; PreToolUse and PostToolUse are attached by the provider, which is
 * the one that sees tool calls (see AgentProvider.registerPluginHooks).
 *
 * Hooks are helpers, not a security boundary: they run with the agent's own
 * rights, and one that fails is ignored.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { getHookSession, setHookSession } from '../db/session-state.js';
import { touchHeartbeat } from '../heartbeat.js';
import type { HookEvent } from '../plugin-hooks-config.generated.js';
import type { AgentProvider } from '../providers/types.js';
import { loadPluginHooks, type LoadedHook } from './load.js';
import { runHook, type HookAnswer } from './run.js';

/** The host stops a runner that holds a message and is silent for 60 seconds; a hook may take longer. */
const HEARTBEAT_INTERVAL_MS = 10_000;

/** How many times in a row Stop hooks may send the agent back to work. */
export const MAX_CONTINUATIONS = 3;

function log(msg: string): void {
  console.error(`[plugin-hooks] ${msg}`);
}

export class PluginHooks {
  private sessionId = '';
  /** A session was opened, but no message has reached the model in it yet. */
  private unsent = false;
  /** What SessionStart added, for the first prompt that can carry it. */
  private sessionContext: string[] = [];
  /** Verdicts by message id, until the message is sent: checked once, however often it is picked up. */
  private readonly checked = new Map<string, { denied?: string; context: string[] }>();

  constructor(
    private readonly hooks: LoadedHook[],
    private readonly providerName: string,
    private readonly cwd: string,
    private readonly heartbeatMs = HEARTBEAT_INTERVAL_MS,
  ) {}

  forEvent(event: HookEvent): LoadedHook[] {
    return this.hooks.filter((hook) => hook.event === event);
  }

  /** Run one hook. A failure is logged and counts as no opinion: the one place that decides that. */
  async run(hook: LoadedHook, fields: Record<string, unknown> = {}, cwd = this.cwd): Promise<HookAnswer> {
    const name = `${hook.event} hook ${hook.command} of plugin "${hook.plugin}"`;
    touchHeartbeat();
    const heartbeat = setInterval(touchHeartbeat, this.heartbeatMs);
    try {
      const outcome = await runHook(hook, {
        ...fields, // first: they may come from another process
        hook_event_name: hook.event,
        session_id: this.sessionId,
        cwd,
      });
      if (!outcome.ok) {
        log(`WARNING: ${name} failed and was ignored: ${outcome.error}`);
        if (outcome.stderr) log(`${name} wrote: ${outcome.stderr}`);
        return {};
      }
      if (outcome.answer.deny)
        log(`WARNING: ${name} blocked a ${hook.event === 'PreToolUse' ? 'tool call' : 'message'}`);
      return outcome.answer;
    } finally {
      clearInterval(heartbeat);
    }
  }

  private runAll(event: HookEvent, fields?: Record<string, unknown>): Promise<[LoadedHook, HookAnswer][]> {
    return Promise.all(this.forEvent(event).map(async (hook) => [hook, await this.run(hook, fields)]));
  }

  private contextOf(answers: [LoadedHook, HookAnswer][]): string[] {
    return answers.flatMap(([{ plugin }, { context }]) =>
      // Only '<' can close the block.
      context ? [`<plugin-context plugin="${plugin}">\n${context.replace(/</g, '&lt;')}\n</plugin-context>`] : [],
    );
  }

  /**
   * Settle which session the next query belongs to, and run SessionStart when
   * it is a new one (`continuation` undefined). A session whose first message
   * was blocked has not reached the model, so the next message still opens it.
   */
  async openSession(continuation: string | undefined): Promise<void> {
    const stored = continuation === undefined ? undefined : getHookSession(this.providerName);
    if (stored !== undefined) {
      this.sessionId = stored;
      return;
    }
    if (continuation === undefined && this.unsent) return;
    this.sessionId = randomUUID();
    setHookSession(this.providerName, this.sessionId);
    // A conversation from before this group had hooks gets an id, not a start.
    if (continuation !== undefined) return;
    this.unsent = true;
    this.sessionContext = this.contextOf(await this.runAll('SessionStart'));
  }

  /** Run UserPromptSubmit for one message. Returns why it is blocked, or undefined. */
  async checkMessage(id: string, prompt: string): Promise<string | undefined> {
    let verdict = this.checked.get(id);
    if (!verdict) {
      const answers = await this.runAll('UserPromptSubmit', { prompt });
      const reasons = answers.flatMap(([, { deny }]) => deny ?? []);
      verdict = reasons.length > 0 ? { denied: reasons.join('\n'), context: [] } : { context: this.contextOf(answers) };
      this.checked.set(id, verdict);
    }
    if (verdict.denied !== undefined) this.checked.delete(id);
    return verdict.denied;
  }

  /**
   * `prompt`, made of the messages `ids`, as it goes to the model: with the
   * context hooks added for them in front. A slash command only runs as the
   * first thing in a prompt, so it goes without; what SessionStart added waits
   * for the next prompt.
   */
  withContext(prompt: string, ids: string[], isSlashCommand = false): string {
    this.unsent = false;
    const context = ids.flatMap((id) => this.checked.get(id)?.context ?? []);
    ids.forEach((id) => this.checked.delete(id));
    if (isSlashCommand) {
      if (context.length > 0) log('Context for a slash command dropped: the command has to come first');
      return prompt;
    }
    const session = this.sessionContext;
    this.sessionContext = [];
    return [...session, ...context, prompt].join('\n');
  }

  /** Run Stop. Returns the reasons to keep working, if any. */
  async stop(continuationActive: boolean): Promise<string[]> {
    const answers = await this.runAll('Stop', { continuation_active: continuationActive });
    return answers.flatMap(([, answer]) => answer.continue ?? []);
  }
}

/**
 * Load the group's hooks and hand them to the provider. Undefined when there
 * are none, or when the provider can't run all five events: then none run.
 */
export function createPluginHooks(provider: AgentProvider, providerName: string, cwd: string): PluginHooks | undefined {
  const loaded = loadPluginHooks(path.join(cwd, 'plugins'), log);
  if (loaded.length === 0) return undefined;
  const names = [...new Set(loaded.map((hook) => hook.plugin))].join(', ');
  if (!provider.registerPluginHooks) {
    log(`WARNING: hooks of ${names} do not run: the ${providerName} provider has no support for plugin hooks yet`);
    return undefined;
  }
  const hooks = new PluginHooks(loaded, providerName, cwd);
  provider.registerPluginHooks(hooks);
  log(`Loaded ${loaded.length} hook(s) of ${names}`);
  return hooks;
}
