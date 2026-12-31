import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelAdapter, ChannelRegistration, ChannelSetup } from './adapter.js';

const fixture = vi.hoisted(() => ({
  registrations: new Map<string, ChannelRegistration>(),
  handlers: new Map<string, (event: Record<string, unknown>) => unknown>(),
  send: vi.fn(async (_jid: string, _message: Record<string, unknown>): Promise<unknown> => ({ key: { id: 'sent' } })),
  flushDevices: vi.fn(),
  failSockets: false,
  download: vi.fn(async () => Buffer.from('ogg')),
  writeFile: vi.fn(),
}));
vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (name: string, registration: ChannelRegistration) =>
    fixture.registrations.set(name, registration),
}));
vi.mock('../env.js', () => ({ readEnvFile: () => ({ WHATSAPP_ENABLED: 'true', ASSISTANT_HAS_OWN_NUMBER: 'true' }) }));
vi.mock('fs', () => ({ default: { existsSync: () => false, mkdirSync: vi.fn(), writeFileSync: fixture.writeFile } }));
vi.mock('@whiskeysockets/baileys', () => ({
  downloadMediaMessage: fixture.download,
  makeWASocket: () => ({
    ev: {
      on: (event: string, handler: (event: Record<string, unknown>) => unknown) => fixture.handlers.set(event, handler),
    },
    sendMessage: fixture.send,
    userDevicesCache: { flushAll: fixture.flushDevices },
    sendPresenceUpdate: async () => {},
    groupFetchAllParticipating: async () => ({}),
    end: vi.fn(),
  }),
  useMultiFileAuthState: async () => {
    if (fixture.failSockets) throw new Error('no connection');
    return { state: { creds: { me: { id: 'bot' } }, keys: {} }, saveCreds: vi.fn() };
  },
  makeCacheableSignalKeyStore: () => ({}),
  normalizeMessageContent: (message: unknown) => message,
  Browsers: { macOS: () => [] },
  DisconnectReason: { loggedOut: 401 },
}));
import { log } from '../log.js';
import './whatsapp.js';

afterEach(() => {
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

// The host records a normal return from deliver() as delivered and retries a throw.
describe('a send that fails', () => {
  const refused = () => Object.assign(new Error('not-acceptable'), { data: 406 });
  const closed = () => Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } });
  const connection = (state: 'open' | 'close') => fixture.handlers.get('connection.update')!({ connection: state });
  const text = { kind: 'chat', content: { text: 'hello' } };
  const withFile = { ...text, files: [{ filename: 'a.pdf', data: Buffer.from('x') }] };
  const sentTexts = () => fixture.send.mock.calls.map(([, message]) => message.text ?? message.caption);
  let adapter: ChannelAdapter;

  beforeEach(async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('2.3000.123456')),
    );
    vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as never);
    fixture.flushDevices.mockReset();
    fixture.send.mockReset().mockResolvedValue({ key: { id: 'sent' } });
    adapter = (await fixture.registrations.get('whatsapp')!.factory())!;
    const setup = adapter.setup({
      onAction: vi.fn(),
      onInbound: vi.fn(),
      onMetadata: vi.fn(),
    } as unknown as ChannelSetup);
    await vi.waitFor(() => expect(fixture.handlers.has('connection.update')).toBe(true));
    connection('open');
    await setup;
  });
  afterEach(() => adapter.teardown());

  function drop() {
    const close = fixture.handlers.get('connection.update')!;
    fixture.handlers.clear();
    close({ connection: 'close' });
  }
  async function reopen() {
    await vi.waitFor(() => expect(fixture.handlers.has('connection.update')).toBe(true));
    fixture.send.mockReset().mockResolvedValue({ key: { id: 'sent' } });
    connection('open');
  }

  it('is tried again with a fresh device list after a 406', async () => {
    fixture.send.mockImplementation(async () => {
      if (fixture.flushDevices.mock.calls.length === 0) throw refused();
      return { key: { id: 'sent' } };
    });
    await expect(adapter.deliver('a@s.whatsapp.net', null, text)).resolves.toBe('sent');
    expect(fixture.send).toHaveBeenCalledTimes(2);
  });

  it('is thrown when WhatsApp keeps refusing it', async () => {
    fixture.send.mockRejectedValue(refused());
    await expect(adapter.deliver('a@s.whatsapp.net', null, text)).rejects.toThrow('not-acceptable');
    await expect(adapter.deliver('a@s.whatsapp.net', null, withFile)).rejects.toThrow('attachment');
  });

  it('is thrown, not repeated, after any other error', async () => {
    fixture.send.mockRejectedValue(new Error('Timed Out'));
    await expect(adapter.deliver('a@s.whatsapp.net', null, text)).rejects.toThrow('Timed Out');
    expect(fixture.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a text', text],
    ['the text of a message with a file', withFile],
  ])('sends %s after the reconnect when the socket was closing', async (_name, message) => {
    fixture.send.mockRejectedValue(closed());
    await expect(adapter.deliver('a@s.whatsapp.net', null, message)).resolves.toBeUndefined();
    drop();
    await reopen();
    await vi.waitFor(() => expect(sentTexts()).toEqual(['hello']));
  });

  it('is thrown when the reconnect came first, so the host sends it on the new socket', async () => {
    let fail!: (err: Error) => void;
    fixture.send.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
    const delivery = adapter.deliver('a@s.whatsapp.net', null, text);
    drop();
    await reopen();
    fail(closed());
    await expect(delivery).rejects.toThrow('Connection Closed');
  });

  it('keeps its place in the queue when the connection drops during the flush', async () => {
    drop();
    await adapter.deliver('a@s.whatsapp.net', null, text);
    await vi.waitFor(() => expect(fixture.handlers.has('connection.update')).toBe(true));
    fixture.send.mockRejectedValue(closed());
    connection('open');
    await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(1));
    drop();
    await reopen();
    await vi.waitFor(() => expect(sentTexts()).toEqual(['hello']));
  });

  it('goes out on the new socket when the old one fails after the reconnect', async () => {
    drop();
    await adapter.deliver('a@s.whatsapp.net', null, text);
    await vi.waitFor(() => expect(fixture.handlers.has('connection.update')).toBe(true));
    let fail!: (err: Error) => void;
    fixture.send.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
    connection('open');
    drop();
    await reopen();
    fail(closed());
    await vi.waitFor(() => expect(sentTexts()).toEqual(['hello']));
  });

  it('does not hold up the rest of the queue when it is refused', async () => {
    drop();
    await adapter.deliver('refuses@s.whatsapp.net', null, text);
    await adapter.deliver('a@s.whatsapp.net', null, { kind: 'chat', content: { text: 'next' } });
    await vi.waitFor(() => expect(fixture.handlers.has('connection.update')).toBe(true));
    fixture.send.mockImplementation(async (jid: string) => {
      if (jid.startsWith('refuses')) throw refused();
      return { key: { id: 'sent' } };
    });
    connection('open');
    await vi.waitFor(() => expect(sentTexts()).toEqual(['hello', 'hello', 'next']));
  });

  describe('when nothing will reconnect', () => {
    const logOut = () =>
      fixture.handlers.get('connection.update')!({
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 401 } } },
      });
    const logged = () => vi.spyOn(log, 'error').mockClear();

    it.each([
      ['a text', text],
      ['the text of a message with a file', withFile],
    ])('is thrown after a logout, for %s', async (_name, message) => {
      logOut();
      fixture.send.mockRejectedValue(closed());
      await expect(adapter.deliver('a@s.whatsapp.net', null, message)).rejects.toThrow('will not reconnect');
    });

    it('is thrown when the logout cuts it off', async () => {
      let fail!: (err: Error) => void;
      fixture.send.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
      const delivery = expect(adapter.deliver('a@s.whatsapp.net', null, text)).rejects.toThrow('will not reconnect');
      logOut();
      fail(closed());
      await delivery;
    });

    it('is queued through one failed reconnect, and thrown after the second', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      fixture.failSockets = true;
      const errors = logged();
      try {
        connection('close');
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(adapter.deliver('a@s.whatsapp.net', null, text)).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(adapter.deliver('a@s.whatsapp.net', null, text)).rejects.toThrow('will not reconnect');
        expect(errors).toHaveBeenCalledWith('Queued WhatsApp messages may not have been sent', {
          reason: 'reconnect failed',
          chats: ['a@s.whatsapp.net'],
        });
      } finally {
        fixture.failSockets = false;
        vi.useRealTimers();
      }
    });

    it('is thrown during shutdown, also when the shutdown cuts it off', async () => {
      fixture.send.mockImplementationOnce(async () => {
        await adapter.teardown();
        throw closed();
      });
      await expect(adapter.deliver('a@s.whatsapp.net', null, text)).rejects.toThrow('shutting down');
      await expect(adapter.deliver('a@s.whatsapp.net', null, text)).rejects.toThrow('shutting down');
    });

    it.each([
      ['logged out', logOut],
      ['shutdown', () => adapter.teardown()],
    ])('says in the log which chats lose a queued text (%s)', async (reason, end) => {
      drop();
      await adapter.deliver('a@s.whatsapp.net', null, text);
      await vi.waitFor(() => expect(fixture.handlers.has('connection.update')).toBe(true));
      const errors = logged();
      await end();
      expect(errors).toHaveBeenCalledWith('Queued WhatsApp messages may not have been sent', {
        reason,
        chats: ['a@s.whatsapp.net'],
      });
      await adapter.teardown();
      expect(errors.mock.calls.filter(([message]) => message.startsWith('Queued'))).toHaveLength(1);
    });
  });
});
