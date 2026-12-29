/**
 * Photon adapter tests.
 *
 * Two layers:
 *  1. Pure helpers (id/phone resolution, content normalization, formatting).
 *  2. A mocked-SDK end-to-end pass: a fake `spectrum-ts` drives the real
 *     adapter so inbound routing, ask_question, reactions, typing, outbound
 *     delivery, and teardown all run the production code paths without a live
 *     Photon account.
 */
import fs from 'fs';
import path from 'path';

import { describe, it, expect, vi } from 'vitest';

import { log } from '../log.js';
import type { ChannelSetup, InboundMessage } from './adapter.js';
import {
  appendMediaFailureNote,
  attachmentBuilder,
  attachmentFilename,
  chunkText,
  createPhotonAdapter,
  localDmAddress,
  normalizeContent,
  optionToCommand,
  photonReactionEmoji,
  photonReactionTargetId,
  phoneTargetFromSpaceId,
  readMediaWithRetry,
  resolveLocalSpaceIdentity,
  resolveSpaceIdentity,
  type NormalizedInbound,
  type PhotonAttachment,
  type PhotonSdk,
  type SpectrumApp,
  type SpectrumMessage,
  type SpectrumSpace,
} from './imessage.js';

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('phoneTargetFromSpaceId', () => {
  it('returns a bare E.164 number as-is', () => {
    expect(phoneTargetFromSpaceId('+15551234567')).toBe('+15551234567');
  });
  it('extracts the number from an iMessage DM chat GUID', () => {
    expect(phoneTargetFromSpaceId('any;-;+15551234567')).toBe('+15551234567');
  });
  it('returns null for opaque group ids and junk', () => {
    expect(phoneTargetFromSpaceId('iMessage;+;group-abc123')).toBeNull();
    expect(phoneTargetFromSpaceId(undefined)).toBeNull();
    expect(phoneTargetFromSpaceId('')).toBeNull();
  });
});

describe('resolveSpaceIdentity', () => {
  it('resolves a DM to the counterpart E.164 phone', () => {
    const id = resolveSpaceIdentity(
      { id: 'any;-;+15551234567', type: 'dm', phone: '+15551234567', send: async () => ({}) },
      {},
    );
    expect(id).toEqual({ platformId: '+15551234567', isGroup: false });
  });
  it('falls back to the space id when a DM has no phone', () => {
    const id = resolveSpaceIdentity({ id: 'opaque-dm-id', type: 'dm', send: async () => ({}) }, {});
    expect(id).toEqual({ platformId: 'opaque-dm-id', isGroup: false });
  });
  it('resolves a group to its opaque space id', () => {
    const id = resolveSpaceIdentity({ id: 'group-guid-xyz', type: 'group', send: async () => ({}) }, {});
    expect(id).toEqual({ platformId: 'group-guid-xyz', isGroup: true });
  });
  it('reads identity off message.space when the stream space is bare', () => {
    const msg: SpectrumMessage = {
      space: { id: '+15550009999', type: 'dm', phone: '+15550009999', send: async () => ({}) },
    };
    const id = resolveSpaceIdentity(undefined, msg);
    expect(id).toEqual({ platformId: '+15550009999', isGroup: false });
  });
  it('returns null when there is no id at all', () => {
    expect(resolveSpaceIdentity(undefined, {})).toBeNull();
  });
});

describe('optionToCommand', () => {
  it('slugs a label into a slash command', () => {
    expect(optionToCommand('Approve')).toBe('/approve');
    expect(optionToCommand('Reject Request')).toBe('/reject-request');
  });
});

describe('Photon reaction normalization', () => {
  it('converts NanoClaw shortcodes and preserves raw emoji', () => {
    expect(photonReactionEmoji('thumbs_up')).toBe('👍');
    expect(photonReactionEmoji('heart')).toBe('❤️');
    expect(photonReactionEmoji('👀')).toBe('👀');
  });

  it('removes the router agent-group suffix from Photon message ids', () => {
    expect(photonReactionTargetId('spc-msg-123:ag-1234-abcd')).toBe('spc-msg-123');
    expect(photonReactionTargetId('spc-msg-123')).toBe('spc-msg-123');
  });
});

describe('attachmentFilename', () => {
  it('keeps a safe provided name', () => {
    expect(attachmentFilename({ type: 'attachment', name: 'photo.jpg' })).toBe('photo.jpg');
  });
  it('rejects a traversal name and synthesizes from mime', () => {
    const name = attachmentFilename({ type: 'attachment', name: '../../etc/passwd', mimeType: 'image/png', id: 'abc' });
    expect(name).toBe('attachment-abc.png');
  });
  it('defaults voice notes to .caf', () => {
    expect(attachmentFilename({ type: 'voice', id: 'v1' })).toBe('voice-v1.caf');
  });
});

describe('attachmentBuilder', () => {
  const resolveError = new Error('Unable to resolve MIME type for attachment "x". Pass options.mimeType explicitly.');
  const fakeSdk = (attachment: (p: string, opts?: { name?: string; mimeType?: string }) => unknown) =>
    ({ spectrum: { attachment } }) as unknown as PhotonSdk;

  it('lets spectrum infer common types', () => {
    const calls: unknown[] = [];
    attachmentBuilder(
      fakeSdk((_p, opts) => calls.push(opts)),
      '/tmp/a',
      'photo.png',
    );
    expect(calls).toEqual([{ name: 'photo.png' }]);
  });
  it('gives configuration profiles their Apple type', () => {
    const calls: unknown[] = [];
    attachmentBuilder(
      fakeSdk((_p, opts) => calls.push(opts)),
      '/tmp/a',
      'mail.mobileconfig',
    );
    expect(calls).toEqual([{ name: 'mail.mobileconfig', mimeType: 'application/x-apple-aspen-config' }]);
  });
  it('falls back to a generic file when the type cannot be resolved', () => {
    const calls: unknown[] = [];
    const sdk = fakeSdk((_p, opts) => {
      calls.push(opts);
      if (!opts?.mimeType) throw resolveError;
      return { kind: 'attachment' };
    });
    expect(attachmentBuilder(sdk, '/tmp/a', 'notes.weirdext')).toEqual({ kind: 'attachment' });
    expect(calls[1]).toEqual({ name: 'notes.weirdext', mimeType: 'application/octet-stream' });
  });
  it('rethrows other errors', () => {
    const sdk = fakeSdk(() => {
      throw new Error('ENOENT');
    });
    expect(() => attachmentBuilder(sdk, '/tmp/a', 'notes.weirdext')).toThrow('ENOENT');
  });
});

describe('chunkText', () => {
  it('returns a single chunk under the limit', () => {
    expect(chunkText('hello', 100)).toEqual(['hello']);
  });
  it('splits long text on line boundaries', () => {
    const text = 'a'.repeat(30) + '\n' + 'b'.repeat(30);
    const chunks = chunkText(text, 40);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toContain('a'.repeat(30));
  });
});

describe('appendMediaFailureNote', () => {
  it('is a no-op with no failures', () => {
    expect(appendMediaFailureNote('hi', [])).toBe('hi');
  });
  it('appends notes for failed downloads', () => {
    expect(appendMediaFailureNote('hi', ['attachment'])).toBe('hi\n[attachment could not be downloaded]');
  });
});

describe('normalizeContent', () => {
  const saver = async (c: { type: string }): Promise<PhotonAttachment | null> => ({
    type: c.type,
    name: 'file.bin',
    size: 2,
    data: Buffer.from([1, 2]).toString('base64'),
  });

  it('extracts plain text', async () => {
    const out: NormalizedInbound = { text: '', attachments: [], failures: [], isReaction: false };
    await normalizeContent({ type: 'text', text: 'hello world' }, saver, out);
    expect(out.text).toBe('hello world');
  });

  it('collects text + attachments from a mixed group', async () => {
    const out: NormalizedInbound = { text: '', attachments: [], failures: [], isReaction: false };
    await normalizeContent(
      {
        type: 'group',
        items: [
          { content: { type: 'text', text: 'caption' } },
          { content: { type: 'attachment', read: async () => new Uint8Array([1, 2]) } },
        ],
      },
      saver,
      out,
    );
    expect(out.text).toBe('caption');
    expect(out.attachments).toHaveLength(1);
  });

  it('records a failure when media cannot be saved', async () => {
    const out: NormalizedInbound = { text: '', attachments: [], failures: [], isReaction: false };
    await normalizeContent({ type: 'attachment' }, async () => null, out);
    expect(out.failures).toEqual(['attachment']);
  });

  it('unwraps an inline thread reply', async () => {
    const out: NormalizedInbound = { text: '', attachments: [], failures: [], isReaction: false };
    await normalizeContent({ type: 'reply', content: { type: 'text', text: 'in thread' } }, saver, out);
    expect(out.text).toBe('in thread');
  });

  it('keeps the quoted message id and text of an inline reply', async () => {
    const out: NormalizedInbound = { text: '', attachments: [], failures: [], isReaction: false };
    await normalizeContent(
      {
        type: 'reply',
        target: { id: 'q1', direction: 'outbound', content: { type: 'text', text: 'earlier answer' } },
        content: { type: 'text', text: 'about this' },
      },
      saver,
      out,
    );
    expect(out.text).toBe('about this');
    expect(out.replyTo).toEqual({ id: 'q1', text: 'earlier answer', direction: 'outbound' });
  });

  it('keeps only the id when the reply target has no text yet', async () => {
    const out: NormalizedInbound = { text: '', attachments: [], failures: [], isReaction: false };
    await normalizeContent(
      { type: 'reply', target: { id: 'q2', content: { type: 'custom' } }, content: { type: 'text', text: 'hi' } },
      saver,
      out,
    );
    expect(out.replyTo).toEqual({ id: 'q2' });
  });

  it('renders a reaction as a marker line', async () => {
    const out: NormalizedInbound = { text: '', attachments: [], failures: [], isReaction: false };
    await normalizeContent({ type: 'reaction', emoji: '👍' }, saver, out);
    expect(out.text).toBe('reaction:added:👍');
    expect(out.isReaction).toBe(true);
  });
});

describe('readMediaWithRetry', () => {
  it('returns bytes on first success without retrying', async () => {
    const read = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const bytes = await readMediaWithRetry({ type: 'attachment', read }, { baseDelayMs: 1 });
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('retries a transient stream reset and succeeds', async () => {
    // Live photos surface ECONNRESET / gRPC RST_STREAM mid-transfer; a
    // fresh read succeeds.
    const read = vi
      .fn<() => Promise<Uint8Array>>()
      .mockRejectedValueOnce(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
      .mockRejectedValueOnce(new Error('13 INTERNAL: Received RST_STREAM with code 2'))
      .mockResolvedValueOnce(new Uint8Array([7]));
    const bytes = await readMediaWithRetry({ type: 'attachment', read }, { baseDelayMs: 1 });
    expect(Array.from(bytes)).toEqual([7]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('throws the last error once attempts are exhausted', async () => {
    const read = vi.fn(async (): Promise<Uint8Array> => {
      throw new Error('read ECONNRESET');
    });
    await expect(readMediaWithRetry({ type: 'attachment', read }, { attempts: 3, baseDelayMs: 1 })).rejects.toThrow(
      'ECONNRESET',
    );
    expect(read).toHaveBeenCalledTimes(3);
  });
});

// ---------------------------------------------------------------------------
// Mocked-SDK end-to-end
// ---------------------------------------------------------------------------

/** A pushable async queue standing in for `app.messages`. */
class MessageQueue implements AsyncIterable<[SpectrumSpace, SpectrumMessage]> {
  private items: Array<[SpectrumSpace, SpectrumMessage]> = [];
  private waiters: Array<(r: IteratorResult<[SpectrumSpace, SpectrumMessage]>) => void> = [];
  private done = false;

  push(item: [SpectrumSpace, SpectrumMessage]): void {
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }
  end(): void {
    this.done = true;
    let w = this.waiters.shift();
    while (w) {
      w({ value: undefined as never, done: true });
      w = this.waiters.shift();
    }
  }
  [Symbol.asyncIterator](): AsyncIterator<[SpectrumSpace, SpectrumMessage]> {
    return {
      next: (): Promise<IteratorResult<[SpectrumSpace, SpectrumMessage]>> => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.done) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

interface RecordedSend {
  spaceId: string;
  builder: { kind: string; payload: unknown };
}

function makeFakeSdk(options: { missingReactionTarget?: boolean } = {}) {
  const queue = new MessageQueue();
  const sends: RecordedSend[] = [];
  const stop = vi.fn(async () => {});
  const reacted: Array<{ messageId: string; emoji: string }> = [];

  const makeSpace = (id: string, type: string, phone?: string): SpectrumSpace => ({
    id,
    type,
    phone,
    send: async (builder: unknown) => {
      sends.push({ spaceId: id, builder: builder as { kind: string; payload: unknown } });
      return { id: `sent-${sends.length}` };
    },
    getMessage: async (mid: string) =>
      options.missingReactionTarget
        ? undefined
        : {
            id: mid,
            react: async (emoji: string) => {
              reacted.push({ messageId: mid, emoji });
              return { id: `reaction-${reacted.length}`, unsend: async () => {} };
            },
          },
  });

  const app: SpectrumApp = { messages: queue, stop };

  const sdk: PhotonSdk = {
    spectrum: {
      Spectrum: async () => app,
      text: (s: string) => ({ kind: 'text', payload: s }),
      markdown: (s: string) => ({ kind: 'markdown', payload: s }),
      typing: (state: 'start' | 'stop') => ({ kind: 'typing', payload: state }),
      read: (message: SpectrumMessage) => ({ kind: 'read', payload: message.id }),
      attachment: (p: string, opts?: unknown) => ({ kind: 'attachment', payload: { p, opts } }),
      voice: (p: string, opts?: unknown) => ({ kind: 'voice', payload: { p, opts } }),
    },
    imessage: Object.assign(
      (_app: SpectrumApp) => ({
        space: {
          create: async (target: string) => makeSpace(target, 'dm', target),
          get: async (id: string) => makeSpace(id, 'group'),
        },
      }),
      { config: () => ({}) },
    ),
  };

  return { sdk, queue, sends, stop, reacted, makeSpace };
}

function makeHostConfig(outcomes: Array<'accepted' | 'refused' | 'closed' | 'ignored' | 'void'> = []) {
  const inbound: Array<{ platformId: string; msg: InboundMessage }> = [];
  const metadata: Array<{ platformId: string; isGroup?: boolean }> = [];
  const actions: Array<{ questionId: string; option: string; userId: string }> = [];
  const config: ChannelSetup = {
    onInbound: async (platformId, _threadId, msg) => {
      inbound.push({ platformId, msg });
    },
    onInboundEvent: async () => {},
    onMetadata: (platformId, _name, isGroup) => {
      metadata.push({ platformId, isGroup });
    },
    onAction: async (questionId, option, userId) => {
      actions.push({ questionId, option, userId });
      const next = outcomes.shift() ?? 'accepted';
      // 'void': a core from before click outcomes, whose onAction returns nothing.
      return (next === 'void' ? undefined : next) as never;
    },
  };
  return { config, inbound, metadata, actions };
}

async function waitFor(pred: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('photon adapter (mocked SDK)', () => {
  it('routes an inbound DM as a platform-confirmed mention', async () => {
    const { sdk, queue } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    expect(adapter.isConnected()).toBe(true);

    const space: SpectrumSpace = {
      id: 'any;-;+15551112222',
      type: 'dm',
      phone: '+15551112222',
      send: async () => ({}),
    };
    queue.push([
      space,
      { id: 'm1', direction: 'inbound', sender: { id: '+15551112222' }, content: { type: 'text', text: 'hi bot' } },
    ]);

    await waitFor(() => host.inbound.length === 1);
    const { platformId, msg } = host.inbound[0];
    expect(platformId).toBe('+15551112222');
    expect(msg.isMention).toBe(true);
    expect(msg.isGroup).toBe(false);
    expect((msg.content as { text: string }).text).toBe('hi bot');
    expect((msg.content as { senderId: string }).senderId).toBe('imessage:+15551112222');
    expect(host.metadata[0]).toEqual({ platformId: '+15551112222', isGroup: false });

    await adapter.teardown();
  });

  it('delivers inbound media as base64 data for session-inbox staging', async () => {
    const { sdk, queue } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);

    const space: SpectrumSpace = { id: '+15551112222', type: 'dm', phone: '+15551112222', send: async () => ({}) };
    queue.push([
      space,
      {
        id: 'm-media',
        direction: 'inbound',
        sender: { id: '+15551112222' },
        content: {
          type: 'group',
          items: [
            { content: { type: 'text', text: 'look at this' } },
            {
              content: {
                type: 'attachment',
                id: 'att1',
                name: 'photo.heic',
                mimeType: 'image/heic',
                read: async () => new Uint8Array([9, 8, 7]),
              },
            },
          ],
        },
      },
    ]);

    await waitFor(() => host.inbound.length === 1);
    const content = host.inbound[0].msg.content as {
      text: string;
      attachments: Array<{ type: string; name: string; mimeType?: string; size: number; data: string }>;
    };
    expect(content.text).toBe('look at this');
    expect(content.attachments).toHaveLength(1);
    const att = content.attachments[0];
    // base64 `data` (no localPath): the host stages bytes into the session
    // inbox and rewrites the entry — the adapter must not write to disk.
    expect(att).not.toHaveProperty('localPath');
    expect(att.name).toBe('photo.heic');
    expect(att.mimeType).toBe('image/heic');
    expect(att.size).toBe(3);
    expect(Array.from(Buffer.from(att.data, 'base64'))).toEqual([9, 8, 7]);

    await adapter.teardown();
  });

  it('routes an inbound group message without an auto-mention', async () => {
    const { sdk, queue } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);

    const space: SpectrumSpace = { id: 'group-abc', type: 'group', send: async () => ({}) };
    queue.push([
      space,
      { id: 'm2', direction: 'inbound', sender: { id: '+15559998888' }, content: { type: 'text', text: 'hello all' } },
    ]);

    await waitFor(() => host.inbound.length === 1);
    expect(host.inbound[0].platformId).toBe('group-abc');
    expect(host.inbound[0].msg.isMention).toBeUndefined();
    expect(host.inbound[0].msg.isGroup).toBe(true);

    await adapter.teardown();
  });

  it('still routes inbound messages when marking the chat read fails', async () => {
    const { sdk, queue } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);

    const space: SpectrumSpace = {
      id: '+15551112222',
      type: 'dm',
      phone: '+15551112222',
      send: async (builder) => {
        if ((builder as { kind?: string }).kind === 'read') throw new Error('read receipt unavailable');
        return {};
      },
    };
    queue.push([
      space,
      {
        id: 'm-read-fails',
        direction: 'inbound',
        sender: { id: '+15551112222' },
        content: { type: 'text', text: 'still deliver this' },
      },
    ]);

    await waitFor(() => host.inbound.length === 1);
    expect((host.inbound[0].msg.content as { text: string }).text).toBe('still deliver this');

    await adapter.teardown();
  });

  it('ignores our own outbound echoes on the stream', async () => {
    const { sdk, queue } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);

    const space: SpectrumSpace = { id: '+15551112222', type: 'dm', phone: '+15551112222', send: async () => ({}) };
    queue.push([
      space,
      { id: 'echo', direction: 'outbound', sender: { id: 'bot' }, content: { type: 'text', text: 'my reply' } },
    ]);
    queue.push([
      space,
      {
        id: 'real',
        direction: 'inbound',
        sender: { id: '+15551112222' },
        content: { type: 'text', text: 'their msg' },
      },
    ]);

    await waitFor(() => host.inbound.length === 1);
    expect(host.inbound).toHaveLength(1);
    expect((host.inbound[0].msg.content as { text: string }).text).toBe('their msg');

    await adapter.teardown();
  });

  it('delivers markdown text to a DM (via space.create)', async () => {
    const { sdk, sends } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);

    await adapter.deliver('+15551112222', null, { kind: 'chat', content: { text: 'hello **there**' } });
    expect(sends).toHaveLength(1);
    expect(sends[0].spaceId).toBe('+15551112222');
    expect(sends[0].builder.kind).toBe('markdown');
    expect(sends[0].builder.payload).toBe('hello **there**');

    await adapter.teardown();
  });

  it('tolerates a bare string outbound content', async () => {
    const { sdk, sends } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    await adapter.deliver('+15551112222', null, { kind: 'chat', content: 'just a string' });
    expect(sends).toHaveLength(1);
    expect(sends[0].builder.payload).toBe('just a string');
    await adapter.teardown();
  });

  it('sends plain text when markdown is disabled', async () => {
    const { sdk, sends } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: false, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    await adapter.deliver('+15551112222', null, { kind: 'chat', content: { text: 'plain' } });
    expect(sends[0].builder.kind).toBe('text');
    await adapter.teardown();
  });

  it('reuses the inbound space for outbound (no create round trip)', async () => {
    const { sdk, queue, sends } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);

    const inboundSpaceSends: unknown[] = [];
    const space: SpectrumSpace = {
      id: '+15551112222',
      type: 'dm',
      phone: '+15551112222',
      send: async (b) => {
        inboundSpaceSends.push(b);
        return { id: 'x' };
      },
    };
    queue.push([
      space,
      { id: 'm', direction: 'inbound', sender: { id: '+15551112222' }, content: { type: 'text', text: 'hey' } },
    ]);
    await waitFor(() => host.inbound.length === 1);

    await adapter.deliver('+15551112222', null, { kind: 'chat', content: { text: 'reply' } });
    // The read receipt and reply both use the cached inbound space, avoiding
    // a fresh space.create round trip.
    expect(inboundSpaceSends).toHaveLength(2);
    expect(inboundSpaceSends[0]).toEqual({ kind: 'read', payload: 'm' });
    expect(inboundSpaceSends[1]).toEqual({ kind: 'markdown', payload: 'reply' });
    expect(sends).toHaveLength(0);

    await adapter.teardown();
  });

  it('renders ask_question as slash options and routes the reply to onAction', async () => {
    const { sdk, queue, sends } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);

    await adapter.deliver('+15551112222', null, {
      kind: 'chat',
      content: {
        type: 'ask_question',
        questionId: 'q1',
        title: 'Deploy?',
        question: 'Ship it?',
        options: ['Approve', 'Reject'],
      },
    });
    const card = sends.find((s) => s.builder.kind === 'markdown');
    expect(card).toBeTruthy();
    expect(String(card!.builder.payload)).toContain('/approve');

    // User replies "/approve" → onAction with the option value, not a wake.
    const space: SpectrumSpace = { id: '+15551112222', type: 'dm', phone: '+15551112222', send: async () => ({}) };
    queue.push([
      space,
      { id: 'r1', direction: 'inbound', sender: { id: '+15551112222' }, content: { type: 'text', text: '/approve' } },
    ]);
    await waitFor(() => host.actions.length === 1);
    expect(host.actions[0]).toEqual({ questionId: 'q1', option: 'Approve', userId: '+15551112222' });
    // The slash reply must NOT have woken the agent as a normal inbound.
    expect(host.inbound).toHaveLength(0);

    await adapter.teardown();
  });

  it('confirms an answer only once the host accepts it; a refused one keeps the question open', async () => {
    const { sdk, queue, sends, makeSpace } = makeFakeSdk();
    const host = makeHostConfig(['refused', 'accepted']);
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    await adapter.deliver('+15551112222', null, {
      kind: 'chat',
      content: { type: 'ask_question', questionId: 'q1', title: 'Deploy?', question: 'Ship it?', options: ['Approve'] },
    });
    // Confirmations only (an inbound reply may also send other things, e.g. a read receipt).
    const confirmations = () =>
      sends.filter(
        (s) => String(s.builder.payload).includes('Approve') && !String(s.builder.payload).includes('Ship it?'),
      );
    const space = makeSpace('+15551112222', 'dm', '+15551112222');
    const reply = (id: string, from: string) =>
      queue.push([
        space,
        { id, direction: 'inbound', sender: { id: from }, content: { type: 'text', text: '/approve' } },
      ]);

    // The host refuses the first answer (as for someone who can't decide), accepts the second.
    reply('r1', '+15551112222');
    await waitFor(() => host.actions.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    // Refused: nothing posted, and the approver can still answer.
    expect(confirmations()).toHaveLength(0);

    reply('r2', '+15551112222');
    await waitFor(() => host.actions.length === 2);
    await waitFor(() => confirmations().length === 1);
    expect(host.inbound).toHaveLength(0);

    await adapter.teardown();
  });

  it('keeps the question open when the host decided nothing, so a retry still answers it', async () => {
    const { sdk, queue, makeSpace } = makeFakeSdk();
    const host = makeHostConfig(['ignored', 'accepted']);
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    await adapter.deliver('+15551112222', null, {
      kind: 'chat',
      content: { type: 'ask_question', questionId: 'q1', title: 'Deploy?', question: 'Ship it?', options: ['Approve'] },
    });
    const space = makeSpace('+15551112222', 'dm', '+15551112222');
    const reply = (id: string) =>
      queue.push([
        space,
        { id, direction: 'inbound', sender: { id: '+15551112222' }, content: { type: 'text', text: '/approve' } },
      ]);
    reply('r1');
    await waitFor(() => host.actions.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    reply('r2');
    await waitFor(() => host.actions.length === 2 || host.inbound.length === 1);
    // The retry answers the question; it does not wake the agent as a plain "/approve".
    expect(host.inbound).toHaveLength(0);
    expect(host.actions).toHaveLength(2);
    await adapter.teardown();
  });

  it('drops the question when the host says it is already closed', async () => {
    const { sdk, queue, makeSpace } = makeFakeSdk();
    const host = makeHostConfig(['closed']);
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    await adapter.deliver('+15551112222', null, {
      kind: 'chat',
      content: { type: 'ask_question', questionId: 'q1', title: 'Deploy?', question: 'Ship it?', options: ['Approve'] },
    });
    const space = makeSpace('+15551112222', 'dm', '+15551112222');
    const reply = (id: string) =>
      queue.push([
        space,
        { id, direction: 'inbound', sender: { id: '+15551112222' }, content: { type: 'text', text: '/approve' } },
      ]);
    reply('r1');
    await waitFor(() => host.actions.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    // Nothing is left to answer, so the next "/approve" is an ordinary message.
    reply('r2');
    await waitFor(() => host.inbound.length === 1);
    expect(host.actions).toHaveLength(1);
    await adapter.teardown();
  });

  it('confirms an answer when the host returns nothing (a core from before click outcomes)', async () => {
    const { sdk, queue, sends, makeSpace } = makeFakeSdk();
    const host = makeHostConfig(['void']);
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    await adapter.deliver('+15551112222', null, {
      kind: 'chat',
      content: { type: 'ask_question', questionId: 'q1', title: 'Deploy?', question: 'Ship it?', options: ['Approve'] },
    });
    const confirmations = () =>
      sends.filter(
        (s) => String(s.builder.payload).includes('Approve') && !String(s.builder.payload).includes('Ship it?'),
      );
    const space = makeSpace('+15551112222', 'dm', '+15551112222');
    queue.push([
      space,
      { id: 'r1', direction: 'inbound', sender: { id: '+15551112222' }, content: { type: 'text', text: '/approve' } },
    ]);
    await waitFor(() => confirmations().length === 1);
    await adapter.teardown();
  });

  it('takes only the first of two quick answers when the host returns nothing', async () => {
    const { sdk, queue, sends, makeSpace } = makeFakeSdk();
    const host = makeHostConfig();
    // A core from before click outcomes: onAction is a plain call that returns nothing.
    host.config.onAction = (questionId, option, userId) => {
      host.actions.push({ questionId, option, userId });
    };
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    await adapter.deliver('group-abc', null, {
      kind: 'chat',
      content: {
        type: 'ask_question',
        questionId: 'q1',
        title: 'Deploy?',
        question: 'Ship it?',
        options: ['Approve', 'Reject'],
      },
    });
    const confirmations = (label: string) =>
      sends.filter((s) => String(s.builder.payload).includes(label) && !String(s.builder.payload).includes('Ship it?'));
    const space = makeSpace('group-abc', 'group');
    const say = (id: string, from: string, text: string) =>
      queue.push([space, { id, direction: 'inbound', sender: { id: from }, content: { type: 'text', text } }]);
    say('r1', '+15550000001', '/approve');
    say('r2', '+15550000002', '/reject');

    // The first answer closed the question, so the second is an ordinary message.
    await waitFor(() => host.inbound.length === 1);
    expect((host.inbound[0].msg.content as { text: string }).text).toBe('/reject');
    expect(host.actions).toEqual([{ questionId: 'q1', option: 'Approve', userId: '+15550000001' }]);
    await waitFor(() => confirmations('Approve').length === 1);
    expect(confirmations('Reject')).toHaveLength(0);
    await adapter.teardown();
  });

  describe('an answer the host is still deciding', () => {
    /** Asks q1 in `chat`, on a host that holds every answer until the test settles it. */
    async function askOnSlowHost(chat: string, options: string[]) {
      const { sdk, queue, sends, makeSpace } = makeFakeSdk();
      const host = makeHostConfig();
      const held: Array<{ settle: (outcome: 'accepted' | 'refused') => void; fail: (err: Error) => void }> = [];
      host.config.onAction = (questionId, option, userId) => {
        host.actions.push({ questionId, option, userId });
        return new Promise((resolve, reject) => held.push({ settle: resolve, fail: reject })) as never;
      };
      const adapter = createPhotonAdapter(
        { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
        { loadSpectrum: async () => sdk },
      );
      await adapter.setup(host.config);
      const ask = (questionId: string, choices = options) =>
        adapter.deliver(chat, null, {
          kind: 'chat',
          content: { type: 'ask_question', questionId, title: 'Deploy?', question: 'Ship it?', options: choices },
        });
      await ask('q1');
      let sent = 0;
      const say = (inChat: string, from: string, text: string) =>
        queue.push([
          inChat.startsWith('+') ? makeSpace(inChat, 'dm', inChat) : makeSpace(inChat, 'group'),
          { id: `m${++sent}`, direction: 'inbound', sender: { id: from }, content: { type: 'text', text } },
        ]);
      // Confirmations only: the question card and read receipts are sends too.
      const confirmations = (label: string) =>
        sends.filter(
          (s) => String(s.builder.payload).includes(label) && !String(s.builder.payload).includes('Ship it?'),
        );
      return { adapter, host, held, ask, say, confirmations };
    }

    it('does not hold up other messages, in that chat or any other', async () => {
      const { adapter, host, held, say, confirmations } = await askOnSlowHost('+15551112222', ['Approve']);
      say('+15551112222', '+15551112222', '/approve');
      await waitFor(() => host.actions.length === 1);

      say('+15553334444', '+15553334444', 'hello from another chat');
      say('+15551112222', '+15551112222', 'still here');
      await waitFor(() => host.inbound.length === 2);
      expect(host.inbound.map((i) => i.platformId)).toEqual(['+15553334444', '+15551112222']);

      // The answer is still confirmed once the host accepts it, however late.
      expect(confirmations('Approve')).toHaveLength(0);
      held[0].settle('accepted');
      await waitFor(() => confirmations('Approve').length === 1);
      await adapter.teardown();
    });

    it('hands the answers in one chat to the host one at a time, in the order they came', async () => {
      const { adapter, host, held, say, confirmations } = await askOnSlowHost('group-abc', ['Approve', 'Reject']);
      say('group-abc', '+15550000001', '/approve');
      say('group-abc', '+15550000002', '/reject');
      await waitFor(() => host.actions.length >= 1);
      await new Promise((r) => setTimeout(r, 20));
      // The second answer waits for the host to finish with the first.
      expect(host.actions).toEqual([{ questionId: 'q1', option: 'Approve', userId: '+15550000001' }]);

      // Refused (say, not an approver): the question stays open for the answer behind it.
      held[0].settle('refused');
      await waitFor(() => host.actions.length === 2);
      expect(host.actions[1]).toEqual({ questionId: 'q1', option: 'Reject', userId: '+15550000002' });
      held[1].settle('accepted');
      await waitFor(() => confirmations('Reject').length === 1);
      expect(confirmations('Approve')).toHaveLength(0);
      // Neither answer woke the agent as a plain message.
      expect(host.inbound).toHaveLength(0);
      await adapter.teardown();
    });

    it('logs an answer the host fails on, and still takes the next one', async () => {
      const errors = vi.spyOn(log, 'error').mockImplementation(() => {});
      try {
        const { adapter, host, held, say, confirmations } = await askOnSlowHost('+15551112222', ['Approve']);
        say('+15551112222', '+15551112222', '/approve');
        await waitFor(() => host.actions.length === 1);
        const failure = new Error('host is down');
        held[0].fail(failure);
        await waitFor(() => errors.mock.calls.some(([, data]) => data?.err === failure));

        // The question is still open: a retry answers it instead of waking the agent.
        say('+15551112222', '+15551112222', '/approve');
        await waitFor(() => host.actions.length === 2);
        held[1].settle('accepted');
        await waitFor(() => confirmations('Approve').length === 1);
        expect(host.inbound).toHaveLength(0);
        // Logged once, by the adapter: nothing was left for the process-wide handler.
        expect(errors.mock.calls.filter(([, data]) => data?.err === failure)).toHaveLength(1);
        expect(errors.mock.calls.map(([message]) => message)).not.toContain('Unhandled rejection');
        await adapter.teardown();
      } finally {
        errors.mockRestore();
      }
    });

    it('drops an answer still waiting its turn when the adapter stops', async () => {
      const { adapter, host, held, say } = await askOnSlowHost('group-abc', ['Approve', 'Reject']);
      say('group-abc', '+15550000001', '/approve');
      say('group-abc', '+15550000002', '/reject');
      // Messages are read one at a time: once this one is through, the second answer is waiting.
      say('+15553334444', '+15553334444', 'hello from another chat');
      await waitFor(() => host.inbound.length === 1);
      expect(host.actions).toHaveLength(1);

      await adapter.teardown();
      held[0].settle('refused');
      await new Promise((r) => setTimeout(r, 20));
      expect(host.actions).toEqual([{ questionId: 'q1', option: 'Approve', userId: '+15550000001' }]);
    });

    // Choose an existing agent answers by sending a new card, which replaces the question.
    // That agent card keeps the first card's id, so an id check alone would let the answer through.
    it.each([
      ['a new id', 'q2'],
      ['the same id, as the agent card does', 'q1'],
    ])('drops a queued answer once the answer ahead of it replaced the question under %s', async (_, nextId) => {
      const { adapter, host, held, ask, say, confirmations } = await askOnSlowHost('+15551112222', ['Approve']);
      say('+15551112222', '+15551112222', '/approve');
      say('+15551112222', '+15551112222', '/approve');
      // Messages are read one at a time: once this one is through, the second answer is waiting.
      say('+15553334444', '+15553334444', 'hello from another chat');
      await waitFor(() => host.inbound.length === 1);
      await ask(nextId, ['Main agent']);
      held[0].settle('accepted');
      await waitFor(() => confirmations('Approve').length === 1);
      await new Promise((r) => setTimeout(r, 20));
      expect(host.actions).toEqual([{ questionId: 'q1', option: 'Approve', userId: '+15551112222' }]);
      expect(confirmations('Approve')).toHaveLength(1);
      expect(host.inbound).toHaveLength(1);
      await adapter.teardown();
    });

    it.each([
      ['a new id', 'q2'],
      ['the same id, as the agent card does', 'q1'],
    ])(
      'leaves a newer question under %s open when an answer to the one before it is accepted late',
      async (_, nextId) => {
        const { adapter, host, held, ask, say, confirmations } = await askOnSlowHost('+15551112222', ['Approve']);
        say('+15551112222', '+15551112222', '/approve');
        await waitFor(() => host.actions.length === 1);
        // The next question arrives in the chat while the host still has the first answer.
        await ask(nextId, ['Main agent']);
        held[0].settle('accepted');
        await waitFor(() => confirmations('Approve').length === 1);

        // Only the new card's options answer it, so the first question can't be the one left open.
        say('+15551112222', '+15551112222', '/main-agent');
        await waitFor(() => host.actions.length === 2 || host.inbound.length === 1);
        expect(host.actions[1]).toEqual({ questionId: nextId, option: 'Main agent', userId: '+15551112222' });
        expect(host.inbound).toHaveLength(0);
        await adapter.teardown();
      },
    );
  });

  it('sends a tapback reaction using the raw Photon id and emoji', async () => {
    const { sdk, reacted } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    await adapter.deliver('group-abc', null, {
      kind: 'chat',
      content: { operation: 'reaction', messageId: 'm9:ag-1234-abcd', emoji: 'thumbs_up' },
    });
    expect(reacted).toEqual([{ messageId: 'm9', emoji: '👍' }]);
    await adapter.teardown();
  });

  it('sends every file, then fails delivery when one attachment did not send', async () => {
    const { sdk, sends } = makeFakeSdk();
    const real = sdk.spectrum.attachment;
    sdk.spectrum.attachment = (p, opts) => {
      if (opts?.name === 'bad.png') throw new Error('upload refused');
      return real(p, opts);
    };
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    const errSpy = vi.spyOn(log, 'error').mockImplementation(() => {});
    await expect(
      adapter.deliver('+15551112222', null, {
        kind: 'chat',
        content: { text: 'caption' },
        files: [
          { filename: 'bad.png', data: Buffer.from('x') },
          { filename: 'good.png', data: Buffer.from('y') },
        ],
      }),
    ).rejects.toThrow(/1 of 2 attachment\(s\) failed to send: bad\.png/);
    expect(sends.map((s) => s.builder.kind)).toEqual(['attachment']);
    errSpy.mockRestore();
    await adapter.teardown();
  });

  it('fails delivery when the reaction target cannot be resolved', async () => {
    const { sdk } = makeFakeSdk({ missingReactionTarget: true });
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    await expect(
      adapter.deliver('group-abc', null, {
        kind: 'chat',
        content: { operation: 'reaction', messageId: 'missing:ag-1234-abcd', emoji: 'thumbs_up' },
      }),
    ).rejects.toThrow(/message not found/i);
    await adapter.teardown();
  });

  it('emits a typing indicator', async () => {
    const { sdk, sends } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    await adapter.setTyping!('+15551112222', null);
    expect(sends.some((s) => s.builder.kind === 'typing' && s.builder.payload === 'start')).toBe(true);
    await adapter.teardown();
  });

  it('throws a clear error when the SDK is not installed', async () => {
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      {
        loadSpectrum: async () => {
          throw new Error("Cannot find module 'spectrum-ts'");
        },
      },
    );
    await expect(adapter.setup(host.config)).rejects.toThrow(/spectrum-ts.*not installed|add-imessage/i);
    expect(adapter.isConnected()).toBe(false);
  });

  it('stops the app on teardown', async () => {
    const { sdk, stop } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    await adapter.teardown();
    expect(stop).toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Real-SDK integration
// ---------------------------------------------------------------------------
//
// The mocked-SDK tests above exercise handwritten structural typings, which
// can silently drift from the real package. This block imports the actually
// installed `spectrum-ts` and asserts every part of the surface the adapter
// consumes. It runs wherever /add-imessage (hosted) has installed the pin —
// including the upgrade flow's `vitest run src/channels/imessage.test.ts` —
// and skips on checkouts without the package (it is deliberately not a
// dependency of this branch).

let realSpectrum: Record<string, unknown> | null = null;
let realProvider: Record<string, unknown> | null = null;
try {
  const spectrumSpec: string = 'spectrum-ts';
  const imessageSpec: string = 'spectrum-ts/providers/imessage';
  realSpectrum = (await import(spectrumSpec)) as Record<string, unknown>;
  realProvider = (await import(imessageSpec)) as Record<string, unknown>;
} catch {
  // Package not installed — integration block skips below.
}

describe.skipIf(!realSpectrum)('spectrum-ts SDK integration (real pinned package)', () => {
  it('is the major version the adapter targets (v11)', async () => {
    const { createRequire } = await import('module');
    const req = createRequire(import.meta.url);
    const pkgPath = path.join(path.dirname(req.resolve('spectrum-ts')), '..', 'package.json');
    const version = String(JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).version);
    // Keep in sync with the /add-imessage pin (spectrum-ts@11.x). v10 renamed
    // Spectrum()'s `providers` key to `platforms`; a different major here means
    // the adapter's structural typings need re-reconciling.
    expect(version.split('.')[0]).toBe('11');
  });

  it('exposes every module export the adapter consumes', () => {
    const mod = realSpectrum!;
    for (const fn of ['Spectrum', 'text', 'markdown', 'typing', 'read', 'attachment', 'voice'] as const) {
      expect(typeof mod[fn], `spectrum-ts export ${fn}`).toBe('function');
    }
  });

  it('exposes the imessage provider with a callable config()', () => {
    const imessage = realProvider!.imessage as { (app: unknown): unknown; config: () => unknown };
    expect(typeof imessage).toBe('function');
    expect(typeof imessage.config).toBe('function');
    expect(imessage.config()).toBeDefined();
  });

  it('builds the outbound content the adapter sends', () => {
    const mod = realSpectrum! as {
      text: (s: string) => unknown;
      markdown: (s: string) => unknown;
      typing: (state: 'start' | 'stop') => unknown;
    };
    // The exact builder shapes are the SDK's business — the adapter only
    // requires that they are constructible and land in space.send() as-is.
    expect(mod.text('hello')).toBeDefined();
    expect(mod.markdown('**hello**')).toBeDefined();
    expect(mod.typing('start')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Local backend (@spectrum-ts/imessage-local)
// ---------------------------------------------------------------------------

describe('localDmAddress', () => {
  it('strips any service prefix from a DM chat guid', () => {
    expect(localDmAddress('iMessage;-;+15551112222')).toBe('+15551112222');
    expect(localDmAddress('any;-;+15551112222')).toBe('+15551112222');
    expect(localDmAddress('SMS;-;+15551112222')).toBe('+15551112222');
    expect(localDmAddress('RCS;-;+15551112222')).toBe('+15551112222');
    expect(localDmAddress('iMessage;-;someone@example.com')).toBe('someone@example.com');
  });

  it('passes a bare address through', () => {
    expect(localDmAddress('+15551112222')).toBe('+15551112222');
    expect(localDmAddress('someone@example.com')).toBe('someone@example.com');
  });

  it('returns null for group guids and empty input', () => {
    expect(localDmAddress('iMessage;+;chat123456')).toBeNull();
    expect(localDmAddress('any;+;chat123456')).toBeNull();
    expect(localDmAddress('')).toBeNull();
    expect(localDmAddress(undefined)).toBeNull();
  });
});

describe('resolveLocalSpaceIdentity', () => {
  const send = async () => ({});

  it('keys a DM on the bare address, whatever the service prefix', () => {
    const space: SpectrumSpace = { id: 'SMS;-;+15551112222', type: 'dm', phone: '', send };
    expect(resolveLocalSpaceIdentity(space, {})).toEqual({ platformId: '+15551112222', isGroup: false });
  });

  it('keys a group on its chat guid', () => {
    const space: SpectrumSpace = { id: 'iMessage;+;chat123', type: 'group', phone: '', send };
    expect(resolveLocalSpaceIdentity(space, {})).toEqual({ platformId: 'iMessage;+;chat123', isGroup: true });
  });

  it('falls back to the sender address for a DM without a usable id', () => {
    expect(resolveLocalSpaceIdentity(undefined, { sender: { id: '+15551112222' } })).toEqual({
      platformId: '+15551112222',
      isGroup: false,
    });
    expect(resolveLocalSpaceIdentity(undefined, {})).toBeNull();
  });
});

describe('local adapter (mocked SDK)', () => {
  const LOCAL = { backend: 'local', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 } as const;

  /** The fake SDK, with the local provider's space ids and Spectrum() options recorded. */
  function makeLocalSdk() {
    const fake = makeFakeSdk();
    const spectrumOpts: unknown[] = [];
    const created: string[] = [];
    const app: SpectrumApp = { messages: fake.queue, stop: fake.stop };
    fake.sdk.spectrum.Spectrum = async (opts) => {
      spectrumOpts.push(opts);
      return app;
    };
    fake.sdk.imessage = Object.assign(
      (_app: SpectrumApp) => ({
        space: {
          // Like @spectrum-ts/imessage-local: a DM space is `any;-;<address>`.
          create: async (target: string) => {
            created.push(target);
            return fake.makeSpace(`any;-;${target}`, 'dm', '');
          },
          get: async (id: string) => fake.makeSpace(id, id.includes(';+;') ? 'group' : 'dm', ''),
        },
      }),
      { config: () => ({ platform: 'local_imessage' }) },
    );
    return { ...fake, spectrumOpts, created };
  }

  it('starts Spectrum with providers and no Photon project', async () => {
    const { sdk, spectrumOpts } = makeLocalSdk();
    const adapter = createPhotonAdapter(LOCAL, { loadSpectrum: async () => sdk });
    await adapter.setup(makeHostConfig().config);
    expect(spectrumOpts).toEqual([
      { providers: [{ platform: 'local_imessage' }], options: { flattenGroups: true }, telemetry: false },
    ]);
    await adapter.teardown();
  });

  it('routes an inbound DM under the bare address and sends no read receipt', async () => {
    const { sdk, queue, sends } = makeLocalSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(LOCAL, { loadSpectrum: async () => sdk });
    await adapter.setup(host.config);

    const space: SpectrumSpace = { id: 'iMessage;-;+15551112222', type: 'dm', phone: '', send: async () => ({}) };
    queue.push([space, { id: 'm1', sender: { id: '+15551112222' }, content: { type: 'text', text: 'hi' } }]);

    await waitFor(() => host.inbound.length === 1);
    const { platformId, msg } = host.inbound[0];
    expect(platformId).toBe('+15551112222');
    expect(msg.isMention).toBe(true);
    expect((msg.content as { senderId: string }).senderId).toBe('imessage:+15551112222');
    expect(sends.filter((s) => s.builder.kind === 'read')).toEqual([]);
    await adapter.teardown();
  });

  it('cold-sends plain text to a bare address via space.create', async () => {
    const { sdk, sends, created } = makeLocalSdk();
    const adapter = createPhotonAdapter(LOCAL, { loadSpectrum: async () => sdk });
    await adapter.setup(makeHostConfig().config);

    await adapter.deliver('+15551112222', null, { kind: 'chat', content: { text: '**hello**' } });
    expect(created).toEqual(['+15551112222']);
    expect(sends).toEqual([{ spaceId: 'any;-;+15551112222', builder: { kind: 'text', payload: '**hello**' } }]);
    await adapter.teardown();
  });

  it('resolves a group by its chat guid via space.get', async () => {
    const { sdk, sends, created } = makeLocalSdk();
    const adapter = createPhotonAdapter(LOCAL, { loadSpectrum: async () => sdk });
    await adapter.setup(makeHostConfig().config);

    await adapter.deliver('iMessage;+;chat123', null, { kind: 'chat', content: { text: 'hi all' } });
    expect(created).toEqual([]);
    expect(sends[0].spaceId).toBe('iMessage;+;chat123');
    await adapter.teardown();
  });

  it('renders ask_question without markdown', async () => {
    const { sdk, sends } = makeLocalSdk();
    const adapter = createPhotonAdapter(LOCAL, { loadSpectrum: async () => sdk });
    await adapter.setup(makeHostConfig().config);

    await adapter.deliver('+15551112222', null, {
      kind: 'chat',
      content: { type: 'ask_question', questionId: 'q1', title: 'Approve?', question: 'Install x', options: ['Yes'] },
    });
    expect(sends[0].builder.kind).toBe('text');
    expect(String(sends[0].builder.payload).startsWith('Approve?\n\nInstall x')).toBe(true);
    await adapter.teardown();
  });

  it('drops reactions with a warning instead of failing delivery', async () => {
    const { sdk, sends, reacted } = makeLocalSdk();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const adapter = createPhotonAdapter(LOCAL, { loadSpectrum: async () => sdk });
    await adapter.setup(makeHostConfig().config);

    await expect(
      adapter.deliver('+15551112222', null, {
        kind: 'chat',
        content: { operation: 'reaction', messageId: 'm1', emoji: 'thumbs_up' },
      }),
    ).resolves.toBeUndefined();
    expect(reacted).toEqual([]);
    expect(sends).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('tapbacks are not supported'), expect.anything());
    warn.mockRestore();
    await adapter.teardown();
  });

  it('sends no typing indicator', async () => {
    const { sdk, sends } = makeLocalSdk();
    const adapter = createPhotonAdapter(LOCAL, { loadSpectrum: async () => sdk });
    await adapter.setup(makeHostConfig().config);

    await adapter.setTyping!('+15551112222', null);
    expect(sends).toEqual([]);
    await adapter.teardown();
  });

  it('names the local packages when the SDK is missing', async () => {
    const adapter = createPhotonAdapter(LOCAL, {
      loadSpectrum: async () => {
        throw new Error('Cannot find module');
      },
    });
    await expect(adapter.setup(makeHostConfig().config)).rejects.toThrow('@spectrum-ts/imessage-local');
  });
});

let realLocalCore: Record<string, unknown> | null = null;
let realLocalProvider: Record<string, unknown> | null = null;
try {
  const coreSpec: string = '@spectrum-ts/core';
  const providerSpec: string = '@spectrum-ts/imessage-local';
  realLocalCore = (await import(coreSpec)) as Record<string, unknown>;
  realLocalProvider = (await import(providerSpec)) as Record<string, unknown>;
} catch {
  // Packages not installed — integration block skips below.
}

describe.skipIf(!realLocalCore || !realLocalProvider)(
  '@spectrum-ts/imessage-local integration (real pinned package)',
  () => {
    it('is the major version the adapter targets (v12)', async () => {
      const { createRequire } = await import('module');
      const req = createRequire(import.meta.url);
      const pkgPath = path.join(path.dirname(req.resolve('@spectrum-ts/core')), '..', 'package.json');
      // Keep in sync with the /add-imessage (Local) pin. Spectrum() takes
      // `providers` in v12, unlike the hosted spectrum-ts 11's `platforms`.
      expect(String(JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).version).split('.')[0]).toBe('12');
    });

    it('exposes every export the adapter consumes', () => {
      for (const fn of ['Spectrum', 'text', 'attachment'] as const) {
        expect(typeof realLocalCore![fn], `@spectrum-ts/core export ${fn}`).toBe('function');
      }
      const provider = realLocalProvider!.localIMessage as { config?: () => unknown };
      expect(typeof provider).toBe('function');
      expect(typeof provider.config).toBe('function');
    });
  },
);

describe('createPhotonAdapter inline replies', () => {
  const dm = (getMessage?: SpectrumSpace['getMessage']): SpectrumSpace => ({
    id: '+15551112222',
    type: 'dm',
    phone: '+15551112222',
    send: async () => ({}),
    ...(getMessage && { getMessage }),
  });
  const reply = (target: Record<string, unknown>): SpectrumMessage => ({
    id: 'm-reply',
    direction: 'inbound',
    sender: { id: '+15551112222' },
    content: { type: 'reply', target, content: { type: 'text', text: 'what did you mean?' } } as never,
  });
  async function run(space: SpectrumSpace, message: SpectrumMessage) {
    const { sdk, queue } = makeFakeSdk();
    const host = makeHostConfig();
    const adapter = createPhotonAdapter(
      { projectId: 'p', projectSecret: 's', markdown: true, telemetry: false, maxInlineAttachmentBytes: 1000 },
      { loadSpectrum: async () => sdk },
    );
    await adapter.setup(host.config);
    queue.push([space, message]);
    await waitFor(() => host.inbound.length === 1);
    await adapter.teardown();
    return host.inbound[0].msg.content as { text: string; replyTo?: unknown };
  }

  it('looks up the quoted message and passes it as replyTo', async () => {
    const getMessage = vi.fn(async (id: string) => ({
      id,
      direction: 'outbound',
      content: { type: 'text', text: 'Run it at 8 PM.' },
    }));
    const content = await run(dm(getMessage), reply({ id: 'q1', content: { type: 'custom' } }));
    expect(getMessage).toHaveBeenCalledWith('q1');
    expect(content.text).toBe('what did you mean?');
    expect(content.replyTo).toEqual({ id: 'q1', sender: 'you', text: 'Run it at 8 PM.' });
  });

  it('attributes a quoted inbound DM message to the other person', async () => {
    const content = await run(
      dm(async () => undefined),
      reply({ id: 'q3', direction: 'inbound', content: { type: 'text', text: 'my earlier text' } }),
    );
    expect(content.replyTo).toEqual({ id: 'q3', sender: '+15551112222', text: 'my earlier text' });
  });

  it('still delivers the reply with just the id when the lookup fails', async () => {
    const content = await run(
      dm(async () => {
        throw new Error('unsupported');
      }),
      reply({ id: 'q2', content: { type: 'custom' } }),
    );
    expect(content.text).toBe('what did you mean?');
    expect(content.replyTo).toEqual({ id: 'q2' });
  });
});
