import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChannelRegistration, ChannelSetup } from './adapter.js';

const fixture = vi.hoisted(() => ({
  registrations: new Map<string, ChannelRegistration>(),
  handlers: new Map<string, (event: Record<string, unknown>) => unknown>(),
  send: vi.fn(async (): Promise<{ key: { id: string } }> => ({ key: { id: 'sent' } })),
  env: { WHATSAPP_ENABLED: 'true', ASSISTANT_HAS_OWN_NUMBER: 'true' } as Record<string, string>,
}));
vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (name: string, registration: ChannelRegistration) =>
    fixture.registrations.set(name, registration),
}));
vi.mock('../env.js', () => ({ readEnvFile: () => fixture.env }));
vi.mock('fs', () => ({ default: { existsSync: () => false, mkdirSync: vi.fn(), writeFileSync: vi.fn() } }));
vi.mock('@whiskeysockets/baileys', () => ({
  downloadMediaMessage: async () => Buffer.from('ogg'),
  makeWASocket: () => ({
    ev: {
      on: (event: string, handler: (event: Record<string, unknown>) => unknown) => fixture.handlers.set(event, handler),
    },
    sendMessage: fixture.send,
    sendPresenceUpdate: async () => {},
    groupFetchAllParticipating: async () => ({}),
    user: { id: '15550000000:7@s.whatsapp.net', lid: '9999:7@lid' },
    signalRepository: {
      lidMapping: {
        getPNForLID: async (jid: string) => (jid === '4242@lid' ? '15551234567:3@s.whatsapp.net' : null),
      },
    },
    end: vi.fn(),
  }),
  useMultiFileAuthState: async () => ({ state: { creds: { me: { id: 'bot' } }, keys: {} }, saveCreds: vi.fn() }),
  makeCacheableSignalKeyStore: () => ({}),
  normalizeMessageContent: (message: unknown) => message,
  Browsers: { macOS: () => [] },
  DisconnectReason: {},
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
    expect(attachments).toStrictEqual([
      [{ type: 'voice', name: expect.stringMatching(/^voice-/), localPath: expect.any(String), isVoiceNote: true }],
      [{ type: 'audio', name: expect.stringMatching(/^audio-/), localPath: expect.any(String) }],
    ]);
  } finally {
    await adapter.teardown();
  }
});

describe('quoted replies', () => {
  /**
   * Run one upsert batch through a connected adapter; return each inbound
   * content. `before` runs on the connected adapter first (e.g. to send).
   */
  async function deliverUpsert(
    messages: Array<Record<string, unknown>>,
    before?: (adapter: Awaited<ReturnType<ChannelRegistration['factory']>> & object) => Promise<unknown>,
  ): Promise<Array<Record<string, unknown>>> {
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
      await before?.(adapter);
      await fixture.handlers.get('messages.upsert')!({
        messages: messages.map((message, i) => ({
          key: { remoteJid: 'c@g.us', participant: 'owner@s.whatsapp.net', id: `${i}` },
          messageTimestamp: 1,
          message,
        })),
      });
      return onInbound.mock.calls.map(([, , inbound]) => inbound.content as Record<string, unknown>);
    } finally {
      await adapter.teardown();
    }
  }

  const contextInfo = (quotedMessage: Record<string, unknown>, participant = 'friend@s.whatsapp.net') => ({
    stanzaId: 'QUOTED1',
    participant,
    quotedMessage,
  });

  it('passes a quoted text message as replyTo', async () => {
    const [content] = await deliverUpsert([
      { extendedTextMessage: { text: 'agreed', contextInfo: contextInfo({ conversation: 'lunch at noon?' }) } },
    ]);
    expect(content.text).toBe('agreed');
    expect(content.replyTo).toStrictEqual({ id: 'QUOTED1', sender: 'friend@s.whatsapp.net', text: 'lunch at noon?' });
  });

  it('uses the caption of a quoted media message, and a placeholder when it has none', async () => {
    const contents = await deliverUpsert([
      { extendedTextMessage: { text: 'nice', contextInfo: contextInfo({ imageMessage: { caption: 'the view' } }) } },
      { extendedTextMessage: { text: 'nice', contextInfo: contextInfo({ imageMessage: {} }) } },
      { extendedTextMessage: { text: 'catchy', contextInfo: contextInfo({ audioMessage: { ptt: true } }) } },
      { extendedTextMessage: { text: 'lol', contextInfo: contextInfo({ stickerMessage: {} }) } },
    ]);
    expect(contents.map((c) => (c.replyTo as { text: string }).text)).toStrictEqual([
      'the view',
      '[image]',
      '[audio]',
      '[sticker]',
    ]);
  });

  it('reads the quote from a captioned media reply', async () => {
    const [content] = await deliverUpsert([
      { videoMessage: { caption: 'like this', contextInfo: contextInfo({ conversation: 'how?' }) } },
    ]);
    expect(content.replyTo).toStrictEqual({ id: 'QUOTED1', sender: 'friend@s.whatsapp.net', text: 'how?' });
  });

  it('resolves a LID quoted participant to its phone JID', async () => {
    const [content] = await deliverUpsert([
      { extendedTextMessage: { text: 'yes', contextInfo: contextInfo({ conversation: 'ok?' }, '4242@lid') } },
    ]);
    expect(content.replyTo).toStrictEqual({ id: 'QUOTED1', sender: '15551234567@s.whatsapp.net', text: 'ok?' });
  });

  it('omits the sender, rather than guessing, when the quote names no participant', async () => {
    const [content] = await deliverUpsert([
      {
        extendedTextMessage: {
          text: 'yes',
          contextInfo: { stanzaId: 'QUOTED1', quotedMessage: { conversation: 'ok?' } },
        },
      },
    ]);
    expect(content.replyTo).toStrictEqual({ id: 'QUOTED1', text: 'ok?' });
  });

  it('sets no replyTo on a message that quotes nothing', async () => {
    const contents = await deliverUpsert([
      { conversation: 'plain' },
      // A mention carries contextInfo too, but no stanzaId.
      { extendedTextMessage: { text: '@someone hi', contextInfo: { mentionedJid: ['x@s.whatsapp.net'] } } },
    ]);
    expect(contents).toHaveLength(2);
    for (const content of contents) expect(content).not.toHaveProperty('replyTo');
  });

  describe("quoting the bot's own message", () => {
    const quoting = (contextInfo: Record<string, unknown>) => ({ extendedTextMessage: { text: 'why?', contextInfo } });
    const sendAsBot = (id: string, text: string) => async (adapter: { deliver: (...args: never[]) => unknown }) => {
      fixture.send.mockResolvedValueOnce({ key: { id } });
      await (adapter.deliver as (...args: unknown[]) => Promise<unknown>)('c@g.us', null, {
        kind: 'chat',
        content: { text },
      });
    };

    it('recognises a message the adapter just sent, with or without a participant', async () => {
      const contents = await deliverUpsert(
        [
          quoting({
            stanzaId: 'BOT1',
            participant: '15550000000@s.whatsapp.net',
            quotedMessage: { conversation: 'hi' },
          }),
          quoting({ stanzaId: 'BOT1', quotedMessage: { conversation: 'hi' } }),
        ],
        sendAsBot('BOT1', 'hi'),
      );
      for (const content of contents) {
        expect(content.replyTo).toStrictEqual({ id: 'BOT1', sender: 'Andy', text: 'hi' });
      }
    });

    // No participant on these quotes, so only the recorded id can identify the
    // bot: each test fails if that send path stops calling rememberOwnMessage.
    it('recognises a media message the adapter sent', async () => {
      const [content] = await deliverUpsert(
        [quoting({ stanzaId: 'MEDIA1', quotedMessage: { imageMessage: { caption: 'chart' } } })],
        async (adapter) => {
          fixture.send.mockResolvedValueOnce({ key: { id: 'MEDIA1' } });
          await (adapter.deliver as (...args: unknown[]) => Promise<unknown>)('c@g.us', null, {
            kind: 'chat',
            content: { text: 'chart' },
            files: [{ filename: 'chart.png', data: Buffer.from('png') }],
          });
        },
      );
      expect(fixture.send).toHaveBeenCalledWith('c@g.us', expect.objectContaining({ caption: 'chart' }));
      expect(content.replyTo).toStrictEqual({ id: 'MEDIA1', sender: 'Andy', text: 'chart' });
    });

    it('recognises a queued message the adapter sent on reconnect', async () => {
      const [content] = await deliverUpsert(
        [quoting({ stanzaId: 'QUEUED1', quotedMessage: { conversation: 'later' } })],
        async (adapter) => {
          // The first send fails, so the text is queued; the next open flushes it.
          const before = fixture.send.mock.calls.length;
          fixture.send.mockRejectedValueOnce(new Error('offline'));
          fixture.send.mockResolvedValueOnce({ key: { id: 'QUEUED1' } });
          await (adapter.deliver as (...args: unknown[]) => Promise<unknown>)('c@g.us', null, {
            kind: 'chat',
            content: { text: 'later' },
          });
          fixture.handlers.get('connection.update')!({ connection: 'open' });
          await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(before + 2));
        },
      );
      expect(content.replyTo).toStrictEqual({ id: 'QUEUED1', sender: 'Andy', text: 'later' });
    });

    it('recognises the bot by its phone JID or LID as the quoted participant', async () => {
      const contents = await deliverUpsert([
        quoting({ stanzaId: 'OLD1', participant: '15550000000@s.whatsapp.net', quotedMessage: { conversation: 'a' } }),
        quoting({
          stanzaId: 'OLD2',
          participant: '15550000000:7@s.whatsapp.net',
          quotedMessage: { conversation: 'b' },
        }),
        quoting({ stanzaId: 'OLD3', participant: '9999@lid', quotedMessage: { conversation: 'c' } }),
      ]);
      expect(contents.map((c) => c.replyTo)).toStrictEqual([
        { id: 'OLD1', sender: 'Andy', text: 'a' },
        { id: 'OLD2', sender: 'Andy', text: 'b' },
        { id: 'OLD3', sender: 'Andy', text: 'c' },
      ]);
    });

    it('leaves a quote of another user, or of an unknown 1:1 author, unchanged', async () => {
      const contents = await deliverUpsert([
        quoting({ stanzaId: 'Q1', participant: 'friend@s.whatsapp.net', quotedMessage: { conversation: 'Andy: x' } }),
        quoting({ stanzaId: 'Q2', quotedMessage: { conversation: 'y' } }),
      ]);
      expect(contents.map((c) => c.replyTo)).toStrictEqual([
        { id: 'Q1', sender: 'friend@s.whatsapp.net', text: 'Andy: x' },
        { id: 'Q2', text: 'y' },
      ]);
    });

    describe('in shared mode', () => {
      async function useSharedMode(shared: boolean) {
        fixture.env = { WHATSAPP_ENABLED: 'true', ...(!shared && { ASSISTANT_HAS_OWN_NUMBER: 'true' }) };
        vi.resetModules();
        await import('./whatsapp.js');
      }
      beforeAll(() => useSharedMode(true));
      afterAll(() => useSharedMode(false));

      const own = '15550000000@s.whatsapp.net';

      it('does not treat the own number alone as the bot', async () => {
        const [content] = await deliverUpsert([
          quoting({ stanzaId: 'H1', participant: own, quotedMessage: { conversation: 'from the human' } }),
        ]);
        expect(content.replyTo).toStrictEqual({ id: 'H1', sender: own, text: 'from the human' });
      });

      it('recognises the "Name: " prefix and strips it', async () => {
        const contents = await deliverUpsert([
          quoting({ stanzaId: 'B1', participant: own, quotedMessage: { conversation: 'Andy: done' } }),
          quoting({ stanzaId: 'B2', quotedMessage: { conversation: 'Andy: done' } }),
        ]);
        for (const [i, content] of contents.entries()) {
          expect(content.replyTo).toStrictEqual({ id: `B${i + 1}`, sender: 'Andy', text: 'done' });
        }
      });

      it('ignores the prefix on a message another participant wrote', async () => {
        const [content] = await deliverUpsert([
          quoting({
            stanzaId: 'F1',
            participant: 'friend@s.whatsapp.net',
            quotedMessage: { conversation: 'Andy: hi' },
          }),
        ]);
        expect(content.replyTo).toStrictEqual({ id: 'F1', sender: 'friend@s.whatsapp.net', text: 'Andy: hi' });
      });

      it('recognises a message the adapter just sent and strips its prefix', async () => {
        const [content] = await deliverUpsert(
          [quoting({ stanzaId: 'BOT2', participant: own, quotedMessage: { conversation: 'Andy: sent' } })],
          sendAsBot('BOT2', 'sent'),
        );
        expect(fixture.send).toHaveBeenCalledWith('c@g.us', expect.objectContaining({ text: 'Andy: sent' }));
        expect(content.replyTo).toStrictEqual({ id: 'BOT2', sender: 'Andy', text: 'sent' });
      });
    });
  });
});
