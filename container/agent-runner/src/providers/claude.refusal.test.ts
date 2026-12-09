import { afterEach, beforeEach, expect, it, mock } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { processQuery } from '../poll-loop.js';
import { SAFEGUARD_REFUSAL_NOTICE } from './claude-refusal.js';
import type { AgentProvider } from './types.js';

// Each sdkQuery() call takes the next script and records its options.
const scripts: unknown[][] = [];
const calls: Array<{ resume?: string; resumeSessionAt?: string; model?: string }> = [];
const setModelCalls: Array<string | undefined> = [];
const prompts: AsyncIterable<{ uuid?: string }>[] = [];
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({
    prompt,
    options,
  }: {
    prompt: AsyncIterable<{ uuid?: string }>;
    options: { resume?: string; resumeSessionAt?: string; model?: string };
  }) => {
    prompts.push(prompt);
    calls.push({ resume: options.resume, resumeSessionAt: options.resumeSessionAt, model: options.model });
    const script = scripts.shift() ?? [];
    const gen = (async function* () {
      for (const message of script) yield message;
    })();
    return Object.assign(gen, {
      setModel: async (model?: string) => {
        setModelCalls.push(model);
      },
    });
  },
}));

await import('./index.js');
await import('../provider-contracts/index.js');
const { createProvider } = await import('./factory.js');
const { claudeRuntimeContract } = await import('../provider-contracts/claude.js');
const { MEMORY_SESSION_HOOK } = await import('../memory/session-hook.js');

const SESSION = 'refused-session';
const REFUSED_USER = 'user-refused';
const KEPT_ENTRY = 'assistant-kept';
const FLAGGED =
  "API Error: Opus 4.8's safeguards flagged this message. Our intentionally broad safeguards allow us to deliver more capabilities faster, but can sometimes flag legitimate cybersecurity work.";

let tmp: string;
let previousHome: string | undefined;
let previousConfigDir: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-refusal-'));
  previousHome = process.env.HOME;
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = tmp;
  delete process.env.CLAUDE_CONFIG_DIR;
  scripts.length = 0;
  calls.length = 0;
  setModelCalls.length = 0;
  prompts.length = 0;
  initTestSessionDb();
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('main', 'main', 'channel', 'whatsapp', 'chat-1', NULL)`,
    )
    .run();
});

afterEach(() => {
  closeSessionDb();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeTranscript(entries: Array<{ uuid: string; parentUuid: string | null }>): void {
  const dir = path.join(tmp, '.claude', 'projects', '-workspace-agent');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${SESSION}.jsonl`),
    entries.map((e) => JSON.stringify({ type: 'user', ...e })).join('\n') + '\n',
  );
}

function newProvider(model?: string): AgentProvider {
  const provider = createProvider('claude', { model });
  provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  return provider;
}

async function drain(provider: AgentProvider, continuation?: string) {
  const query = provider.query({ prompt: 'hi', cwd: tmp, continuation });
  const events: Array<{ type: string; [k: string]: unknown }> = [];
  for await (const e of query.events) events.push(e as (typeof events)[0]);
  return { query, results: events.filter((e) => e.type === 'result') };
}

const refusedTurn = (withEvent = true) => [
  { type: 'system', subtype: 'init', session_id: SESSION },
  ...(withEvent
    ? [
        {
          type: 'system',
          subtype: 'model_refusal_fallback',
          scope: 'session',
          original_model: 'claude-opus-5-5',
          fallback_model: 'claude-opus-4-8',
          api_refusal_category: 'cyber',
          refused_user_message_uuid: REFUSED_USER,
        },
      ]
    : []),
  { type: 'result', subtype: 'success', is_error: true, result: FLAGGED, errors: [] },
];

it('answers a refused turn with the safeguard notice and closes the query', async () => {
  writeTranscript([
    { uuid: KEPT_ENTRY, parentUuid: null },
    { uuid: REFUSED_USER, parentUuid: KEPT_ENTRY },
  ]);
  scripts.push(refusedTurn());
  const { query, results } = await drain(newProvider('claude-opus-5-5'), SESSION);

  expect(results).toEqual([{ type: 'result', text: FLAGGED, isError: true, error: SAFEGUARD_REFUSAL_NOTICE }]);
  expect(() => query.push('Test')).toThrow('Query input is closed');
});

it('resumes the next query just before the refused turn', async () => {
  writeTranscript([
    { uuid: KEPT_ENTRY, parentUuid: null },
    { uuid: REFUSED_USER, parentUuid: KEPT_ENTRY },
    { uuid: 'after', parentUuid: REFUSED_USER },
  ]);
  const provider = newProvider('claude-opus-5-5');
  scripts.push(refusedTurn());
  await drain(provider, SESSION);
  await drain(provider, SESSION);
  await drain(provider, SESSION);

  expect(calls[1]).toEqual({ resume: SESSION, resumeSessionAt: KEPT_ENTRY, model: 'claude-opus-5-5' });
  // The rewind is one-shot.
  expect(calls[2]).toEqual({ resume: SESSION, resumeSessionAt: undefined, model: 'claude-opus-5-5' });
});

it('rewinds after a no-fallback refusal whose result is not marked as an error', async () => {
  writeTranscript([
    { uuid: KEPT_ENTRY, parentUuid: null },
    { uuid: REFUSED_USER, parentUuid: KEPT_ENTRY },
  ]);
  const provider = newProvider('claude-opus-5-5');
  scripts.push([
    { type: 'system', subtype: 'init', session_id: SESSION },
    {
      type: 'system',
      subtype: 'model_refusal_no_fallback',
      scope: 'session',
      original_model: 'claude-opus-5-5',
      api_refusal_category: 'cyber',
      refused_user_message_uuid: REFUSED_USER,
    },
    { type: 'result', subtype: 'success', is_error: false, result: '', errors: [] },
  ]);
  const { query, results } = await drain(provider, SESSION);
  await drain(provider, SESSION);

  expect(results).toEqual([{ type: 'result', text: '', isError: true, error: SAFEGUARD_REFUSAL_NOTICE }]);
  expect(() => query.push('Test')).toThrow('Query input is closed');
  expect(calls[1]).toEqual({ resume: SESSION, resumeSessionAt: KEPT_ENTRY, model: 'claude-opus-5-5' });
});

it.each([
  ['the refusal carried only text (no refusal event)', false, true],
  ['the refused message is not in the transcript', true, false],
])('starts a fresh session when %s', async (_label, withEvent, transcriptHasUuid) => {
  writeTranscript(transcriptHasUuid ? [{ uuid: REFUSED_USER, parentUuid: KEPT_ENTRY }] : []);
  const provider = newProvider();
  scripts.push(refusedTurn(withEvent));
  await drain(provider, SESSION);
  await drain(provider, SESSION);

  expect(calls[1].resume).toBeUndefined();
  expect(calls[1].resumeSessionAt).toBeUndefined();
});

it('leaves another session untouched', async () => {
  const provider = newProvider();
  scripts.push(refusedTurn(false));
  await drain(provider, SESSION);
  await drain(provider, 'other-session');

  expect(calls[1]).toEqual({ resume: 'other-session', resumeSessionAt: undefined, model: undefined });
});

it('puts the session back on the configured model when the fallback answered', async () => {
  scripts.push([
    { type: 'system', subtype: 'init', session_id: SESSION },
    {
      type: 'system',
      subtype: 'model_refusal_fallback',
      scope: 'session',
      fallback_model: 'claude-opus-4-8',
      refused_user_message_uuid: REFUSED_USER,
    },
    { type: 'result', subtype: 'success', is_error: false, result: '<message to="main">ok</message>' },
  ]);
  const provider = newProvider('claude-opus-5-5');
  const { query, results } = await drain(provider, SESSION);
  await drain(provider, SESSION);

  expect(results[0]).toMatchObject({ isError: false });
  expect(setModelCalls).toEqual(['claude-opus-5-5']);
  expect(calls[1].resumeSessionAt).toBeUndefined();
  expect(() => query.push('next')).not.toThrow();
});

it('ignores a subagent-scoped fallback', async () => {
  scripts.push([
    { type: 'system', subtype: 'init', session_id: SESSION },
    { type: 'system', subtype: 'model_refusal_fallback', scope: 'local', fallback_model: 'claude-opus-4-8' },
    { type: 'result', subtype: 'success', is_error: false, result: '<message to="main">ok</message>' },
  ]);
  await drain(newProvider('claude-opus-5-5'), SESSION);
  expect(setModelCalls).toEqual([]);
});

it('delivers the safeguard notice to the chat instead of the generic failure', async () => {
  scripts.push(refusedTurn());
  const query = newProvider().query({ prompt: 'hi', cwd: tmp, continuation: SESSION });
  await processQuery(
    query,
    { platformId: 'chat-1', channelType: 'whatsapp', threadId: null, inReplyTo: 'm1' },
    ['m1'],
    'claude',
    undefined,
    'hi',
    SESSION,
    claudeRuntimeContract.textDelivery === 'mid-turn-complete',
  );

  expect(getUndeliveredMessages().map((row) => JSON.parse(row.content).text)).toEqual([SAFEGUARD_REFUSAL_NOTICE]);
});

it('gives every user message its own client uuid', async () => {
  const query = newProvider().query({ prompt: 'first', cwd: tmp });
  query.push('second');
  query.end();
  const uuids: Array<string | undefined> = [];
  for await (const message of prompts[0]) uuids.push(message.uuid);

  expect(uuids).toHaveLength(2);
  expect(uuids.every((u) => typeof u === 'string' && /^[0-9a-f-]{36}$/.test(u))).toBe(true);
  expect(new Set(uuids).size).toBe(2);
});
