import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-cli-tasks',
    GROUPS_DIR: '/tmp/nanoclaw-test-cli-tasks/groups',
    TIMEZONE: 'UTC',
  };
});

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

const TEST_DIR = '/tmp/nanoclaw-test-cli-tasks';

import { initTestDb, closeDb, runMigrations, createAgentGroup } from '../../db/index.js';
import { registerSessionTimezoneResolver } from '../../container-config.js';
import { ensureContainerConfig, updateContainerConfigScalars } from '../../db/container-configs.js';
import {
  createSession,
  findSessionByAgentGroup,
  getSession,
  getSessionsByAgentGroup,
  taskThreadId,
  updateSession,
} from '../../db/sessions.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import { countDueMessages } from '../../mailbox/sqlite/session-db.js';
import { initSessionFolder, sessionDir, withMailboxSession } from '../../session-manager.js';
import { inboundDbPath, outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { dispatch } from '../dispatch.js';
import { formatTasksTable } from '../format-tasks.js';
import type { CallerContext } from '../frame.js';
import { getAgentMailbox } from '../../mailbox/index.js';
import { SUPERSEDED_TASK_CONTENT } from '../../mailbox/sqlite/tasks.js';
import { handleRecurrence } from '../../modules/scheduling/recurrence.js';
import { nextCronRun } from '../../modules/scheduling/create.js';
import './tasks.js';
import '../commands/index.js'; // registers tasks-help for the help-topic test

function now(): string {
  return new Date().toISOString();
}

async function createGroup(id: string): Promise<void> {
  await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: now() });
}

async function createChatSession(group: string, id: string): Promise<void> {
  await createSession({
    id,
    agent_group_id: group,
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: now(),
  });
  initSessionFolder(group, id);
}

function agentCtx(group = 'ag-1', session = 'chat-1'): Extract<CallerContext, { caller: 'agent' }> {
  return { caller: 'agent', agentGroupId: group, sessionId: session, messagingGroupId: 'mg-1' };
}

describe('tasks CLI resource', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    const db = await initTestDb();
    await runMigrations(db);
    await createGroup('ag-1');
    await createGroup('ag-2');
    await createChatSession('ag-1', 'chat-1');
    await createChatSession('ag-2', 'chat-2');
  });

  afterEach(async () => {
    registerSessionTimezoneResolver(null);
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('create writes the task into the group system session, not the caller chat session', async () => {
    const resp = await dispatch(
      {
        id: 'req-1',
        command: 'tasks-create',
        args: { prompt: 'send a briefing', process_after: '2026-01-15T09:00:00Z' },
      },
      agentCtx(),
    );

    expect(resp.ok).toBe(true);
    if (!resp.ok) return;
    const created = resp.data as { series_id: string; session_id: string; status: string };
    expect(created.status).toBe('pending');
    expect(created.session_id).not.toBe('chat-1');

    // The task lands in its own isolated per-series session, not the chat session.
    const sessions = await getSessionsByAgentGroup('ag-1');
    const taskSession = sessions.find((s) => s.id === created.session_id);
    expect(taskSession?.thread_id).toBe(taskThreadId(created.series_id));

    const chatDb = new Database(inboundDbPath('ag-1', 'chat-1'), { readonly: true });
    expect(chatDb.prepare("SELECT COUNT(*) AS count FROM messages_in WHERE kind = 'task'").get()).toEqual({
      count: 0,
    });
    chatDb.close();

    const systemDb = new Database(inboundDbPath('ag-1', created.session_id), { readonly: true });
    const row = systemDb.prepare("SELECT content FROM messages_in WHERE kind = 'task'").get() as { content: string };
    const content = JSON.parse(row.content);
    expect(content).toMatchObject({ originSessionId: 'chat-1' });
    expect(content).not.toHaveProperty('scheduleTimezone');
    expect(content.prompt).toBe('send a briefing');
    systemDb.close();
  });

  const task = (verb: string, args: Record<string, unknown>) =>
    dispatch({ id: verb, command: `tasks-${verb}`, args }, { ...agentCtx(), threadId: 'thread-1' });

  it('pins the requesting session clock across edits and recurring runs', async () => {
    const resolver = vi.fn(async () => ({ timezone: 'Asia/Tokyo', source: 'session' as const }));
    registerSessionTimezoneResolver(resolver);
    const created = await task('create', { prompt: 'digest', recurrence: '0 9 * * *' });
    expect(resolver).toHaveBeenCalledWith({
      agentGroupId: 'ag-1',
      sessionId: 'chat-1',
      threadId: 'thread-1',
      messagingGroupId: 'mg-1',
    });
    expect(created).toMatchObject({
      ok: true,
      data: { timezone: 'Asia/Tokyo', process_after: expect.stringContaining('T00:00:00') },
    });
    if (!created.ok) return;
    const { series_id: id, session_id } = created.data as { series_id: string; session_id: string };
    registerSessionTimezoneResolver(async () => ({ timezone: null, source: 'unknown' }));
    const updated = await task('update', { id, process_after: '2099-01-01T09:00', prompt: 'brief' });
    expect(updated).toMatchObject({
      ok: true,
      data: { timezone: 'Asia/Tokyo', next_run_local: expect.stringContaining('9:00') },
    });
    expect(await task('get', { id })).toMatchObject({ data: { process_after: '2099-01-01T00:00:00.000Z' } });

    const db = new Database(inboundDbPath('ag-1', session_id));
    db.prepare("UPDATE messages_in SET status = 'completed' WHERE id = ?").run(id);
    db.close();
    const session = (await getSession(session_id))!;
    await withMailboxSession('ag-1', session_id, (mailbox) => handleRecurrence(mailbox, session));
    expect(await task('list', {})).toMatchObject({
      human: expect.stringMatching(/9:00.*Asia\/Tokyo/),
      data: [
        {
          timezone: 'Asia/Tokyo',
          prompt: 'brief',
          next_run: expect.stringContaining('T00:00:00'),
          next_run_local: expect.stringContaining('9:00'),
        },
      ],
    });
  });

  it('keeps the group clock when a form repeats the same cron and pins the session when the cron changes', async () => {
    const recurrence = '0 9 * * *';
    const created = await task('create', { prompt: 'digest', recurrence });
    expect(created).toMatchObject({
      ok: true,
      data: { timezone: 'UTC', process_after: expect.stringContaining('T09:00:00') },
    });
    if (!created.ok) return;
    const { series_id: id, process_after } = created.data as { series_id: string; process_after: string };
    registerSessionTimezoneResolver(async () => ({ timezone: 'Asia/Tokyo', source: 'session' }));
    expect(await task('update', { id, prompt: 'edited', recurrence })).toMatchObject({ ok: true });
    expect(await task('get', { id })).toMatchObject({ data: { prompt: 'edited', timezone: 'UTC', process_after } });
    expect(await task('update', { id, recurrence: '0 10 * * *' })).toMatchObject({ ok: true });
    expect(await task('get', { id })).toMatchObject({
      data: {
        timezone: 'Asia/Tokyo',
        process_after: expect.stringContaining('T01:00:00'),
        next_run_local: expect.stringContaining('10:00'),
      },
    });
  });

  it.each([
    ['america/new_york', 'America/New_York', /T1[34]:00:00/],
    ['+02:00', '+02:00', /T07:00:00/],
  ] as const)('displays and re-arms a saved 9am task in %s', async (saved, timezone, utcTime) => {
    const created = await task('create', { prompt: 'digest', recurrence: '0 9 * * *' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { series_id: id, session_id } = created.data as { series_id: string; session_id: string };
    const db = new Database(inboundDbPath('ag-1', session_id));
    db.prepare(
      "UPDATE messages_in SET content = json_set(content, '$.scheduleTimezone', ?), status = 'completed' WHERE id = ?",
    ).run(saved, id);
    db.close();
    const session = (await getSession(session_id))!;
    await withMailboxSession('ag-1', session_id, (mailbox) => handleRecurrence(mailbox, session));
    expect(await task('list', {})).toMatchObject({
      data: [{ timezone, next_run: expect.stringMatching(utcTime), next_run_local: expect.stringContaining('9:00') }],
    });
  });

  it('moves the next run for a timezone or cron change and respects an explicit time', async () => {
    registerSessionTimezoneResolver(async () => ({ timezone: null, source: 'unknown' }));
    const created = await task('create', { prompt: 'digest', recurrence: '0 9 * * *', timezone: 'UTC' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = (created.data as { series_id: string }).series_id;
    expect(await task('update', { id, timezone: 'Asia/Kolkata' })).toMatchObject({
      ok: true,
      data: { timezone: 'Asia/Kolkata', next_run_local: expect.stringContaining('9:00') },
    });
    expect(await task('get', { id })).toMatchObject({ data: { process_after: expect.stringContaining('T03:30:00') } });
    expect(await task('update', { id, recurrence: '0 10 * * *' })).toMatchObject({ ok: true });
    expect(await task('get', { id })).toMatchObject({
      data: { recurrence: '0 10 * * *', process_after: expect.stringContaining('T04:30:00') },
    });
    await task('update', { id, timezone: 'Asia/Tokyo', process_after: '2099-01-02T11:00' });
    expect(await task('get', { id })).toMatchObject({
      data: { timezone: 'Asia/Tokyo', process_after: '2099-01-02T02:00:00.000Z', recurrence: '0 10 * * *' },
    });
  });

  it.each(['Asia/Istanbul', 'America/Montreal', 'EST5EDT'])(
    'keeps the next run when an update repeats the saved alias %s',
    async (timezone) => {
      const process_after = '2030-06-01T09:00:00.000Z';
      const args = { prompt: 'digest', recurrence: '0 9 * * *', process_after, timezone };
      const created = await task('create', args);
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const { series_id: id, timezone: saved } = created.data as { series_id: string; timezone: string };
      expect(await task('update', { id, timezone })).toMatchObject({ ok: true, data: { timezone: saved } });
      expect(await task('get', { id })).toMatchObject({ data: { timezone: saved, process_after } });
    },
  );

  it.each([
    ['America/Fort_Wayne', 'America/Indianapolis'],
    ['US/Eastern', 'America/New_York'],
    ['Etc/UTC', 'UTC'],
  ])('keeps the next run when the group clock %s is pinned as %s', async (saved, timezone) => {
    await ensureContainerConfig('ag-1');
    await updateContainerConfigScalars('ag-1', { timezone: saved });
    const process_after = '2030-06-01T09:17:00.000Z';
    const created = await task('create', { prompt: 'digest', recurrence: '0 9 * * *', process_after });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { series_id: id } = created.data as { series_id: string };
    expect(await task('update', { id, timezone })).toMatchObject({ ok: true, data: { timezone } });
    expect(await task('get', { id })).toMatchObject({ data: { timezone, process_after } });
  });

  it('resolves a one-off edit outside the mailbox and leaves the recurring series on the group clock', async () => {
    const created = await task('create', { prompt: 'digest', recurrence: '0 9 * * *' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { series_id: id, session_id } = created.data as { series_id: string; session_id: string };
    registerSessionTimezoneResolver(async () => {
      // Re-entering this mailbox would throw if the update still held it.
      await withMailboxSession('ag-1', session_id, (db) => db.getTask(id));
      return { timezone: 'Asia/Tokyo', source: 'session' };
    });
    expect(await task('update', { id, process_after: '2099-01-01T09:00' })).toMatchObject({
      ok: true,
      data: { timezone: 'UTC', next_run_local: expect.stringContaining('12:00') },
    });
    expect(await task('get', { id })).toMatchObject({
      data: { timezone: 'UTC', process_after: '2099-01-01T00:00:00.000Z', recurrence: '0 9 * * *' },
    });
  });

  it('keeps group defaults live but pins the session when changing the recurrence', async () => {
    await ensureContainerConfig('ag-1');
    const args = { prompt: 'ping', process_after: '2099-01-01T09:00' };
    const created = await task('create', args);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = (created.data as { series_id: string }).series_id;
    await updateContainerConfigScalars('ag-1', { timezone: 'Asia/Tokyo' });
    expect(await task('get', { id })).toMatchObject({ data: { timezone: 'Asia/Tokyo' } });
    registerSessionTimezoneResolver(async () => ({ timezone: 'Asia/Tokyo', source: 'session' }));
    await task('update', { id, recurrence: '0 9 * * *', process_after: args.process_after });
    await updateContainerConfigScalars('ag-1', { timezone: 'UTC' });
    expect(await task('get', { id })).toMatchObject({
      data: { timezone: 'Asia/Tokyo', process_after: '2099-01-01T00:00:00.000Z' },
    });
  });

  it('requires a timezone for wall-clock schedules in unknown sessions, but permits absolute instants', async () => {
    registerSessionTimezoneResolver(async () => ({ timezone: null, source: 'unknown' }));
    const prompt = 'ping';
    const process_after = '2099-01-01T09:00';
    const refused = { ok: false, error: { message: expect.stringContaining('Ask the user for their timezone first') } };
    expect(await task('create', { prompt, process_after })).toMatchObject(refused);
    expect(await task('create', { prompt, recurrence: '0 9 * * *', process_after: process_after + 'Z' })).toMatchObject(
      refused,
    );
    expect(await task('create', { prompt, process_after: process_after + 'Z' })).toMatchObject({ ok: true });
    const created = await task('create', { prompt, process_after: process_after + '+02:00' });
    expect(created).toMatchObject({ ok: true, data: { process_after: '2099-01-01T07:00:00.000Z' } });
    if (!created.ok) return;
    const id = (created.data as { series_id: string }).series_id;
    expect(await task('update', { id, process_after })).toMatchObject(refused);
    const invalid = { ok: false, error: { message: expect.stringContaining('IANA') } };
    expect(await task('create', { prompt, process_after, timezone: 'Bad/Zone' })).toMatchObject(invalid);
    expect(await task('create', { prompt, process_after, timezone: 'asia/jerusalem' })).toMatchObject(invalid);
    expect(await task('create', { prompt, process_after, timezone: 'asia/kolkata' })).toMatchObject(invalid);
    expect(await task('update', { id, timezone: 'America/New_york' })).toMatchObject(invalid);
    expect(await task('update', { id, timezone: '+02:00' })).toMatchObject(invalid);
    expect(await task('update', { id, timezone: 'Asia/Tokyo' })).toMatchObject({ ok: true });
    expect(await task('get', { id })).toMatchObject({
      data: { timezone: 'Asia/Tokyo', process_after: '2099-01-01T07:00:00.000Z' },
    });
  });

  it('tasks-list attaches a server-rendered human table (so the container agent gets it too)', async () => {
    await dispatch(
      {
        id: 'c',
        command: 'tasks-create',
        args: { prompt: 'x', name: 'briefing', process_after: '2999-01-01T00:00:00Z' },
      },
      agentCtx(),
    );
    const resp = await dispatch({ id: 'l', command: 'tasks-list', args: {} }, agentCtx());
    expect(resp.ok).toBe(true);
    if (!resp.ok) return;
    // Red-on-delete guard for the dispatch wiring: the host renders format-tasks
    // once and ships it as `human`, so the Bun container prints the aligned
    // table instead of a raw column dump (it cannot import the host formatter).
    expect(resp.human).toBeDefined();
    expect(resp.human).toMatch(/SERIES\s+SCHEDULE\s+RUNS\s+FAILED\s+LAST RUN\s+NEXT RUN/);
    expect(resp.human).toContain('briefing-');
  });

  it('list/get do not provision a missing task mailbox', async () => {
    const missingSession = 'missing-task-mailbox';
    await createSession({
      id: missingSession,
      agent_group_id: 'ag-1',
      messaging_group_id: null,
      thread_id: taskThreadId('missing-series'),
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
    const missingDir = sessionDir('ag-1', missingSession);
    expect(fs.existsSync(missingDir)).toBe(false);

    const list = await dispatch({ id: 'missing-list', command: 'tasks-list', args: {} }, agentCtx());
    expect(list.ok).toBe(true);
    if (list.ok) expect(list.data).toEqual([]);

    const get = await dispatch({ id: 'missing-get', command: 'tasks-get', args: { id: 'missing-series' } }, agentCtx());
    expect(get.ok).toBe(false);
    expect(fs.existsSync(missingDir)).toBe(false);
  });

  it('recurrence more frequent than 4x/day is refused with the quota warning', async () => {
    const resp = await dispatch(
      { id: 'c', command: 'tasks-create', args: { prompt: 'x', name: 'spam', recurrence: '*/2 * * * *' } },
      agentCtx(),
    );
    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.message).toContain('this task has not been scheduled');
      expect(resp.error.message).toContain('ncl tasks create --help');
      expect(resp.error.message).toContain('--dangerously-override-recurrence-limit');
    }
  });

  it('exactly 4 fires/day passes; the override flag bypasses the limit', async () => {
    const four = await dispatch(
      { id: 'c4', command: 'tasks-create', args: { prompt: 'x', name: 'four', recurrence: '0 0,6,12,18 * * *' } },
      agentCtx(),
    );
    expect(four.ok).toBe(true);

    const overridden = await dispatch(
      {
        id: 'co',
        command: 'tasks-create',
        args: { prompt: 'x', name: 'fast', recurrence: '*/30 * * * *', dangerously_override_recurrence_limit: true },
      },
      agentCtx(),
    );
    expect(overridden.ok).toBe(true);
  });

  it('a --script gate exempts frequent recurrence — the sanctioned monitor pattern', async () => {
    const scripted = await dispatch(
      {
        id: 'cs',
        command: 'tasks-create',
        args: {
          prompt: 'triage queue',
          name: 'watch',
          recurrence: '*/10 * * * *',
          script: 'echo {"wakeAgent": false}',
        },
      },
      agentCtx(),
    );
    expect(scripted.ok).toBe(true);

    // update --recurrence on a task that already has a script: also exempt.
    if (!scripted.ok) return;
    const seriesId = (scripted.data as { series_id: string }).series_id;
    const upd = await dispatch(
      { id: 'us', command: 'tasks-update', args: { id: seriesId, recurrence: '*/5 * * * *' } },
      agentCtx(),
    );
    expect(upd.ok).toBe(true);

    // …but clearing the script in the same update re-arms the guard.
    const cleared = await dispatch(
      { id: 'uc', command: 'tasks-update', args: { id: seriesId, recurrence: '*/5 * * * *', script: 'none' } },
      agentCtx(),
    );
    expect(cleared.ok).toBe(false);
  });

  it('the limit also guards update --recurrence (no create-slow-then-update bypass)', async () => {
    const created = await dispatch(
      { id: 'c', command: 'tasks-create', args: { prompt: 'x', name: 'sneak', recurrence: '0 9 * * *' } },
      agentCtx(),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const seriesId = (created.data as { series_id: string }).series_id;

    const upd = await dispatch(
      { id: 'u', command: 'tasks-update', args: { id: seriesId, recurrence: '* * * * *' } },
      agentCtx(),
    );
    expect(upd.ok).toBe(false);
    if (!upd.ok) expect(upd.error.message).toContain('this task has not been scheduled');
  });

  it('update rejects an empty --prompt instead of blanking the task', async () => {
    const created = await dispatch(
      { id: 'c', command: 'tasks-create', args: { prompt: 'keep me', name: 'blank-guard', recurrence: '0 9 * * *' } },
      agentCtx(),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const seriesId = (created.data as { series_id: string }).series_id;

    for (const prompt of ['', '   \n']) {
      const upd = await dispatch({ id: 'u', command: 'tasks-update', args: { id: seriesId, prompt } }, agentCtx());
      expect(upd.ok).toBe(false);
      if (!upd.ok) expect(upd.error.message).toContain('--prompt must not be empty');
    }

    const listed = await dispatch({ id: 'l', command: 'tasks-list', args: {} }, agentCtx());
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const row = (listed.data as Array<{ row_id: string; prompt: string }>).find((t) => t.row_id === seriesId);
    expect(row?.prompt).toBe('keep me');
  });

  it('tasks create --help carries the script contract and the frequency-limit caveat', async () => {
    // --help and `tasks help create` render the same deep verb help.
    const resp = await dispatch({ id: 'h', command: 'tasks-create', args: { help: true } }, agentCtx());
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const text = resp.data as string;
      expect(text).toContain('wakeAgent');
      expect(text).toContain('Frequency limit');
      expect(text).toMatch(/--top-level\b.*top level of the chat/);
    }
  });

  it('update --recurrence moves the next run onto the new schedule', async () => {
    const created = await dispatch(
      { id: 'c', command: 'tasks-create', args: { prompt: 'x', name: 'weekly', recurrence: '0 9 * * 1' } },
      agentCtx(),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { series_id } = created.data as { series_id: string };
    const nextRun = async () => {
      const got = await dispatch({ id: 'g', command: 'tasks-get', args: { id: series_id } }, agentCtx());
      if (!got.ok) throw new Error('tasks-get failed');
      return new Date((got.data as { process_after: string }).process_after);
    };
    expect((await nextRun()).getUTCDay()).toBe(1);

    await dispatch({ id: 'u', command: 'tasks-update', args: { id: series_id, recurrence: '0 9 * * 5' } }, agentCtx());
    expect((await nextRun()).toISOString()).toBe(nextCronRun('0 9 * * 5'));

    await dispatch(
      {
        id: 'u2',
        command: 'tasks-update',
        args: { id: series_id, recurrence: '0 9 * * 1', process_after: '2999-01-01T00:00:00Z' },
      },
      agentCtx(),
    );
    expect((await nextRun()).toISOString()).toBe('2999-01-01T00:00:00.000Z');

    await dispatch({ id: 'u3', command: 'tasks-update', args: { id: series_id, recurrence: '0 9 * * 1' } }, agentCtx());
    expect((await nextRun()).toISOString()).toBe('2999-01-01T00:00:00.000Z');
  });

  it('agent-shared lookup skips the task system session', async () => {
    await dispatch(
      {
        id: 'req-1',
        command: 'tasks-create',
        args: { prompt: 'send a briefing', process_after: '2026-01-15T09:00:00Z' },
      },
      agentCtx(),
    );

    expect((await findSessionByAgentGroup('ag-1'))?.id).toBe('chat-1');
  });

  it('group-scoped agents cannot list tasks from another group session', async () => {
    const resp = await dispatch(
      { id: 'req-1', command: 'tasks-list', args: { session: 'chat-2' } },
      agentCtx('ag-1', 'chat-1'),
    );

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('handler-error');
      expect(resp.error.message).toContain('session not found');
    }
  });

  it('--name yields a short, readable, fs/thread-safe id', async () => {
    const r = await dispatch(
      {
        id: 'rn',
        command: 'tasks-create',
        args: { prompt: 'x', name: 'Morning Joke!!', process_after: '2999-01-01T00:00:00Z' },
      },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const id = (r.data as { series_id: string }).series_id;
    expect(id).toMatch(/^morning-joke-[0-9a-f]{4}$/);
    expect(id).toMatch(/^[a-z0-9-]+$/); // safe as thread suffix / filename / --id
  });

  it('no name yields a t-<hex> id', async () => {
    const r = await dispatch(
      { id: 'rnn', command: 'tasks-create', args: { prompt: 'x', process_after: '2999-01-01T00:00:00Z' } },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((r.data as { series_id: string }).series_id).toMatch(/^t-[0-9a-f]{6}$/);
  });

  it('recurring create derives the first run from the cron grid when --process-after is omitted', async () => {
    const r = await dispatch(
      { id: 'rec', command: 'tasks-create', args: { prompt: 'x', name: 'nightly', recurrence: '0 9 * * 1-5' } },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const task = r.data as { process_after: string; recurrence: string };
    expect(task.recurrence).toBe('0 9 * * 1-5');
    // First fire snapped onto the cron grid (TIMEZONE=UTC in this suite).
    const firstRun = new Date(task.process_after);
    expect(Number.isNaN(firstRun.getTime())).toBe(false);
    expect(firstRun.getUTCHours()).toBe(9);
    expect(firstRun.getTime()).toBeGreaterThan(Date.now());
  });

  it('one-shot create still requires --process-after (nothing to derive it from)', async () => {
    const r = await dispatch(
      { id: 'os', command: 'tasks-create', args: { prompt: 'x', name: 'once' } },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain('--process-after is required');
  });

  it('run queues an extra immediate occurrence without consuming the scheduled one', async () => {
    const created = await dispatch(
      {
        id: 'c',
        command: 'tasks-create',
        args: { prompt: 'x', name: 'pingable', process_after: '2999-01-01T00:00:00Z' },
      },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { series_id, session_id } = created.data as { series_id: string; session_id: string };

    const run = await dispatch({ id: 'r', command: 'tasks-run', args: { id: series_id } }, agentCtx('ag-1', 'chat-1'));
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    const fired = run.data as { series_id: string; row_id: string; status: string };
    expect(fired.series_id).toBe(series_id);
    expect(fired.row_id).not.toBe(series_id);
    expect(fired.status).toBe('pending');

    const db = new Database(inboundDbPath('ag-1', session_id), { readonly: true });
    const pending = db
      .prepare(
        "SELECT id, recurrence, process_after FROM messages_in WHERE kind = 'task' AND status = 'pending' AND series_id = ?",
      )
      .all(series_id) as Array<{ id: string; recurrence: string | null; process_after: string }>;
    db.close();
    // Original scheduled row + the new run-now occurrence both still pending.
    expect(pending).toHaveLength(2);
    const runRow = pending.find((p) => p.id === fired.row_id);
    expect(runRow?.recurrence).toBeNull(); // never re-armed into a phantom series
    expect(new Date(runRow!.process_after).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('run snapshots the updated schedule instead of an older in-flight occurrence', async () => {
    const created = await dispatch(
      {
        id: 'c-snapshot',
        command: 'tasks-create',
        args: { prompt: 'old', name: 'snapshot', process_after: '2999-01-01T00:00:00Z' },
      },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { series_id, session_id } = created.data as { series_id: string; session_id: string };

    await dispatch({ id: 'r-old', command: 'tasks-run', args: { id: series_id } }, agentCtx('ag-1', 'chat-1'));
    await dispatch(
      { id: 'u-new', command: 'tasks-update', args: { id: series_id, prompt: 'new' } },
      agentCtx('ag-1', 'chat-1'),
    );

    const listed = await dispatch({ id: 'l-new', command: 'tasks-list', args: {} }, agentCtx('ag-1', 'chat-1'));
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect((listed.data as Array<{ row_id: string; prompt: string }>)[0]).toMatchObject({
      row_id: series_id,
      prompt: 'new',
    });

    const rerun = await dispatch(
      { id: 'r-new', command: 'tasks-run', args: { id: series_id } },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(rerun.ok).toBe(true);
    if (!rerun.ok) return;

    const db = new Database(inboundDbPath('ag-1', session_id), { readonly: true });
    const prompt = db
      .prepare("SELECT json_extract(content, '$.prompt') AS prompt FROM messages_in WHERE id = ?")
      .get((rerun.data as { row_id: string }).row_id) as { prompt: string };
    db.close();
    expect(prompt.prompt).toBe('new');
  });

  it('run given the row id of an earlier occurrence copies the series payload, not the superseded marker', async () => {
    const created = await dispatch(
      {
        id: 'c-old-row',
        command: 'tasks-create',
        args: { prompt: 'daily digest', script: 'echo "{}"', name: 'digest', recurrence: '0 9 * * *' },
      },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { series_id, session_id } = created.data as { series_id: string; session_id: string };
    const session = (await getSession(session_id))!;

    // Fire the series twice the way the container + sweep do: complete the
    // armed occurrence, then let handleRecurrence re-arm the next one.
    const fireArmed = async (): Promise<string> => {
      const db = new Database(inboundDbPath('ag-1', session_id));
      const armed = db
        .prepare("SELECT id FROM messages_in WHERE series_id = ? AND recurrence IS NOT NULL AND status = 'pending'")
        .get(series_id) as { id: string };
      db.prepare("UPDATE messages_in SET status = 'completed' WHERE id = ?").run(armed.id);
      db.close();
      await withMailboxSession('ag-1', session_id, (mailbox) => handleRecurrence(mailbox, session));
      return armed.id;
    };
    await fireArmed();
    const earlier = await fireArmed();
    expect(earlier).not.toBe(series_id);
    const before = new Database(inboundDbPath('ag-1', session_id), { readonly: true });
    expect(before.prepare('SELECT content FROM messages_in WHERE id = ?').get(earlier)).toEqual({
      content: SUPERSEDED_TASK_CONTENT,
    });
    before.close();

    const run = await dispatch(
      { id: 'r-old-row', command: 'tasks-run', args: { id: earlier } },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    expect((run.data as { series_id: string }).series_id).toBe(series_id);

    const db = new Database(inboundDbPath('ag-1', session_id), { readonly: true });
    const content = db
      .prepare(
        "SELECT json_extract(content, '$.prompt') AS prompt, json_extract(content, '$.script') AS script FROM messages_in WHERE id = ?",
      )
      .get((run.data as { row_id: string }).row_id) as { prompt: string | null; script: string | null };
    db.close();
    expect(content).toEqual({ prompt: 'daily digest', script: 'echo "{}"' });
  });

  it('task object exposes origin_session_id and created_at', async () => {
    const r = await dispatch(
      {
        id: 'ro',
        command: 'tasks-create',
        args: { prompt: 'x', name: 'o', process_after: '2999-01-01T00:00:00Z' },
      },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const d = r.data as { origin_session_id: string | null; created_at: string };
    expect(d.origin_session_id).toBe('chat-1'); // the session that created it
    expect(d.created_at).toBeTruthy();
  });

  it('each task gets its own isolated session, and list fans out across them', async () => {
    const a = await dispatch(
      { id: 'r-a', command: 'tasks-create', args: { prompt: 'task A', process_after: '2026-01-15T09:00:00Z' } },
      agentCtx('ag-1', 'chat-1'),
    );
    const b = await dispatch(
      { id: 'r-b', command: 'tasks-create', args: { prompt: 'task B', process_after: '2026-01-15T09:00:00Z' } },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    const ta = a.data as { session_id: string; series_id: string };
    const tb = b.data as { session_id: string; series_id: string };

    // Distinct per-series sessions — not one shared system:tasks session.
    expect(ta.session_id).not.toBe(tb.session_id);

    // list (no --session) fans out across every task session in the group.
    const list = await dispatch({ id: 'r-l', command: 'tasks-list', args: {} }, agentCtx('ag-1', 'chat-1'));
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    const ids = (list.data as Array<{ series_id: string }>).map((t) => t.series_id);
    expect(ids).toContain(ta.series_id);
    expect(ids).toContain(tb.series_id);
  });

  it('list enriches each series with run history (CronJob view)', async () => {
    const created = await dispatch(
      {
        id: 'r-agg',
        command: 'tasks-create',
        args: { prompt: 'brain digest', recurrence: '0 9 * * *', 'process-after': '2026-01-15T09:05:00Z' },
      },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { session_id, series_id } = created.data as { session_id: string; series_id: string };

    // Seed three completed fires for this series into its own session inbound.db.
    const db = new Database(inboundDbPath('ag-1', session_id));
    const ins = db.prepare(
      'INSERT INTO messages_in (id, seq, timestamp, status, tries, kind, content, series_id, process_after) ' +
        "VALUES (?, ?, datetime('now'), 'completed', 0, 'task', '{}', ?, ?)",
    );
    ins.run('run-1', 100, series_id, '2026-01-15T09:02:00Z');
    ins.run('run-2', 102, series_id, '2026-01-15T09:03:00Z');
    ins.run('run-3', 104, series_id, '2026-01-15T09:04:00Z');
    db.close();

    const list = await dispatch({ id: 'r-agg-l', command: 'tasks-list', args: {} }, agentCtx('ag-1', 'chat-1'));
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    const row = (list.data as Array<Record<string, unknown>>).find((t) => t.series_id === series_id);
    expect(row).toBeDefined();
    expect(row?.runs).toBe(3);
    expect(row?.last_run).toBe('2026-01-15T09:04:00.000Z'); // max completed process_after
    expect(String(row?.next_run)).toMatch(/^2026-01-15T09:05:00/); // the live pending occurrence
    expect(row?.schedule).toBe('0 9 * * *');
    expect(row?.log).toBe(`tasks/${series_id}.md`);
  });

  // The schedule→wake primitive without a container: a task created through the
  // real `ncl tasks create` path must land in the agent group's system session
  // AND be counted by the same due-message query the host sweep uses to decide a
  // wake. Goes red if trigger defaulting, system-session routing, or the due
  // predicate ever drift apart.
  describe('a due task makes the system session wakeable', () => {
    it('countDueMessages sees a past task and ignores a future one', async () => {
      const created = await dispatch(
        { id: 'r-due', command: 'tasks-create', args: { prompt: 'run me', 'process-after': '2020-01-01T00:00:00Z' } },
        agentCtx('ag-1', 'chat-1'),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const systemId = (created.data as { session_id: string }).session_id;

      expect(await withMailboxSession('ag-1', systemId, (mailbox) => mailbox.countDueMessages())).toBe(1);

      // A far-future task in the same system session is not yet due.
      const future = await dispatch(
        { id: 'r-fut', command: 'tasks-create', args: { prompt: 'later', 'process-after': '2999-01-01T00:00:00Z' } },
        agentCtx('ag-1', 'chat-1'),
      );
      expect(future.ok).toBe(true);

      expect(await withMailboxSession('ag-1', systemId, (mailbox) => mailbox.countDueMessages())).toBe(1);
    });
  });

  describe('legacy pre-2.1.54 recurring tasks (rows in the main chat session)', () => {
    // Before the per-series system:tasks:* model, task rows lived directly in
    // the main chat session's inbound.db: messaging_group_id SET, thread_id
    // NULL. findTaskSessions() only matches messaging_group_id IS NULL, so
    // that session never showed up for an agent-scoped `ncl tasks` call.
    function insertLegacyTaskRow(group: string, session: string, id: string, prompt: string): void {
      const db = new Database(inboundDbPath(group, session));
      db.prepare(
        `INSERT INTO messages_in (id, seq, timestamp, status, tries, process_after, recurrence, kind, platform_id, channel_type, thread_id, content, series_id)
         VALUES (@id, @seq, @timestamp, 'pending', 0, @processAfter, @recurrence, 'task', NULL, NULL, NULL, @content, @id)`,
      ).run({
        id,
        seq: 900,
        timestamp: now(),
        processAfter: '2026-01-15T09:00:00Z',
        recurrence: '0 9 * * *',
        content: JSON.stringify({ prompt, script: null, originSessionId: null }),
      });
      db.close();
    }

    function createLegacyChatSession(group: string, id: string, messagingGroupId: string): void {
      createMessagingGroup({
        id: messagingGroupId,
        channel_type: 'whatsapp',
        platform_id: messagingGroupId,
        name: null,
        is_group: 0,
        unknown_sender_policy: 'public',
        created_at: now(),
      });
      createSession({
        id,
        agent_group_id: group,
        messaging_group_id: messagingGroupId,
        thread_id: null,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: null,
        created_at: now(),
      });
      initSessionFolder(group, id);
    }

    it('tasks-list surfaces a legacy task row living in the caller own chat session', async () => {
      createLegacyChatSession('ag-1', 'legacy-chat-1', 'mg-legacy-1');
      insertLegacyTaskRow('ag-1', 'legacy-chat-1', 'legacy-series-1', 'legacy briefing');

      const resp = await dispatch({ id: 'll-1', command: 'tasks-list', args: {} }, agentCtx('ag-1', 'legacy-chat-1'));
      expect(resp.ok).toBe(true);
      if (!resp.ok) return;
      const ids = (resp.data as Array<{ series_id: string }>).map((t) => t.series_id);
      expect(ids).toContain('legacy-series-1');
    });

    it('tasks-pause and tasks-cancel reach a legacy task row via the caller own chat session', async () => {
      createLegacyChatSession('ag-1', 'legacy-chat-2', 'mg-legacy-2');
      insertLegacyTaskRow('ag-1', 'legacy-chat-2', 'legacy-series-2', 'legacy pause target');

      const paused = await dispatch(
        { id: 'lp-1', command: 'tasks-pause', args: { id: 'legacy-series-2' } },
        agentCtx('ag-1', 'legacy-chat-2'),
      );
      expect(paused.ok).toBe(true);
      if (paused.ok) expect((paused.data as { touched: number }).touched).toBe(1);

      const cancelled = await dispatch(
        { id: 'lc-1', command: 'tasks-cancel', args: { id: 'legacy-series-2' } },
        agentCtx('ag-1', 'legacy-chat-2'),
      );
      expect(cancelled.ok).toBe(true);
      if (cancelled.ok) expect((cancelled.data as { touched: number }).touched).toBe(1);
    });

    it('does NOT leak a sibling session own legacy task in the same group (ownSession still gates it)', async () => {
      createLegacyChatSession('ag-1', 'legacy-chat-a', 'mg-legacy-a');
      createLegacyChatSession('ag-1', 'legacy-chat-b', 'mg-legacy-b');
      insertLegacyTaskRow('ag-1', 'legacy-chat-a', 'legacy-series-a', 'owned by a');
      insertLegacyTaskRow('ag-1', 'legacy-chat-b', 'legacy-series-b', 'owned by b');

      // Agent scoped to legacy-chat-a's own session only ever adds its own
      // session — it must not also pick up legacy-chat-b's row.
      const resp = await dispatch({ id: 'lna-1', command: 'tasks-list', args: {} }, agentCtx('ag-1', 'legacy-chat-a'));
      expect(resp.ok).toBe(true);
      if (!resp.ok) return;
      const ids = (resp.data as Array<{ series_id: string }>).map((t) => t.series_id);
      expect(ids).toContain('legacy-series-a');
      expect(ids).not.toContain('legacy-series-b');

      // Cross-group isolation is unaffected: ag-2 cannot reach ag-1's legacy row via --session.
      const cross = await dispatch(
        { id: 'lna-2', command: 'tasks-list', args: { session: 'legacy-chat-a' } },
        agentCtx('ag-2', 'chat-2'),
      );
      expect(cross.ok).toBe(false);
      if (!cross.ok) expect(cross.error.message).toContain('session not found');
    });
  });

  describe('append-log', () => {
    const logFile = (folder: string, series: string) => `${TEST_DIR}/groups/${folder}/tasks/${series}.md`;

    it('writes a host-timestamped line to the run log and creates the file (explicit --id)', async () => {
      const resp = await dispatch(
        { id: 'al-1', command: 'tasks-append-log', args: { id: 'my-task-1', msg: 'did the thing; it worked' } },
        agentCtx('ag-1', 'chat-1'),
      );
      expect(resp.ok).toBe(true);
      if (!resp.ok) return;
      const content = fs.readFileSync(logFile('ag-1', 'my-task-1'), 'utf8').trim();
      // Local-time stamp (formatLocalStamp): "YYYY-MM-DD HH:mm".
      expect(content).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} — did the thing; it worked$/);
    });

    it('derives the series from the caller task session when --id is omitted', async () => {
      const created = await dispatch(
        {
          id: 'al-c',
          command: 'tasks-create',
          args: { name: 'derive-me', prompt: 'x', 'process-after': '2999-01-01T00:00:00Z' },
        },
        agentCtx('ag-1', 'chat-1'),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const { series_id, session_id } = created.data as { series_id: string; session_id: string };

      // The fire runs INSIDE that task session, so no --id is needed.
      const resp = await dispatch(
        { id: 'al-2', command: 'tasks-append-log', args: { msg: 'auto-derived run' } },
        agentCtx('ag-1', session_id),
      );
      expect(resp.ok).toBe(true);
      if (!resp.ok) return;
      expect((resp.data as { series: string }).series).toBe(series_id);
      expect(fs.readFileSync(logFile('ag-1', series_id), 'utf8')).toContain('auto-derived run');
    });

    it('requires --msg', async () => {
      const resp = await dispatch(
        { id: 'al-3', command: 'tasks-append-log', args: { id: 'my-task-1' } },
        agentCtx('ag-1', 'chat-1'),
      );
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('--msg is required');
    });

    it('errors when there is no --id and the caller is not in a task session', async () => {
      // chat-1 is a normal chat session, not system:tasks:* → nothing to derive.
      const resp = await dispatch(
        { id: 'al-4', command: 'tasks-append-log', args: { msg: 'orphan' } },
        agentCtx('ag-1', 'chat-1'),
      );
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toMatch(/--id is required/);
    });
  });

  it('hard-delete removes the isolated task mailbox, acknowledgements, and run log', async () => {
    const created = await dispatch(
      {
        id: 'del-c',
        command: 'tasks-create',
        args: { name: 'delete-me', prompt: 'x', 'process-after': '2999-01-01T00:00:00Z' },
      },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { series_id, session_id } = created.data as { series_id: string; session_id: string };

    await dispatch(
      { id: 'del-log', command: 'tasks-append-log', args: { id: series_id, msg: 'history' } },
      agentCtx('ag-1', 'chat-1'),
    );
    const outbound = new Database(outboundDbPath('ag-1', session_id));
    outbound
      .prepare('INSERT INTO processing_ack (message_id, status, status_changed) VALUES (?, ?, ?)')
      .run(series_id, 'completed', now());
    outbound.close();

    const mailboxPath = sessionDir('ag-1', session_id);
    const runLog = `${TEST_DIR}/groups/ag-1/tasks/${series_id}.md`;
    expect(fs.existsSync(mailboxPath)).toBe(true);
    expect(fs.existsSync(runLog)).toBe(true);

    // Spent/cancelled task sessions are closed by the sweep but must remain
    // discoverable for explicit hard-delete cleanup.
    await updateSession(session_id, { status: 'closed' });

    const deleted = await dispatch(
      { id: 'del', command: 'tasks-delete', args: { id: series_id } },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(deleted.ok).toBe(true);
    expect(fs.existsSync(mailboxPath)).toBe(false);
    expect(fs.existsSync(runLog)).toBe(false);
    expect(await getSession(session_id)).toBeUndefined();
  });

  it('keeps an isolated task retryable when mailbox destruction fails', async () => {
    const created = await dispatch(
      {
        id: 'retry-c',
        command: 'tasks-create',
        args: { name: 'retry-delete', prompt: 'x', 'process-after': '2999-01-01T00:00:00Z' },
      },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { series_id, session_id } = created.data as { series_id: string; session_id: string };
    await updateSession(session_id, { status: 'closed' });

    vi.spyOn(getAgentMailbox(), 'destroy').mockRejectedValueOnce(new Error('mailbox unavailable'));
    const failed = await dispatch(
      { id: 'retry-del-1', command: 'tasks-delete', args: { id: series_id } },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(failed.ok).toBe(false);
    expect(await getSession(session_id)).toBeDefined();
    await expect(
      withMailboxSession('ag-1', session_id, (mailbox) => mailbox.getTask(series_id)),
    ).resolves.toBeDefined();

    const retried = await dispatch(
      { id: 'retry-del-2', command: 'tasks-delete', args: { id: series_id } },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(retried.ok).toBe(true);
    expect(await getSession(session_id)).toBeUndefined();
  });
});

describe('formatTasksTable', () => {
  const now = Date.parse('2026-01-15T09:05:30Z');
  const rows = [
    {
      series_id: 'task-5bbe082a-6298-4699',
      schedule: '* * * * *',
      runs: 7,
      failed_runs: 2,
      last_run: '2026-01-15T09:04:30Z',
      next_run: '2026-01-15T09:06:00Z',
      status: 'pending',
      log: 'tasks/task-5bbe082a.md',
      created_at: '2026-01-15T08:05:30Z', // 1h before now
      prompt: 'You are NanoClaw, wired into the company brain, your job this run is to read it',
    },
  ];

  it('renders an aligned table with run history', () => {
    const lines = formatTasksTable(rows, now).split('\n');
    expect(lines[0]).toMatch(/SERIES\s+SCHEDULE\s+RUNS\s+FAILED\s+LAST RUN\s+NEXT RUN\s+STATUS\s+AGE\s+PROMPT/);
    expect(lines[1]).toContain('1h'); // AGE column — created 1h ago
    expect(lines[1]).toContain('task-5bbe082a-6298-4699'); // FULL series id — copy-pasteable into `tasks get --id`
    expect(lines[1]).toContain('* * * * *');
    expect(lines[1]).toContain('1m ago'); // 09:04:30 vs 09:05:30
    expect(lines[1]).toContain('in 30s'); // 09:06:00 vs 09:05:30
    expect(lines[1]).toContain('…'); // prompt truncated
  });

  it('handles a never-fired series and an empty list', () => {
    expect(formatTasksTable([], now)).toBe('No tasks.');
    const oneShot = formatTasksTable(
      [
        {
          series_id: 'task-x',
          schedule: 'once',
          runs: 0,
          last_run: null,
          next_run: '2026-01-15T09:00:00Z',
          status: 'pending',
        },
      ],
      now,
    ).split('\n')[1];
    expect(oneShot).toContain('once');
    expect(oneShot).toMatch(/\bdue\b/); // next_run in the past → due
    expect(oneShot).toContain('-'); // last_run '-' (never fired)
  });
});

describe('deep verb help (ncl tasks help create)', () => {
  it('resolves through the dispatcher fallback and renders the full contract + examples', async () => {
    // Side-effect import mirrors the CLI server boot: registers <plural>-help.
    await import('../commands/index.js');
    const resp = await dispatch({ id: 'h1', command: 'tasks-help-create', args: {} }, { caller: 'host' });

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const text = resp.data as string;
      expect(text).toContain('ncl tasks create');
      expect(text).toContain('wakeAgent'); // full multi-line script contract present
      expect(text).toContain('Examples:'); // examples block rendered
    }
  });

  it('points an unknown verb back to resource help', async () => {
    await import('../commands/index.js');
    const resp = await dispatch({ id: 'h2', command: 'tasks-help-frobnicate', args: {} }, { caller: 'host' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('no verb "frobnicate" on tasks — run `ncl tasks help`');
  });
});
