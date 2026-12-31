import { proto } from '@whiskeysockets/baileys';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelAdapter, ChannelRegistration, ChannelSetup } from './adapter.js';

const fixture = vi.hoisted(() => ({
  registrations: new Map<string, ChannelRegistration>(),
  handlers: new Map<string, (event: Record<string, unknown>) => unknown>(),
  send: vi.fn(async () => ({ key: { id: 'sent' } })),
  download: vi.fn(async () => Buffer.from('ogg')),
  writeFile: vi.fn(),
}));
vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (name: string, registration: ChannelRegistration) =>
    fixture.registrations.set(name, registration),
}));
vi.mock('../env.js', () => ({ readEnvFile: () => ({ WHATSAPP_ENABLED: 'true', ASSISTANT_HAS_OWN_NUMBER: 'true' }) }));
vi.mock('fs', () => ({ default: { existsSync: () => false, mkdirSync: vi.fn(), writeFileSync: fixture.writeFile } }));
vi.mock('@whiskeysockets/baileys', async (importOriginal) => ({
  proto: (await importOriginal<typeof import('@whiskeysockets/baileys')>()).proto,
  downloadMediaMessage: fixture.download,
  makeWASocket: () => ({
    ev: {
      on: (event: string, handler: (event: Record<string, unknown>) => unknown) => fixture.handlers.set(event, handler),
    },
    sendMessage: fixture.send,
    sendPresenceUpdate: async () => {},
    groupFetchAllParticipating: async () => ({}),
    end: vi.fn(),
  }),
  useMultiFileAuthState: async () => ({ state: { creds: { me: { id: 'bot' } }, keys: {} }, saveCreds: vi.fn() }),
  makeCacheableSignalKeyStore: () => ({}),
  normalizeMessageContent: (message?: { associatedChildMessage?: { message: unknown } }) =>
    message?.associatedChildMessage?.message ?? message,
  Browsers: { macOS: () => [] },
  DisconnectReason: {},
}));
import './whatsapp.js';

afterEach(() => {
  vi.useRealTimers();
  fixture.handlers.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('dispatches the whole real upsert batch while two host decisions are pending', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('2.3000.123456')),
  );
  vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as never);
  const adapter = (await fixture.registrations.get('whatsapp')!.factory())!;
  const decisions: Array<(value: 'accepted') => void> = [];
  const onAction = vi.fn((_id: string) => new Promise<'accepted'>((resolve) => decisions.push(resolve)));
  const onInbound = vi.fn<ChannelSetup['onInbound']>();
  const setup = adapter.setup({ onAction, onInbound, onMetadata: vi.fn() } as unknown as ChannelSetup);
  await vi.waitFor(() => expect(fixture.handlers.has('messages.upsert')).toBe(true));
  fixture.handlers.get('connection.update')!({ connection: 'open' });
  await setup;
  try {
    for (const id of ['a', 'b']) {
      await adapter.deliver(`${id}@g.us`, null, {
        kind: 'chat-sdk',
        content: {
          type: 'ask_question',
          questionId: id,
          title: 'Approve',
          question: 'Allow?',
          options: [{ label: 'Approve', value: 'approve', selectedLabel: 'Approved' }],
        },
      });
    }
    fixture.send.mockClear();
    const batch = fixture.handlers.get('messages.upsert')!({
      messages: [
        ['a', '/approve'],
        ['c', 'hello'],
        ['b', '/approve'],
        ['a', 'more'],
        ['d', 'last'],
      ].map(([chat, text], i) => ({
        key: { remoteJid: `${chat}@g.us`, participant: 'owner@s.whatsapp.net', id: `${i}` },
        messageTimestamp: 1,
        message: { conversation: text },
      })),
    });
    // Observe before releasing either decision: awaiting a host answer in the
    // actual messages.upsert loop must fail these assertions.
    await vi.waitFor(
      () => {
        expect(onAction).toHaveBeenCalledTimes(2);
        expect(onInbound).toHaveBeenCalledTimes(3);
      },
      { timeout: 500 },
    );
    await batch;
    expect(onInbound.mock.calls.map(([, , message]) => message)).toEqual(
      ['hello', 'more', 'last'].map((text) => expect.objectContaining({ content: expect.objectContaining({ text }) })),
    );
    expect(onAction.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    expect(fixture.send).not.toHaveBeenCalled();
    decisions.forEach((resolve) => resolve('accepted'));
    await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(2));
  } finally {
    decisions.forEach((resolve) => resolve('accepted'));
    await adapter.teardown();
  }
});

it('marks a push-to-talk voice note as a voice note, and leaves other audio alone', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('2.3000.123456')),
  );
  vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as never);
  const adapter = (await fixture.registrations.get('whatsapp')!.factory())!;
  const onInbound = vi.fn<ChannelSetup['onInbound']>();
  const setup = adapter.setup({ onAction: vi.fn(), onInbound, onMetadata: vi.fn() } as unknown as ChannelSetup);
  await vi.waitFor(() => expect(fixture.handlers.has('messages.upsert')).toBe(true));
  fixture.handlers.get('connection.update')!({ connection: 'open' });
  await setup;
  try {
    await fixture.handlers.get('messages.upsert')!({
      messages: [{ ptt: true }, { ptt: false }].map((audioMessage, i) => ({
        key: { remoteJid: 'c@g.us', participant: 'owner@s.whatsapp.net', id: `${i}` },
        messageTimestamp: 1,
        message: { audioMessage },
      })),
    });
    const attachments = onInbound.mock.calls.map(
      ([, , message]) => (message.content as { attachments?: unknown[] }).attachments,
    );
    const data = Buffer.from('ogg').toString('base64');
    expect(attachments).toStrictEqual([
      [{ type: 'voice', name: expect.stringMatching(/^voice-.*\.ogg$/), data, size: 3, isVoiceNote: true }],
      [{ type: 'audio', name: expect.stringMatching(/^audio-.*\.ogg$/), data, size: 3 }],
    ]);
  } finally {
    await adapter.teardown();
  }
});

// The container mounts only the session dir, so the adapter must not stage media
// itself: it hands the bytes to the host, whose extractAttachmentFiles writes them
// into the session inbox and sets localPath.
it('hands inbound media to the host as base64, never as a path of its own', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('2.3000.123456')),
  );
  vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as never);
  const adapter = (await fixture.registrations.get('whatsapp')!.factory())!;
  const onInbound = vi.fn<ChannelSetup['onInbound']>();
  const setup = adapter.setup({ onAction: vi.fn(), onInbound, onMetadata: vi.fn() } as unknown as ChannelSetup);
  await vi.waitFor(() => expect(fixture.handlers.has('messages.upsert')).toBe(true));
  fixture.handlers.get('connection.update')!({ connection: 'open' });
  await setup;
  fixture.download.mockClear();
  fixture.writeFile.mockClear();
  try {
    await fixture.handlers.get('messages.upsert')!({
      messages: [
        { imageMessage: { mimetype: 'image/jpeg', caption: 'look' } },
        { documentMessage: { mimetype: 'application/pdf', fileName: 'report.pdf' } },
        { documentMessage: { mimetype: 'application/pdf', fileName: `${'x'.repeat(300)}.pdf` } },
        { documentMessage: { mimetype: 'video/mp4', fileName: 'huge.mp4', fileLength: 21 * 1024 * 1024 } },
      ].map((message, i) => ({
        key: { remoteJid: 'c@g.us', participant: 'owner@s.whatsapp.net', id: `${i}` },
        messageTimestamp: 1,
        message,
      })),
    });
    const contents = onInbound.mock.calls.map(
      ([, , message]) => message.content as { text: string; attachments?: Array<Record<string, unknown>> },
    );
    const data = Buffer.from('ogg').toString('base64');
    expect(contents[0].attachments).toStrictEqual([
      { type: 'image', name: expect.stringMatching(/^image-.*\.jpg$/), data, size: 3, mimeType: 'image/jpeg' },
    ]);
    expect(contents[1].attachments).toStrictEqual([
      { type: 'document', name: 'report.pdf', data, size: 3, mimeType: 'application/pdf' },
    ]);
    // A name the host could not write would drop the whole message there.
    expect(contents[2].attachments?.[0].name).toMatch(/^document-\d+$/);
    // Too large to carry inline: not downloaded, and the agent is told.
    expect(contents[3].attachments ?? []).toEqual([]);
    expect(contents[3].text).toContain('[document could not be downloaded]');
    expect(fixture.download).toHaveBeenCalledTimes(3);
    expect(fixture.writeFile).not.toHaveBeenCalled();
  } finally {
    await adapter.teardown();
  }
});

describe('a photo sent in HD', () => {
  const { SD_IMAGE_PARENT } = proto.ContextInfo.PairedMediaType;
  const { HD_IMAGE_DUAL_UPLOAD } = proto.MessageAssociation.AssociationType;
  const message = (id: string, content: object, key: object = {}) => ({
    key: { remoteJid: 'c@g.us', participant: 'owner@s.whatsapp.net', id, ...key },
    messageTimestamp: 1,
    message: content,
  });
  const normal = (id: string, caption?: string, key?: object) =>
    message(id, { imageMessage: { caption, contextInfo: { pairedMediaType: SD_IMAGE_PARENT } } }, key);
  const hd = (id: string, parentId: string, caption?: string, key?: object) =>
    message(
      id,
      {
        messageContextInfo: {
          messageAssociation: { associationType: HD_IMAGE_DUAL_UPLOAD, parentMessageKey: { id: parentId } },
        },
        associatedChildMessage: { message: { imageMessage: { caption } } },
      },
      key,
    );
  const text = (id: string, conversation: string, key?: object) => message(id, { conversation }, key);

  let adapter: ChannelAdapter;
  const onAction = vi.fn(async () => 'accepted');
  const onInbound = vi.fn<ChannelSetup['onInbound']>();
  const receive = (...messages: object[]) => fixture.handlers.get('messages.upsert')!({ messages });
  const received = () =>
    onInbound.mock.calls.map(([, , { id, content }]) => {
      const { text, attachments } = content as { text: string; attachments?: Array<{ data: string }> };
      return [id, text, ...(attachments ?? []).map(({ data }) => Buffer.from(data, 'base64').toString())];
    });

  beforeEach(async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('2.3000.123456')),
    );
    vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as never);
    onAction.mockClear();
    onInbound.mockClear();
    fixture.download.mockImplementation((async (msg: { key: { id: string } }) =>
      Buffer.from(`bytes of ${msg.key.id}`)) as never);
    adapter = (await fixture.registrations.get('whatsapp')!.factory())!;
    const setup = adapter.setup({ onAction, onInbound, onMetadata: vi.fn() } as unknown as ChannelSetup);
    await vi.waitFor(() => expect(fixture.handlers.has('messages.upsert')).toBe(true));
    fixture.handlers.get('connection.update')!({ connection: 'open' });
    await setup;
    vi.useFakeTimers();
  });
  afterEach(async () => {
    await adapter.teardown();
    fixture.download.mockImplementation(async () => Buffer.from('ogg'));
  });

  it.each([
    ['normal copy first', [normal('sd', 'look'), hd('hd', 'sd', 'look')]],
    ['HD copy first', [hd('hd', 'sd', 'look'), normal('sd', 'look')]],
  ])('reaches the agent once, in HD (%s)', async (_order, copies) => {
    for (const copy of copies) await receive(copy);
    await vi.runAllTimersAsync();
    expect(received()).toEqual([['sd', 'look', 'bytes of hd']]);
  });

  it('answers a question once when the caption is the answer', async () => {
    await adapter.deliver('c@g.us', null, {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q',
        title: 'Approve',
        question: 'Allow?',
        options: [{ label: 'Approve', value: 'approve' }],
      },
    });
    await receive(normal('sd', '/approve'), hd('hd', 'sd', '/approve'));
    await vi.runAllTimersAsync();
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onInbound).not.toHaveBeenCalled();
  });

  it('falls back to the normal copy when the HD copy is late, and then ignores the HD copy', async () => {
    await receive(normal('sd', 'look'));
    expect(received()).toEqual([]);
    await vi.runAllTimersAsync();
    await receive(hd('hd', 'sd', 'look'));
    await vi.runAllTimersAsync();
    expect(received()).toEqual([['sd', 'look', 'bytes of sd']]);
  });

  it('falls back to the normal copy when the HD copy cannot be downloaded', async () => {
    fixture.download.mockRejectedValueOnce(new Error('gone'));
    await receive(normal('sd', 'look'), hd('hd', 'sd', 'look'));
    await vi.runAllTimersAsync();
    expect(received()).toEqual([['sd', 'look', 'bytes of sd']]);
  });

  it('is not lost when only the HD copy arrives', async () => {
    await receive(hd('hd', 'sd', 'look'));
    await vi.runAllTimersAsync();
    expect(received()).toEqual([['hd', 'look', 'bytes of hd']]);
  });

  it('stays ahead of the next message in its chat, without holding up other chats', async () => {
    await receive(
      normal('sd', 'look'),
      text('other', 'hi', { remoteJid: 'd@g.us' }),
      text('next', 'what is it?'),
      hd('hd', 'sd', 'look'),
    );
    await vi.runAllTimersAsync();
    expect(received()).toEqual([
      ['other', 'hi'],
      ['sd', 'look', 'bytes of sd'],
      ['next', 'what is it?'],
    ]);
  });

  it('stays ahead of the next message while its HD copy is still downloading', async () => {
    fixture.download.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(Buffer.from('slow')), 2000)),
    );
    await receive(normal('sd', 'look'), hd('hd', 'sd', 'look'));
    await vi.advanceTimersByTimeAsync(500);
    void receive(text('next', 'what is it?'));
    await vi.runAllTimersAsync();
    expect(received()).toEqual([
      ['sd', 'look', 'slow'],
      ['next', 'what is it?'],
    ]);
  });

  it('is matched by its link, and several sent together keep their order', async () => {
    await receive(normal('sd1', 'one'), normal('sd2', 'two'), hd('hd2', 'sd2'), hd('hd1', 'sd1'));
    await vi.runAllTimersAsync();
    expect(received()).toEqual([
      ['sd1', 'one', 'bytes of hd1'],
      ['sd2', 'two', 'bytes of hd2'],
    ]);
  });

  it("is never replaced by another sender's photo", async () => {
    await receive(normal('sd', 'look'), hd('hd', 'sd', 'mine', { participant: 'other@s.whatsapp.net' }));
    await vi.runAllTimersAsync();
    expect(received()).toEqual([
      ['sd', 'look', 'bytes of sd'],
      ['hd', 'mine', 'bytes of hd'],
    ]);
  });

  it('is handed over on shutdown instead of being dropped', async () => {
    await receive(normal('sd', 'look'));
    await adapter.teardown();
    expect(received()).toEqual([['sd', 'look', 'bytes of sd']]);
  });

  it('does not delay an ordinary photo', async () => {
    await receive(message('plain', { imageMessage: { caption: 'look' } }));
    expect(received()).toEqual([['plain', 'look', 'bytes of plain']]);
  });
});
