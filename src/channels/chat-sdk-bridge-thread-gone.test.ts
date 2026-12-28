/**
 * A post into a thread the platform no longer has comes out of the bridge
 * branded as such, the platform's own error kept intact; any other failure,
 * and an edit or reaction, comes out untouched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Adapter } from 'chat';

import { closeDb, initTestDb } from '../db/connection.js';
import { runMigrations } from '../db/migrations/index.js';
import { isThreadNotFoundError, markThreadNotFound, ThreadNotFoundError, type ChannelAdapter } from './adapter.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';

vi.mock('../webhook-server.js', () => ({ registerWebhookAdapter: vi.fn() }));

const hostConfig = { onInbound: () => {}, onInboundEvent: () => {}, onMetadata: () => {}, onAction: () => {} };

function platformError(code: string): Error {
  return Object.assign(new Error(`An API error occurred: ${code}`), { data: { error: code } });
}

/** Every call fails with `err`, or every post from post number `failFrom` on. */
async function failingBridge(err: Error, classify = true, failFrom = 1, name = 'stub'): Promise<ChannelAdapter> {
  const fail = async () => {
    throw err;
  };
  let posts = 0;
  const adapter = {
    name,
    initialize: async () => {},
    postMessage: async () => (++posts < failFrom ? { id: `m${posts}` } : fail()),
    editMessage: fail,
    addReaction: fail,
  } as unknown as Adapter;
  const bridge = createChatSdkBridge({
    adapter,
    supportsThreads: true,
    maxTextLength: 10,
    ...(classify && {
      isThreadNotFoundError: (e: unknown) => (e as { data?: { error?: string } }).data?.error === 'thread_not_found',
    }),
  });
  await bridge.setup(hostConfig);
  return bridge;
}

async function deliverError(
  bridge: ChannelAdapter,
  threadId: string | null,
  content: Record<string, unknown>,
  files?: { filename: string; data: Buffer }[],
) {
  return bridge.deliver(`${bridge.name}:C1`, threadId, { kind: 'chat-sdk', content, files }).then(
    () => undefined,
    (err: unknown) => err,
  );
}

beforeEach(async () => {
  await runMigrations(await initTestDb());
});

afterEach(async () => {
  await closeDb();
});

describe('bridge: a post into a deleted thread', () => {
  it('brands the platform error in place', async () => {
    const original = platformError('thread_not_found');
    const err = await deliverError(await failingBridge(original), 'stub:C1:T1', { text: 'hi' });
    expect(err).toBe(original);
    expect(isThreadNotFoundError(err)).toBe(true);
    expect((err as { data: { error: string } }).data.error).toBe('thread_not_found');
  });

  it('leaves other errors, top-level posts, edits and reactions alone', async () => {
    const other = await deliverError(await failingBridge(platformError('channel_not_found')), 'stub:C1:T1', {
      text: 'hi',
    });
    expect(isThreadNotFoundError(other)).toBe(false);

    const gone = () => failingBridge(platformError('thread_not_found'));
    expect(isThreadNotFoundError(await deliverError(await gone(), null, { text: 'hi' }))).toBe(false);
    const edit = { operation: 'edit', messageId: 'm1', text: 'fixed' };
    expect(isThreadNotFoundError(await deliverError(await gone(), 'stub:C1:T1', edit))).toBe(false);
    const reaction = { operation: 'reaction', messageId: 'm1', emoji: 'eyes' };
    expect(isThreadNotFoundError(await deliverError(await gone(), 'stub:C1:T1', reaction))).toBe(false);
  });

  it('brands a reply only while nothing of it is posted', async () => {
    const gone = (failFrom?: number) => failingBridge(platformError('thread_not_found'), true, failFrom);
    const file = [{ filename: 'a.txt', data: Buffer.from('a') }];
    // Its first part, or its files alone, fail: nothing is posted.
    expect(isThreadNotFoundError(await deliverError(await gone(), 'stub:C1:T1', { text: 'one two three' }))).toBe(true);
    expect(isThreadNotFoundError(await deliverError(await gone(), 'stub:C1:T1', { text: '' }, file))).toBe(true);
    // A later part fails after the first was posted.
    expect(isThreadNotFoundError(await deliverError(await gone(2), 'stub:C1:T1', { text: 'one two three' }))).toBe(
      false,
    );
    // Files ride on the first part, and a channel may upload them before the caption fails.
    expect(isThreadNotFoundError(await deliverError(await gone(), 'stub:C1:T1', { text: 'hi' }, file))).toBe(false);
  });

  it.each([
    { name: 'teams', text: 'hi', failFrom: 1, fallback: true },
    { name: 'teams', text: 'one two three', failFrom: 2, fallback: false },
    { name: 'slack', text: 'hi', failFrom: 1, fallback: false },
  ])('handles a $name file and caption when post $failFrom fails', async ({ name, text, failFrom, fallback }) => {
    const bridge = await failingBridge(platformError('thread_not_found'), true, failFrom, name);
    const files = [{ filename: 'a.txt', data: Buffer.from('a') }];
    const err = await deliverError(bridge, `${name}:C1:T1`, { text }, files);
    expect(isThreadNotFoundError(err)).toBe(fallback);
  });

  it('brands nothing for a channel that does not classify its errors', async () => {
    const err = await deliverError(await failingBridge(platformError('thread_not_found'), false), 'stub:C1:T1', {
      text: 'hi',
    });
    expect(isThreadNotFoundError(err)).toBe(false);
  });
});

describe('thread-not-found brand', () => {
  it('wraps what cannot carry a brand', () => {
    const wrapped = markThreadNotFound('gone');
    expect(wrapped).toBeInstanceOf(ThreadNotFoundError);
    expect(isThreadNotFoundError(wrapped)).toBe(true);
    expect(isThreadNotFoundError(Object.freeze(new Error('x')))).toBe(false);
    expect(isThreadNotFoundError(markThreadNotFound(Object.freeze(new Error('x'))))).toBe(true);
  });
});
