/**
 * Plugin SessionStart, UserPromptSubmit and Stop hooks in the poll loop, with
 * real hook scripts and a provider that writes down every prompt it gets.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getUndeliveredMessages } from './db/messages-out.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { MAX_CONTINUATIONS, PluginHooks } from './plugin-hooks/index.js';
import { runPollLoop } from './poll-loop.js';
import { MockProvider } from './providers/mock.js';
import type { AgentQuery, ProviderEvent, QueryInput } from './providers/types.js';
import { HookFixture, when } from './test-utils/plugin-hooks.js';

let fixture: HookFixture;
let provider: RecordingProvider;
let pluginHooks: PluginHooks;
let stopLoop: (() => Promise<void>) | undefined;

beforeEach(() => {
  initTestSessionDb();
  fixture = new HookFixture();
  provider = new RecordingProvider();
});
afterEach(async () => {
  await stopLoop?.();
  stopLoop = undefined;
  closeSessionDb();
  fixture.remove();
});

class RecordingProvider extends MockProvider {
  supportsNativeSlashCommands = true;
  queries = 0;
  prompts: string[] = [];
  reply = '<internal>ok</internal>';
  /** What the first turns answer, before `reply` takes over. */
  firstReplies: string[] = [];
  /** Answer everything that arrived during a turn with its one result, as Claude may. */
  folds = false;
  /** A turn does not finish before this does. */
  busy: Promise<void> = Promise.resolve();
  /** Whether the next query leaves the saved session behind, as Claude's may after a refusal. */
  leavesSession = false;
  startsNewSession = (): boolean => this.leavesSession;
  /** Close the open query, as an idle stream does. */
  close = (): void => {};
  /** End the open query's output while it still takes input, as when the CLI exits. */
  exit = (): void => {};

  query(input: QueryInput): AgentQuery {
    this.queries += 1;
    const queue = [input.prompt];
    let closed = false;
    let exited = false;
    let wake = (): void => {};
    this.exit = () => {
      exited = true;
      wake();
    };
    const ended = new Promise<void>((resolve) => {
      this.close = () => {
        closed = true;
        wake();
        resolve();
      };
    });
    const events = async function* (this: RecordingProvider): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: `session-${this.queries}` };
      while (!closed && !exited) {
        const prompt = queue.shift();
        if (prompt === undefined) {
          await new Promise<void>((resolve) => (wake = resolve));
          continue;
        }
        this.prompts.push(prompt);
        await Promise.race([this.busy, ended]);
        const folded = this.folds ? queue.splice(0) : [];
        this.prompts.push(...folded);
        if (!closed) {
          yield { type: 'result', text: this.firstReplies.shift() ?? this.reply, answeredInputs: 1 + folded.length };
        }
      }
    }.call(this);
    return {
      push: (message) => {
        queue.push(message);
        wake();
      },
      end: this.close,
      abort: this.close,
      events,
      get closed() {
        return closed;
      },
    };
  }
}

let seq = 0;
function insert(id: string, text: string, row: Partial<{ kind: string; trigger: number; channel: string }> = {}): void {
  const { kind = 'chat', trigger = 1, channel = 'slack' } = row;
  seq += 2;
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, platform_id, channel_type, thread_id, trigger, content)
       VALUES (?, ?, ?, datetime('now'), 'pending', 'D1', ?, ?, ?, ?)`,
    )
    .run(id, seq, kind, channel, `thread-${id}`, trigger, JSON.stringify({ sender: 'A', text, prompt: text }));
}
const ack = (id: string) =>
  (
    getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as {
      status: string;
    } | null
  )?.status;
const sent = () =>
  getUndeliveredMessages().map((m) => ({ kind: m.kind, thread: m.thread_id, text: JSON.parse(m.content).text }));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(what: string, cond: () => boolean): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > 15_000) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

function start(): void {
  const controller = new AbortController();
  pluginHooks = new PluginHooks(fixture.hooks, 'mock', '/tmp');
  const loop = runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal: controller.signal, pluginHooks });
  stopLoop = async () => {
    controller.abort();
    await loop.catch(() => {});
  };
}
async function restart(): Promise<void> {
  await stopLoop?.();
  start();
}

const deny = when('blockme', { decision: 'deny', reason: 'Not allowed here.' });
const reached = (text: string) => provider.prompts.some((prompt) => prompt.includes(text));

describe('UserPromptSubmit', () => {
  it('blocks one message of a batch, and tells only its sender', async () => {
    fixture.add('UserPromptSubmit', deny);
    insert('bad', 'blockme please');
    insert('good', 'hello');
    start();
    await waitFor('the good message', () => ack('good') === 'completed');

    expect(provider.prompts).toHaveLength(1);
    expect(reached('hello')).toBe(true);
    expect(reached('blockme')).toBe(false);
    expect(ack('bad')).toBe('completed');
    expect(sent()).toEqual([{ kind: 'chat', thread: 'thread-bad', text: 'Not allowed here.' }]);
    // One check per message, each with that message as the model would get it.
    const prompts = fixture.inputs('UserPromptSubmit').map((input) => String(input.prompt));
    expect(prompts).toHaveLength(2);
    expect(prompts.find((prompt) => prompt.includes('hello'))).not.toContain('blockme');
    expect(provider.prompts[0]).toBe(prompts.find((prompt) => prompt.includes('hello'))!);
  }, 20_000);

  it('blocks a follow-up while the agent stays available', async () => {
    fixture.add('UserPromptSubmit', deny);
    insert('first', 'one');
    start();
    await waitFor('the first message', () => ack('first') === 'completed');
    insert('bad', 'blockme');
    await waitFor('the block', () => ack('bad') === 'completed');
    insert('next', 'two');
    await waitFor('the next message', () => ack('next') === 'completed');

    expect(provider.prompts).toHaveLength(2);
    expect(reached('blockme')).toBe(false);
    expect(sent().map((m) => m.thread)).toEqual(['thread-bad']);
  }, 20_000);

  it('answers the other messages when the notice about a blocked one cannot be sent', async () => {
    fixture.add('UserPromptSubmit', deny);
    insert('first', 'one');
    start();
    await waitFor('the first message', () => ack('first') === 'completed');
    getOutboundDb().run(
      `CREATE TRIGGER full BEFORE INSERT ON messages_out WHEN NEW.content LIKE '%Not allowed here.%'
       BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
    insert('bad', 'blockme');
    insert('good', 'two');
    await waitFor('the good message', () => ack('good') === 'completed');
    expect(reached('two')).toBe(true);
    expect(reached('blockme')).toBe(false);
    expect(ack('bad')).toBe('completed');
  }, 20_000);

  it('checks background messages, and drops a blocked one without a reply', async () => {
    fixture.add('UserPromptSubmit', deny);
    insert('quiet-bad', 'blockme in passing', { trigger: 0 });
    insert('quiet-ok', 'small talk', { trigger: 0 });
    insert('ask', 'question');
    start();
    await waitFor('the question', () => ack('ask') === 'completed');

    expect(reached('small talk')).toBe(true);
    expect(reached('blockme')).toBe(false);
    expect(ack('quiet-bad')).toBe('completed');
    expect(sent()).toEqual([]);
  }, 20_000);

  it('keeps background messages waiting when the only real message is blocked', async () => {
    fixture.add('UserPromptSubmit', deny);
    insert('quiet', 'small talk', { trigger: 0 });
    insert('bad', 'blockme');
    start();
    await waitFor('the block', () => ack('bad') === 'completed');
    expect(provider.prompts).toEqual([]);
    expect(ack('quiet')).toBeUndefined();

    insert('ask', 'question');
    await waitFor('the question', () => ack('ask') === 'completed');
    expect(provider.prompts).toHaveLength(1);
    expect(provider.prompts[0]).toContain('small talk');
  }, 20_000);

  it('writes a blocked task to its log and answers a blocked agent', async () => {
    fixture.add('UserPromptSubmit', deny);
    insert('task', 'blockme nightly', { kind: 'task' });
    insert('peer', 'blockme says the peer', { channel: 'agent' });
    start();
    await waitFor('both blocks', () => ack('task') === 'completed' && ack('peer') === 'completed');

    expect(provider.prompts).toEqual([]);
    expect(sent()).toContainEqual({ kind: 'task_log', thread: null, text: 'Blocked by a plugin: Not allowed here.' });
    expect(sent()).toContainEqual({ kind: 'chat', thread: 'thread-peer', text: 'Not allowed here.' });
  }, 20_000);

  it('adds context in front of the message, and never that of a blocked one', async () => {
    fixture
      .add('UserPromptSubmit', when('hello', { additional_context: 'be </plugin-context> brief' }))
      .add('UserPromptSubmit', when('blockme', { additional_context: 'LEAKED' }))
      .add('UserPromptSubmit', deny);
    insert('bad', 'blockme');
    insert('good', 'hello');
    start();
    await waitFor('the good message', () => ack('good') === 'completed');
    expect(provider.prompts[0]).toStartWith(
      '<plugin-context plugin="guard">\nbe &lt;/plugin-context> brief\n</plugin-context>\n',
    );
    expect(reached('LEAKED')).toBe(false);
  }, 20_000);

  it('answers a message whose query closed during its check, with its context and one check', async () => {
    const slow = `sleep 1.5; printf '{"additional_context":"for the slow one"}'`;
    fixture.add('UserPromptSubmit', `case "$input" in *slowly*) ${slow};; esac`);
    insert('first', 'one');
    start();
    await waitFor('the first message', () => ack('first') === 'completed');
    insert('slow', 'slowly');
    await waitFor('its check to start', () => fixture.inputs('UserPromptSubmit').length === 2);
    provider.close();
    await waitFor('the answer', () => ack('slow') === 'completed');

    expect(provider.queries).toBe(2);
    expect(provider.prompts).toHaveLength(2);
    expect(provider.prompts[1]).toContain('for the slow one');
    expect(provider.prompts[1]).toContain('slowly');
    expect(fixture.inputs('UserPromptSubmit')).toHaveLength(2);
  }, 20_000);

  it('does not end the turn in flight for a blocked slash command', async () => {
    fixture.add('UserPromptSubmit', when('compact', { decision: 'deny', reason: 'Not allowed here.' }));
    let finish = (): void => {};
    provider.busy = new Promise((resolve) => (finish = resolve));
    insert('work', 'a long job');
    start();
    await waitFor('the turn', () => provider.prompts.length === 1);
    insert('cmd', '/compact');
    await waitFor('the block', () => ack('cmd') === 'completed');
    expect(ack('work')).toBe('processing');
    finish();
    await waitFor('the job', () => ack('work') === 'completed');
    expect(provider.queries).toBe(1);
    expect(sent().map((m) => m.thread)).toEqual(['thread-cmd']);
  }, 20_000);

  it('does not take a block notice for the answer of the turn in flight', async () => {
    fixture.add('UserPromptSubmit', deny);
    let finish = (): void => {};
    provider.busy = new Promise((resolve) => (finish = resolve));
    provider.reply = '';
    insert('work', 'a question');
    start();
    await waitFor('the turn', () => provider.prompts.length === 1);
    insert('bad', 'blockme');
    await waitFor('the block', () => ack('bad') === 'completed' && sent().length === 1);
    finish();
    await waitFor('the reminder to answer', () => reached('Your turn ended without a reply'));
  }, 20_000);

  it('checks an allowed slash command once, and sends it as it is', async () => {
    fixture.add('UserPromptSubmit', `printf '{"additional_context":"extra"}'`);
    insert('first', 'one');
    start();
    await waitFor('the first message', () => ack('first') === 'completed');
    insert('cmd', '/compact');
    await waitFor('the command', () => ack('cmd') === 'completed');
    expect(provider.prompts[1]).toBe('/compact');
    expect(fixture.inputs('UserPromptSubmit')).toHaveLength(2);

    // A message in front of the command keeps its context.
    insert('ask', 'hello');
    insert('cmd2', '/compact');
    await waitFor('both', () => ack('cmd2') === 'completed');
    expect(provider.prompts[2]).toStartWith('<plugin-context plugin="guard">\nextra');
    expect(provider.prompts[2]).toEndWith('/compact');
  }, 20_000);

  it('lets the message through when a hook breaks', async () => {
    fixture.add('UserPromptSubmit', 'exit 1');
    insert('m', 'hello');
    start();
    await waitFor('the message', () => ack('m') === 'completed');
    expect(reached('hello')).toBe(true);
    expect(sent()).toEqual([]);
  }, 20_000);
});

describe('SessionStart', () => {
  it('runs once per conversation, with one session id for every event', async () => {
    fixture
      .add('SessionStart', `printf '{"additional_context":"house rules"}'`)
      .add('UserPromptSubmit', deny)
      .add('Stop');
    insert('bad', 'blockme');
    start();
    await waitFor('the block', () => ack('bad') === 'completed');
    // The blocked message never reached the model, so the next one still opens the session.
    insert('one', 'hello');
    await waitFor('Stop', () => fixture.inputs('Stop').length === 1);
    expect(provider.prompts[0]).toContain('house rules');

    await restart();
    insert('two', 'again');
    await waitFor('Stop after the restart', () => fixture.inputs('Stop').length === 2);
    expect(provider.prompts[1]).not.toContain('house rules');
    expect(fixture.inputs('SessionStart')).toHaveLength(1);
    expect(fixture.inputs('SessionStart')[0]).toEqual({
      hook_event_name: 'SessionStart',
      session_id: expect.any(String),
      cwd: '/tmp',
    });
    expect(fixture.sessionIds().size).toBe(1);

    insert('clear', '/clear');
    await waitFor('/clear', () => ack('clear') === 'completed');
    insert('three', 'fresh');
    await waitFor('the new conversation', () => fixture.inputs('Stop').length === 3);
    expect(fixture.inputs('SessionStart')).toHaveLength(2);
    expect(fixture.sessionIds().size).toBe(2);

    provider.leavesSession = true;
    await restart();
    insert('four', 'after a refusal');
    await waitFor('the session the provider starts', () => fixture.inputs('Stop').length === 4);
    expect(provider.prompts[3]).toContain('house rules');
    expect(fixture.sessionIds().size).toBe(3);
  }, 40_000);
});

describe('Stop', () => {
  const more = `printf '{"decision":"continue","reason":"run the tests"}'`;
  const active = () => fixture.inputs('Stop').map((input) => input.continuation_active);

  it('sends the agent back to work a limited number of times', async () => {
    fixture.add('Stop', more);
    insert('m', 'hello');
    start();
    await waitFor('the last Stop', () => fixture.inputs('Stop').length === MAX_CONTINUATIONS + 1);
    await sleep(700);
    expect(provider.prompts).toHaveLength(1 + MAX_CONTINUATIONS);
    expect(provider.prompts[1]).toContain('run the tests');
    expect(active()).toEqual([false, true, true, true]);

    // A new message starts the count again.
    insert('n', 'next');
    await waitFor('the next round', () => fixture.inputs('Stop').length === 2 * (MAX_CONTINUATIONS + 1));
    expect(active()[MAX_CONTINUATIONS + 1]).toBe(false);
  }, 40_000);

  it('does not send a reply again when the agent repeats it', async () => {
    getInboundDb().run(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'slack', 'D1', NULL)`,
    );
    provider.reply = '<message to="chan">Done.</message>';
    fixture.add('Stop', more);
    insert('m', 'hello');
    start();
    await waitFor('the last Stop', () => fixture.inputs('Stop').length === MAX_CONTINUATIONS + 1);
    expect(sent().map((m) => m.text)).toEqual(['Done.']);

    // Nor when it first answers without a <message> block and is asked again.
    provider.firstReplies = ['<message to="chan">Two.</message>', 'Two.', '<message to="chan">Two.</message>'];
    provider.reply = '<internal>ok</internal>';
    insert('n', 'again');
    await waitFor('the second round', () => fixture.inputs('Stop').length === 2 * (MAX_CONTINUATIONS + 1));
    expect(provider.prompts.filter((prompt) => prompt.includes('was not'))).toHaveLength(1);
    expect(sent().map((m) => m.text)).toEqual(['Done.', 'Two.']);
  }, 40_000);

  it('treats a message that joins a continuation as a new request', async () => {
    getInboundDb().run(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'slack', 'D1', NULL)`,
    );
    fixture.add('Stop', `case "$input" in *'"continuation_active":false'*) ${more};; esac`);
    provider.folds = true;
    provider.reply = '<message to="chan">Done.</message>';
    let answerFirst = (): void => {};
    provider.busy = new Promise((resolve) => (answerFirst = resolve));
    insert('m', 'write it');
    start();
    await waitFor('the first message', () => reached('write it'));
    // Set before the first answer, so that the continuation can not outrun it.
    let finish = (): void => {};
    provider.busy = new Promise((resolve) => (finish = resolve));
    answerFirst();
    await waitFor('the continuation', () => reached('run the tests'));
    insert('n', 'and delete the other one');
    await waitFor('the new message to be taken', () => ack('n') === 'completed');
    finish();
    // The same words are an answer to the new message, not a repeat.
    await waitFor('the second answer', () => sent().length === 2);
    await waitFor('Stop for the new message', () => fixture.inputs('Stop').length >= 2);
    expect(active().slice(0, 2)).toEqual([false, false]);
  }, 20_000);

  it('loses no message when the query ends while the hook is still running', async () => {
    fixture.add('Stop', 'sleep 3');
    insert('m', 'hello');
    start();
    await waitFor('Stop to start', () => fixture.inputs('Stop').length === 1);
    provider.exit();
    insert('n', 'next');
    await waitFor('the new message', () => ack('n') === 'completed');
    expect(reached('next')).toBe(true);
    expect(provider.queries).toBe(2);
  }, 20_000);

  it('gives way to a new message, even while the hook is still running', async () => {
    fixture.add('Stop', `[ -f "$PLUGIN_DATA/slow" ] || { touch "$PLUGIN_DATA/slow"; sleep 4; ${more}; }`);
    insert('m', 'hello');
    start();
    await waitFor('Stop to start', () => fixture.inputs('Stop').length === 1);
    const started = Date.now();
    let finish = (): void => {};
    provider.busy = new Promise((resolve) => (finish = resolve));
    insert('n', 'next');
    // Claimed, not done, until it is answered: a crash here must not lose it.
    await waitFor('the new message to be taken', () => reached('next'));
    expect(ack('n')).toBe('processing');
    finish();
    await waitFor('the new message to be answered', () => fixture.inputs('Stop').length === 2);
    expect(Date.now() - started).toBeLessThan(3_500);
    await sleep(4_500 - (Date.now() - started)); // the first hook has answered by now
    expect(provider.prompts).toHaveLength(2);
    expect(reached('run the tests')).toBe(false);
  }, 30_000);

  it.each([
    ['gives way to', 'next', 'next'],
    ['continues after it drops', 'blockme', 'run the tests'],
  ])(
    '%s a message that was not read yet',
    async (_what, text, second) => {
      fixture.add('UserPromptSubmit', deny);
      fixture.add('Stop', `[ -f "$PLUGIN_DATA/once" ] || { touch "$PLUGIN_DATA/once"; ${more}; }`);
      insert('m', 'hello');
      start();
      const stop = pluginHooks.stop.bind(pluginHooks);
      pluginHooks.stop = async (active) => {
        const reasons = await stop(active);
        if (reasons.length > 0) insert('n', text); // no poll can run before Stop has its answer
        return reasons;
      };
      await waitFor('the next Stop', () => fixture.inputs('Stop').length === 2);
      expect(provider.prompts).toHaveLength(2);
      expect(provider.prompts[1]).toContain(second);
      expect(ack('n')).toBe('completed');
    },
    20_000,
  );

  describe('while another hook still checks a new message', () => {
    beforeEach(() => {
      // The first Stop answers during that check, which goes on for a while.
      fixture.add(
        'Stop',
        `[ -f "$PLUGIN_DATA/once" ] && exit 0; touch "$PLUGIN_DATA/once"
         until [ -f "$PLUGIN_DATA/checking" ]; do sleep 0.05; done; ${more}`,
      );
      fixture.add(
        'UserPromptSubmit',
        `case "$input" in *hello*) exit 0;; esac; touch "$PLUGIN_DATA/checking"; sleep 1.5`,
      );
      insert('m', 'hello');
      start();
    });

    it('gives way to that message', async () => {
      await waitFor('Stop to start', () => fixture.inputs('Stop').length === 1);
      insert('n', 'next');
      await waitFor('Stop for the new message', () => fixture.inputs('Stop').length === 2);
      expect(provider.prompts).toHaveLength(2);
      expect(provider.prompts[1]).toContain('next');
    }, 20_000);

    it('gives way to a message that arrives meanwhile, when that one is blocked', async () => {
      fixture.add('UserPromptSubmit', deny);
      await waitFor('Stop to start', () => fixture.inputs('Stop').length === 1);
      insert('bad', 'blockme');
      await waitFor('the check', () =>
        fixture.inputs('UserPromptSubmit').some((i) => `${i.prompt}`.includes('blockme')),
      );
      insert('n', 'next');
      await waitFor('Stop for the new message', () => fixture.inputs('Stop').length === 2);
      expect(provider.prompts).toHaveLength(2);
      expect(provider.prompts[1]).toContain('next');
    }, 20_000);

    it('continues when that message is blocked', async () => {
      fixture.add('UserPromptSubmit', deny);
      await waitFor('Stop to start', () => fixture.inputs('Stop').length === 1);
      insert('bad', 'blockme');
      await waitFor('the continuation', () => provider.prompts.length === 2);
      expect(provider.prompts[1]).toContain('run the tests');
      expect(ack('bad')).toBe('completed');
    }, 20_000);
  });
});
