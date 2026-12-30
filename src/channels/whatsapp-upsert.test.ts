import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelAdapter, ChannelRegistration, ChannelSetup } from './adapter.js';

const fixture = vi.hoisted(() => ({
  registrations: new Map<string, ChannelRegistration>(),
  handlers: new Map<string, (event: Record<string, unknown>) => unknown>(),
  send: vi.fn(async () => ({ key: { id: 'sent' } })),
  download: vi.fn(async () => Buffer.from('ogg')),
  writeFile: vi.fn(),
  failSockets: false,
  sockets: 0,
  socketConfig: undefined as
    { userDevicesCache: { get(key: string): unknown; set(key: string, value: unknown): void } } | undefined,
}));
vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (name: string, registration: ChannelRegistration) =>
    fixture.registrations.set(name, registration),
}));
vi.mock('../env.js', () => ({ readEnvFile: () => ({ WHATSAPP_ENABLED: 'true', ASSISTANT_HAS_OWN_NUMBER: 'true' }) }));
vi.mock('fs', () => ({ default: { existsSync: () => false, mkdirSync: vi.fn(), writeFileSync: fixture.writeFile } }));
vi.mock('@whiskeysockets/baileys', () => ({
  downloadMediaMessage: fixture.download,
  makeWASocket: (config: never) => {
    if (fixture.failSockets) throw new Error('no network');
    fixture.socketConfig = config;
    fixture.sockets++;
    return {
      ev: {
        on: (event: string, handler: (event: Record<string, unknown>) => unknown) =>
          fixture.handlers.set(event, handler),
      },
      sendMessage: fixture.send,
      sendPresenceUpdate: async () => {},
      groupFetchAllParticipating: async () => ({}),
      end: vi.fn(),
    };
  },
  useMultiFileAuthState: async () => ({ state: { creds: { me: { id: 'bot' } }, keys: {} }, saveCreds: vi.fn() }),
  makeCacheableSignalKeyStore: () => ({}),
  normalizeMessageContent: (message: unknown) => message,
  Browsers: { macOS: () => [] },
  DisconnectReason: { loggedOut: 401 },
}));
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

describe('deliver() when WhatsApp refuses a send or the connection goes', () => {
  const CHAT = 'c@g.us';
  const OK = { key: { id: 'sent' } };
  const refusal = () => Object.assign(new Error('not-acceptable'), { data: 406 });
  const closed = () => Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } });
  const text = (markdown: string) => ({ kind: 'chat', content: { markdown } });
  const withFile = (markdown?: string) => ({
    kind: 'chat',
    content: markdown === undefined ? {} : { markdown },
    files: [{ filename: 'report.pdf', data: Buffer.from('pdf') }],
  });
  const update = (connection: string) => fixture.handlers.get('connection.update')!({ connection });
  const sentTexts = () =>
    (fixture.send.mock.calls as unknown as Array<[string, { text?: string }]>).map(([, payload]) => payload.text);
  const onAction = vi.fn(async () => 'accepted');
  let adapter: ChannelAdapter;

  beforeEach(async () => {
    onAction.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('2.3000.123456')),
    );
    vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as never);
    adapter = (await fixture.registrations.get('whatsapp')!.factory())!;
    const setup = adapter.setup({ onAction, onInbound: vi.fn(), onMetadata: vi.fn() } as never);
    await vi.waitFor(() => expect(fixture.handlers.has('messages.upsert')).toBe(true));
    update('open');
    await setup;
    fixture.send.mockReset().mockResolvedValue(OK);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await adapter.teardown();
    fixture.send.mockReset().mockResolvedValue(OK);
  });

  /** The socket reports its close, and the adapter builds a new one. */
  async function drop(): Promise<void> {
    const before = fixture.sockets;
    update('close');
    await vi.waitFor(() => expect(fixture.sockets).toBe(before + 1));
    await vi.advanceTimersByTimeAsync(0);
  }

  /** Drop, then open again, which flushes the queue. */
  async function reconnect(): Promise<void> {
    await drop();
    update('open');
    await vi.advanceTimersByTimeAsync(0);
  }

  it('throws a text refused with 406 every time, after the retries, and does not queue it', async () => {
    fixture.send.mockRejectedValue(refusal());
    const delivery = expect(adapter.deliver(CHAT, null, text('hello'))).rejects.toThrow('not-acceptable');
    await vi.advanceTimersByTimeAsync(30_000);
    await delivery;
    expect(fixture.send).toHaveBeenCalledTimes(4);

    fixture.send.mockClear().mockResolvedValue(OK);
    await reconnect();
    expect(sentTexts()).toEqual([]);
  });

  it('queues a text that fails with 428 while the adapter still reads as connected, and sends it once', async () => {
    fixture.send.mockRejectedValue(closed());
    await expect(adapter.deliver(CHAT, null, text('hello'))).resolves.toBeUndefined();
    expect(fixture.send).toHaveBeenCalledTimes(1);

    fixture.send.mockClear().mockResolvedValue(OK);
    await reconnect();
    expect(sentTexts()).toEqual(['hello']);
  });

  it('queues a text whose retry after a 406 finds the socket closing', async () => {
    fixture.send.mockRejectedValueOnce(refusal()).mockRejectedValue(closed());
    const delivery = adapter.deliver(CHAT, null, text('hello'));
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(delivery).resolves.toBeUndefined();

    fixture.send.mockClear().mockResolvedValue(OK);
    await reconnect();
    expect(sentTexts()).toEqual(['hello']);
  });

  it('queues a text whose socket drops between a 406 and its retry, and sends it once', async () => {
    fixture.send.mockRejectedValueOnce(refusal());
    const delivery = adapter.deliver(CHAT, null, text('hello'));
    await drop();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(delivery).resolves.toBeUndefined();
    expect(fixture.send).toHaveBeenCalledTimes(1);

    fixture.send.mockClear().mockResolvedValue(OK);
    update('open');
    await vi.advanceTimersByTimeAsync(0);
    expect(sentTexts()).toEqual(['hello']);
  });

  it.each(['offline', 'closing'])(
    'sends the text of a message with a file after the reconnect when %s',
    async (state) => {
      fixture.send.mockRejectedValue(closed());
      if (state === 'offline') await drop();
      await expect(adapter.deliver(CHAT, null, withFile('see attached'))).resolves.toBeUndefined();

      fixture.send.mockClear().mockResolvedValue(OK);
      await reconnect();
      expect(sentTexts()).toEqual(['see attached']);
    },
  );

  it('still throws when a file with no text fails offline, or a file is refused while connected', async () => {
    fixture.send.mockRejectedValue(closed());
    await expect(adapter.deliver(CHAT, null, withFile())).rejects.toThrow('none of 1 attachment');

    fixture.send.mockRejectedValue(new Error('forbidden'));
    await expect(adapter.deliver(CHAT, null, withFile('see attached'))).rejects.toThrow('none of 1 attachment');
    fixture.send.mockClear().mockResolvedValue(OK);
    await reconnect();
    expect(sentTexts()).toEqual([]);
  });

  async function queueOffline(...texts: string[]): Promise<void> {
    await drop();
    for (const t of texts) await adapter.deliver(CHAT, null, text(t));
    expect(fixture.send).not.toHaveBeenCalled();
  }

  it('retries a queued text that gets a 406 during the flush, in order', async () => {
    await queueOffline('one', 'two');
    fixture.send.mockRejectedValueOnce(refusal()).mockResolvedValue(OK);
    update('open');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sentTexts()).toEqual(['one', 'one', 'two']);
  });

  it('keeps a queued text when the flush meets a closing socket, and drops one refused every time', async () => {
    await queueOffline('one', 'two');
    fixture.send.mockRejectedValueOnce(closed()).mockResolvedValue(OK);
    update('open');
    await vi.advanceTimersByTimeAsync(0);
    expect(sentTexts()).toEqual(['one']);
    fixture.send.mockClear();
    await reconnect();
    expect(sentTexts()).toEqual(['one', 'two']);

    fixture.send.mockClear();
    await queueOffline('bad', 'good');
    fixture.send.mockImplementation((async (_jid: string, payload: { text: string }) => {
      if (payload.text === 'bad') throw refusal();
      return OK;
    }) as never);
    update('open');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sentTexts()).toEqual(['bad', 'bad', 'bad', 'bad', 'good']);
  });

  it('drops cached device lists when it reconnects', async () => {
    const cache = fixture.socketConfig!.userDevicesCache;
    cache.set('user', ['stale']);
    await reconnect();
    expect(cache.get('user')).toBeUndefined();
  });

  // Baileys can leave a send hanging on a dead socket until long after the adapter has reconnected.
  describe('a failure that arrives from the old socket after the reconnect', () => {
    function hangOnce(): (err: unknown) => void {
      let fail!: (err: unknown) => void;
      fixture.send.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
      return (err) => fail(err);
    }

    it('sends a delivered text on the new socket instead of leaving it in the queue', async () => {
      const fail = hangOnce();
      const delivery = adapter.deliver(CHAT, null, text('hello'));
      await reconnect();
      fail(closed());
      await expect(delivery).resolves.toBe('sent');
      expect(sentTexts()).toEqual(['hello', 'hello']);
    });

    it.each([
      ['closed', closed()],
      ['timed out', new Error('Timed Out')],
    ])('carries on with the queue on the new socket (%s)', async (_what, err) => {
      await queueOffline('one', 'two');
      const fail = hangOnce();
      update('open');
      await vi.advanceTimersByTimeAsync(0);
      await reconnect();
      fail(err);
      await vi.advanceTimersByTimeAsync(0);
      expect(sentTexts()).toEqual(['one', 'one', 'two']);
    });

    it('leaves a message with a file to the host, whose retry can send both', async () => {
      const fail = hangOnce();
      const delivery = expect(adapter.deliver(CHAT, null, withFile('see attached'))).rejects.toThrow('none of 1');
      await vi.advanceTimersByTimeAsync(0);
      await reconnect();
      fail(closed());
      await delivery;
      expect(fixture.send).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps the text when a file is refused, the socket is replaced, and the new one is closing', async () => {
    fixture.send.mockRejectedValueOnce(refusal()).mockRejectedValue(closed());
    const delivery = adapter.deliver(CHAT, null, withFile('see attached'));
    await vi.advanceTimersByTimeAsync(0);
    await reconnect();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(delivery).resolves.toBeUndefined();
    fixture.send.mockReset().mockResolvedValue(OK);
    await reconnect();
    expect(sentTexts()).toEqual(['see attached']);
  });

  it('retries a refused file, dropping the cached device lists first', async () => {
    const cache = fixture.socketConfig!.userDevicesCache;
    cache.set('user', ['stale']);
    fixture.send.mockRejectedValueOnce(refusal());
    const delivery = adapter.deliver(CHAT, null, withFile('see attached'));
    await vi.advanceTimersByTimeAsync(2_000);
    await delivery;
    expect(fixture.send).toHaveBeenCalledTimes(2);
    expect(cache.get('user')).toBeUndefined();
  });

  it('shares one set of retry waits between the files of a message, inside the host deadline', async () => {
    fixture.send.mockRejectedValue(refusal());
    const files = ['a.pdf', 'b.pdf', 'c.pdf'].map((filename) => ({ filename, data: Buffer.from('pdf') }));
    const delivery = expect(adapter.deliver(CHAT, null, { kind: 'chat', content: {}, files })).rejects.toThrow(
      'none of 3',
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await delivery;
    expect(fixture.send).toHaveBeenCalledTimes(6);
  });

  it('queues the text when the files fail offline for some other reason, such as the upload', async () => {
    await drop();
    fixture.send.mockRejectedValue(new Error('Media upload failed on all hosts'));
    await expect(adapter.deliver(CHAT, null, withFile('see attached'))).resolves.toBeUndefined();
    fixture.send.mockClear().mockResolvedValue(OK);
    update('open');
    await vi.advanceTimersByTimeAsync(0);
    expect(sentTexts()).toEqual(['see attached']);
  });

  it('holds the queue up once for a chat that refuses everything, not once per message', async () => {
    await drop();
    await adapter.deliver('bad@g.us', null, text('one'));
    await adapter.deliver('bad@g.us', null, text('two'));
    await adapter.deliver(CHAT, null, text('good'));
    fixture.send.mockImplementation((async (jid: string) => {
      if (jid === 'bad@g.us') throw refusal();
      return OK;
    }) as never);
    update('open');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sentTexts()).toEqual(['one', 'one', 'one', 'one', 'two', 'good']);
  });

  it('answers the question on screen while another is still queued, and that one once it is sent', async () => {
    const ask = (questionId: string) =>
      adapter.deliver(CHAT, null, {
        kind: 'chat-sdk',
        content: {
          type: 'ask_question',
          questionId,
          title: 'Approve',
          question: 'Allow?',
          options: [{ label: 'Approve', value: 'approve', selectedLabel: 'Approved' }],
        },
      });
    const approve = () =>
      fixture.handlers.get('messages.upsert')!({
        messages: [
          {
            key: { remoteJid: CHAT, participant: 'owner@s.whatsapp.net', id: 'reply' },
            messageTimestamp: 1,
            message: { conversation: '/approve' },
          },
        ],
      });
    const answered = () => (onAction.mock.calls as unknown as Array<[string]>).map(([id]) => id);

    await ask('on-screen');
    await drop();
    await ask('queued');
    await approve();
    expect(answered()).toEqual(['on-screen']);

    await vi.advanceTimersByTimeAsync(0);
    update('open');
    await vi.advanceTimersByTimeAsync(0);
    await approve();
    expect(answered()).toEqual(['on-screen', 'queued']);
  });

  it('starts a chat’s retry waits afresh once a queued text has gone out', async () => {
    await queueOffline('one', 'two');
    for (let i = 0; i < 3; i++) fixture.send.mockRejectedValueOnce(refusal());
    fixture.send.mockResolvedValueOnce(OK).mockRejectedValueOnce(refusal());
    update('open');
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sentTexts()).toEqual(['one', 'one', 'one', 'one', 'two', 'two']);
  });

  it('drops a queued text the new socket itself fails, though its first try was on the old one', async () => {
    await queueOffline('one', 'two');
    fixture.send.mockRejectedValueOnce(refusal()).mockRejectedValueOnce(new Error('Timed Out'));
    update('open');
    await vi.advanceTimersByTimeAsync(0);
    await reconnect();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sentTexts()).toEqual(['one', 'one', 'two']);
  });

  it('tells the host instead of queueing once logged out, for text and for a file with text', async () => {
    fixture.handlers.get('connection.update')!({
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    });
    fixture.send.mockRejectedValue(closed());
    await expect(adapter.deliver(CHAT, null, text('hello'))).rejects.toThrow('will not reconnect');
    await expect(adapter.deliver(CHAT, null, withFile('see attached'))).rejects.toThrow('will not reconnect');
  });

  it('tells the host when the logout comes while a text is being sent', async () => {
    let fail!: (err: unknown) => void;
    fixture.send.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
    const delivery = expect(adapter.deliver(CHAT, null, text('hello'))).rejects.toThrow('will not reconnect');
    fixture.handlers.get('connection.update')!({
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    });
    fail(closed());
    await delivery;
  });

  it('queues through the first failed reconnect, and tells the host once the retry has failed too', async () => {
    fixture.failSockets = true;
    try {
      update('close');
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(adapter.deliver(CHAT, null, text('hello'))).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(adapter.deliver(CHAT, null, text('hello'))).rejects.toThrow('will not reconnect');
    } finally {
      fixture.failSockets = false;
    }
  });

  it('refuses new messages once shut down', async () => {
    await adapter.teardown();
    await expect(adapter.deliver(CHAT, null, text('hello'))).rejects.toThrow('shutting down');
  });

  it('leaves the message to the host, not the queue, once shutting down', async () => {
    fixture.send.mockImplementation((async () => {
      await adapter.teardown();
      throw closed();
    }) as never);
    await expect(adapter.deliver(CHAT, null, text('hello'))).rejects.toThrow('shutting down');
  });
});
