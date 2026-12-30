// This module never imports the runtime contract (provider-contracts/codex.ts):
// registration is two-step, and the contract attaches itself through
// registerProviderContract.
import type { PluginHooks } from '../plugin-hooks/index.js';
import { serveToolHooks, TOOL_HOOKS_SOCKET } from '../plugin-hooks/tool-hooks.js';
import { registerProvider } from './provider-registry.js';
import type {
  AgentProvider,
  AgentQuery,
  McpServerConfig,
  ProviderEvent,
  ProviderOptions,
  QueryInput,
} from './types.js';
import {
  type AppServer,
  type CodexConfigPlan,
  CodexSteerRejectedError,
  type CodexMemorySessionHook,
  type JsonRpcNotification,
  STALE_THREAD_RE,
  attachCodexAutoApproval,
  codexInferenceSection,
  codexMcpToolNames,
  codexPluginHookArgs,
  codexRuntimeOwnership,
  codexTone,
  initializeCodexAppServer,
  interruptCodexTurn,
  killCodexAppServer,
  spawnCodexAppServer,
  startCodexTurn,
  startOrResumeCodexThread,
  steerCodexTurn,
  writeCodexConfigToml,
} from './codex-app-server.js';
import { withMcpProfile } from './codex-plugin-hook.js';

const TURN_TIMEOUT_MS = 10 * 60 * 1000;
/** How long a turn's result waits for its steer replies before reporting. */
const STEER_REPLY_WAIT_MS = 5_000;
/** Sent to the thread of a steer whose reply never came, instead of running it again. */
const UNCONFIRMED_STEER_NOTICE =
  "This message came in while I was finishing another reply, and I couldn't confirm I got it. Please send it again.";

/**
 * A follow-up steered into the running turn. `accepted` is unset until the
 * server replies or the turn's result stops waiting for that reply.
 */
interface Steer {
  reply: Promise<void>;
  accepted?: boolean;
}

export interface CodexRuntimeDeps {
  writeCodexConfigToml: typeof writeCodexConfigToml;
  spawnCodexAppServer: typeof spawnCodexAppServer;
  attachCodexAutoApproval: typeof attachCodexAutoApproval;
  initializeCodexAppServer: typeof initializeCodexAppServer;
  startOrResumeCodexThread: typeof startOrResumeCodexThread;
  startCodexTurn: typeof startCodexTurn;
  steerCodexTurn: typeof steerCodexTurn;
  interruptCodexTurn: typeof interruptCodexTurn;
  killCodexAppServer: typeof killCodexAppServer;
  /** Override for STEER_REPLY_WAIT_MS (tests). */
  steerReplyWaitMs?: number;
}

/**
 * Structural mirror of the contract core's `ResolvedRuntimeConfiguration` —
 * what `createProvider` hands the factory after running the contract's
 * configuration resolves. Mirrored, not imported: the type lives in
 * `provider-contracts/registry.ts`, which a pre-contract core does not have.
 */
export interface CodexResolvedConfiguration {
  executionPolicy?: unknown;
  inference?: unknown;
  mcpServers?: unknown;
  tone?: unknown;
}

/**
 * The production runtime deps. Exported as one mutable object so a test can
 * swap in fakes for a provider that core constructs (createProvider gives the
 * test no constructor access); every instance built without explicit deps
 * reads through this object.
 */
export const defaultCodexRuntimeDeps: CodexRuntimeDeps = {
  writeCodexConfigToml,
  spawnCodexAppServer,
  attachCodexAutoApproval,
  initializeCodexAppServer,
  startOrResumeCodexThread,
  startCodexTurn,
  steerCodexTurn,
  interruptCodexTurn,
  killCodexAppServer,
};

function classifyError(message: string): string | undefined {
  if (/auth|api key|unauthorized|login|credential/i.test(message)) return 'auth';
  if (/quota|rate limit|insufficient|billing|credit/i.test(message)) return 'quota';
  if (/sandbox|permission|denied/i.test(message)) return 'sandbox';
  if (/thread|conversation|session/i.test(message)) return 'stale-session';
  return undefined;
}

export class CodexProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = false;

  private readonly mcpServers: Record<string, McpServerConfig>;
  private readonly inference: CodexConfigPlan['inference'];
  private readonly tone: ReturnType<typeof codexTone.toSettings>;
  private readonly runtime: CodexRuntimeDeps;
  private memorySessionHook?: CodexMemorySessionHook;
  private pluginHookArgs: string[] = [];
  private mcpToolName?: ReturnType<typeof codexMcpToolNames>;

  /**
   * `configuration` is present on a contract core: core has already run the
   * contract's inference and MCP resolves and hands the results over, so
   * they are consumed as-is. Without it (a pre-contract core) the provider
   * derives the same values itself, exactly as it always did.
   */
  constructor(
    options: ProviderOptions = {},
    runtime: CodexRuntimeDeps = defaultCodexRuntimeDeps,
    configuration?: CodexResolvedConfiguration,
  ) {
    this.runtime = runtime;
    this.tone = (configuration?.tone as typeof this.tone | undefined) ?? codexTone.toSettings(codexTone.default);
    if (configuration) {
      this.inference = configuration.inference as CodexConfigPlan['inference'];
      this.mcpServers = configuration.mcpServers as Record<string, McpServerConfig>;
    } else {
      this.mcpServers = options.mcpServers ?? {};
      // `speed` exists on ProviderOptions only from the contract core on; read
      // it structurally so this compiles against the older options type too.
      const { speed } = options as ProviderOptions & { speed?: string };
      this.inference = codexInferenceSection({ model: options.model, effort: options.effort, speed });
    }
  }

  registerMemorySessionHook(hook: CodexMemorySessionHook): void {
    this.memorySessionHook = hook;
  }

  registerPluginHooks(hooks: PluginHooks): void {
    const events = (['PreToolUse', 'PostToolUse'] as const).filter((event) => hooks.forEvent(event).length > 0);
    if (events.length > 0) {
      serveToolHooks(hooks, TOOL_HOOKS_SOCKET, async ({ fields }) => {
        const name = await this.mcpToolName?.(String(fields.tool_name));
        return name === undefined ? fields : withMcpProfile(fields, name);
      });
    }
    this.pluginHookArgs = codexPluginHookArgs(events);
  }

  isSessionInvalid(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return STALE_THREAD_RE.test(msg);
  }

  query(input: QueryInput): AgentQuery {
    if (!this.memorySessionHook) throw new Error('Codex memory session hook was not registered');
    const memorySessionHook = this.memorySessionHook;
    const pending: string[] = [input.prompt];
    let waiting: (() => void) | null = null;
    let ended = false;
    let aborted = false;
    let activeServer: AppServer | null = null;
    let activeThreadId: string | null = null;
    let activeTurnId: string | null = null;
    let wakeActiveTurn: (() => void) | null = null;
    // Follow-ups steered into the running turn are answered by its one result,
    // which reports them as `answeredInputs` so the poll loop's turn queue
    // stays in step. `accepted` is set once the server replies to the steer.
    let steers: Steer[] = [];
    let steerInFlight = false;
    // Set when a steer failed without a server rejection: nothing more is
    // steered into this turn, so its failure stays next in the turn queue.
    let steerBlocked = false;
    let onAbort: () => void = () => {};
    const abortedP = new Promise<void>((resolve) => (onAbort = resolve));

    const wake = (): void => {
      waiting?.();
      waiting = null;
    };

    const pushOrSteer = (message: string): void => {
      // Inputs stay in push order: steer only with nothing queued and no
      // steer awaiting its reply. A rejected steer runs as its own turn ahead
      // of everything queued meanwhile, all of which arrived after it.
      if (activeServer && activeThreadId && activeTurnId && pending.length === 0 && !steerInFlight && !steerBlocked) {
        steerInFlight = true;
        const steer: Steer = { reply: Promise.resolve() };
        // A reply after the result stopped waiting changes nothing: that
        // steer has already failed on its own route.
        steer.reply = this.runtime
          .steerCodexTurn(activeServer, activeThreadId, activeTurnId, message)
          .then(
            () => {
              steer.accepted ??= true;
            },
            (err: unknown) => {
              if (steer.accepted !== undefined) return;
              // Only a server rejection is known not to have reached the turn.
              // A timeout or a failed write stays unconfirmed and fails at the
              // turn's result: running it again could repeat what it asked for.
              if (!(err instanceof CodexSteerRejectedError)) {
                steerBlocked = true;
                return;
              }
              steer.accepted = false;
              pending.unshift(message);
              wake();
            },
          )
          .finally(() => {
            steerInFlight = false;
          });
        steers.push(steer);
        return;
      }
      pending.push(message);
      wake();
    };

    // An image note belongs to the turn that made the image, which the event
    // names; a sub-agent's image is noted in its own turn, so only a sub-agent
    // that can send_file delivers it. Never queued as a new turn: the runner
    // never asked for one.
    const steerImageNote = (savedPath: string, threadId: string, turnId: string): void => {
      if (!activeServer) {
        console.error(`[codex] image note dropped, query ended: ${savedPath}`);
        return;
      }
      const note = codexImageSavedNote(savedPath);
      void this.runtime.steerCodexTurn(activeServer, threadId, turnId, note).then(
        () => console.error(`[codex] image note steered: ${savedPath}`),
        (err) =>
          console.error(
            `[codex] image note dropped: ${savedPath}: ${err instanceof Error ? err.message : String(err)}`,
          ),
      );
    };

    const self = this;

    async function* gen(): AsyncGenerator<ProviderEvent> {
      // On a contract core the contract's beforeQuery has already written
      // config.toml and hooks.json for this query (see codexRuntimeOwnership);
      // this direct write is the pre-contract core's path only.
      if (!codexRuntimeOwnership.contractOwnsRuntimeFiles) {
        self.runtime.writeCodexConfigToml(self.mcpServers, memorySessionHook, self.inference);
      }
      const server = self.runtime.spawnCodexAppServer(self.pluginHookArgs);
      activeServer = server;
      self.runtime.attachCodexAutoApproval(server);

      let threadId: string | undefined = input.continuation;
      let initYielded = false;

      try {
        await self.runtime.initializeCodexAppServer(server);
        threadId = await self.runtime.startOrResumeCodexThread(server, threadId, {
          model: self.inference.model,
          ...self.tone,
          cwd: input.cwd,
          baseInstructions: input.systemContext?.instructions,
        });
        activeThreadId = threadId;
        self.mcpToolName = codexMcpToolNames(server, threadId, Object.keys(self.mcpServers));

        while (!aborted) {
          while (pending.length === 0 && !ended && !aborted) {
            await new Promise<void>((resolve) => {
              waiting = resolve;
            });
          }
          if (aborted) return;
          if (pending.length === 0 && ended) return;

          const text = pending.shift()!;
          const turnSteers: Steer[] = (steers = []);
          steerBlocked = false;
          const turnEvents = runOneTurn(
            server,
            threadId,
            text,
            self.inference.model,
            self.inference.effort,
            input.cwd,
            (turnId) => {
              activeTurnId = turnId;
            },
            () => {
              activeTurnId = null;
            },
            () => initYielded,
            () => {
              initYielded = true;
            },
            () => aborted,
            (waker) => {
              wakeActiveTurn = waker;
            },
            self.runtime.startCodexTurn,
            steerImageNote,
          );
          for await (const event of turnEvents) {
            if (event.type === 'result' && turnSteers.length > 0) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              const waited = new Promise<void>((resolve) => {
                timer = setTimeout(resolve, self.runtime.steerReplyWaitMs ?? STEER_REPLY_WAIT_MS);
              });
              await Promise.race([Promise.all(turnSteers.map((steer) => steer.reply)), abortedP, waited]);
              clearTimeout(timer);
              if (aborted) return;
              // A steer with no reply yet (at most one: one is in flight at a
              // time) may or may not have reached this turn, and running it
              // again could repeat what it asked for. It fails instead: an
              // error result of its own, which the poll loop sends to its thread.
              const unconfirmed = turnSteers.filter((steer) => steer.accepted === undefined);
              for (const steer of unconfirmed) steer.accepted = false;
              const folded = turnSteers.filter((steer) => steer.accepted).length;
              // Assigned, not typed: a core without the field compiles and ignores it.
              if (folded > 0) Object.assign(event, { answeredInputs: 1 + folded });
              yield event;
              for (let i = 0; i < unconfirmed.length; i++) {
                yield { type: 'result', text: null, isError: true, error: UNCONFIRMED_STEER_NOTICE };
              }
              continue;
            }
            yield event;
          }
        }
      } finally {
        activeTurnId = null;
        activeThreadId = null;
        activeServer = null;
        wakeActiveTurn = null;
        self.runtime.killCodexAppServer(server);
      }
    }

    return {
      push: pushOrSteer,
      end: () => {
        ended = true;
        wake();
      },
      abort: () => {
        aborted = true;
        onAbort();
        if (activeServer && activeThreadId && activeTurnId) {
          void this.runtime.interruptCodexTurn(activeServer, activeThreadId, activeTurnId).catch(() => {});
        }
        wakeActiveTurn?.();
        wake();
      },
      events: gen(),
    };
  }
}

async function* runOneTurn(
  server: AppServer,
  threadId: string,
  inputText: string,
  model: string | undefined,
  effort: string | undefined,
  cwd: string,
  setActiveTurn: (turnId: string) => void,
  clearActiveTurn: () => void,
  hasInit: () => boolean,
  markInit: () => void,
  isAborted: () => boolean,
  setAbortWaker: (waker: (() => void) | null) => void,
  startTurn: typeof startCodexTurn,
  onImageSaved: (savedPath: string, threadId: string, turnId: string) => void,
): AsyncGenerator<ProviderEvent> {
  const state: { error: Error | null } = { error: null };
  let answerText: string | null = null;
  let turnDone = false;
  let turnId: string | null = null;

  // Codex's turn summary keeps the last completed final or unphased message.
  // Deltas may be unfinished, and a later progress update can follow the answer.
  const rememberAnswer = (item: unknown): void => {
    if (!item || typeof item !== 'object') return;
    const { type, phase, text } = item as { type?: unknown; phase?: unknown; text?: unknown };
    if (
      type === 'agentMessage' &&
      (phase == null || phase === 'final_answer') &&
      typeof text === 'string' &&
      text.trim()
    ) {
      answerText = text;
    }
  };

  // A finished turn can no longer absorb steered input: codex's turn/steer
  // against a completed turn resolves as a no-op, so a follow-up routed there
  // is lost silently. Clear the active-turn marker the moment the turn ends —
  // before the generator drains and tears down in its `finally` — so
  // pushOrSteer queues any racing follow-up into a fresh turn instead.
  const finishTurn = (): void => {
    turnDone = true;
    clearActiveTurn();
  };

  const buffer: ProviderEvent[] = [];
  let waker: (() => void) | null = null;
  const kick = (): void => {
    waker?.();
    waker = null;
  };
  setAbortWaker(kick);

  const handler = (n: JsonRpcNotification): void => {
    const method = n.method;
    const params = n.params ?? {};
    buffer.push({ type: 'activity' });

    // Before the thread guard: a sub-agent's image is noted in the sub-agent's
    // own turn, which the event names; it never touches this turn.
    if (method === 'item/completed') {
      const item = params.item as { type?: string; savedPath?: string } | undefined;
      const { threadId: itemThread, turnId: itemTurn } = params as { threadId?: string; turnId?: string };
      if (item?.type === 'imageGeneration' && item.savedPath && itemThread && itemTurn) {
        onImageSaved(item.savedPath, itemThread, itemTurn);
      }
    }

    // Codex also streams every sub-agent thread it spawns on this connection.
    // Their work still counts as activity for the host's liveness check, but
    // only this thread's events may retarget, fill or end it.
    if (typeof params.threadId === 'string' && params.threadId !== threadId) {
      kick();
      return;
    }

    switch (method) {
      case 'thread/started': {
        const thread = params.thread as { id?: string } | undefined;
        if (thread?.id && !hasInit()) {
          markInit();
          buffer.push({ type: 'init', continuation: thread.id });
        }
        break;
      }
      case 'turn/started': {
        const turn = params.turn as { id?: string } | undefined;
        if (turn?.id) {
          turnId = turn.id;
          setActiveTurn(turn.id);
        }
        break;
      }
      case 'item/completed':
        rememberAnswer(params.item);
        break;
      case 'thread/status/changed': {
        const status = params.status as string | undefined;
        if (status) buffer.push({ type: 'progress', message: `status: ${status}` });
        break;
      }
      case 'error': {
        const err = params.error as { message?: string; additionalDetails?: string | null } | undefined;
        const msg = [err?.message, err?.additionalDetails].filter(Boolean).join(': ') || 'Codex turn failed';
        // willRetry: Codex retries a transient stream error itself and the
        // turn goes on, so it must not end the turn.
        if (params.willRetry === true) {
          buffer.push({ type: 'progress', message: `Codex retrying: ${msg}` });
          break;
        }
        state.error = new Error(msg);
        finishTurn();
        break;
      }
      case 'turn/completed': {
        const turn = params.turn as
          | {
              status?: unknown;
              error?: { message?: string; additionalDetails?: string | null } | null;
              items?: unknown[];
            }
          | undefined;
        if (turn?.error) {
          const msg =
            [turn.error.message, turn.error.additionalDetails].filter(Boolean).join(': ') || 'Codex turn failed';
          state.error = new Error(msg);
        } else if (turn?.status !== 'completed') {
          state.error = new Error(turn?.status === 'interrupted' ? 'Codex turn interrupted' : 'Codex turn failed');
        } else {
          // The terminal notification can omit items already seen on the stream.
          for (const item of turn.items ?? []) rememberAnswer(item);
        }
        finishTurn();
        break;
      }
      default:
        break;
    }

    kick();
  };

  server.notificationHandlers.push(handler);

  // A dead app-server can't send the notification this turn is parked on —
  // end the turn immediately with the real cause instead of the 10-min timeout.
  const onServerExit = (err: Error): void => {
    if (turnDone) return;
    state.error = err;
    finishTurn();
    kick();
  };
  server.exitHandlers.push(onServerExit);

  const timer = setTimeout(() => {
    state.error = new Error(`Turn timed out after ${TURN_TIMEOUT_MS}ms`);
    finishTurn();
    kick();
  }, TURN_TIMEOUT_MS);

  try {
    if (!hasInit()) {
      markInit();
      buffer.push({ type: 'init', continuation: threadId });
    }

    turnId = await startTurn(server, {
      threadId,
      inputText,
      model,
      effort,
      cwd,
    });
    setActiveTurn(turnId);
    if (isAborted()) return;

    while (true) {
      while (buffer.length > 0) {
        yield buffer.shift()!;
      }
      if (turnDone || isAborted()) break;
      await new Promise<void>((resolve) => {
        waker = resolve;
      });
      waker = null;
    }

    while (buffer.length > 0) yield buffer.shift()!;

    if (isAborted()) return;

    if (state.error) {
      yield {
        type: 'error',
        message: state.error.message,
        retryable: false,
        classification: classifyError(state.error.message),
      };
      throw state.error;
    }

    yield { type: 'result', text: answerText };
  } finally {
    clearTimeout(timer);
    clearActiveTurn();
    setAbortWaker(null);
    const idx = server.notificationHandlers.indexOf(handler);
    if (idx >= 0) server.notificationHandlers.splice(idx, 1);
    const exitIdx = server.exitHandlers.indexOf(onServerExit);
    if (exitIdx >= 0) server.exitHandlers.splice(exitIdx, 1);
  }
}

/**
 * Codex tells the model a generated image is already on screen, so it never
 * sends it. Steered into the same turn, this note corrects that and leaves
 * delivery to the original request: a chat ask gets the file, while a
 * save-only ask or a task that did not ask to notify anyone does not.
 */
export function codexImageSavedNote(savedPath: string): string {
  return (
    `<system>Your image generation tool saved ${savedPath}. Nobody has seen it: it is not shown automatically. ` +
    "Follow the original request's delivery instructions. If whoever asked expects to see the image, send it with send_file. " +
    'If the request only asked to save it, said not to send it, or is a task that did not ask you to notify anyone, do not send it.</system>'
  );
}

// Function-form registration only — the one shape both core generations
// accept. A contract core passes the resolved configuration as the second
// argument; a pre-contract core passes nothing there.
registerProvider(
  'codex',
  (opts, configuration?: CodexResolvedConfiguration) => new CodexProvider(opts, defaultCodexRuntimeDeps, configuration),
);
