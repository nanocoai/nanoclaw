import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelRegistration, ChannelSetup } from './adapter.js';

const fixture = vi.hoisted(() => ({
  registrations: new Map<string, ChannelRegistration>(),
  handlers: new Map<string, (event: Record<string, unknown>) => unknown>(),
  send: vi.fn(async () => ({ key: { id: 'sent' } })),
}));
vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (name: string, registration: ChannelRegistration) =>
    fixture.registrations.set(name, registration),
}));
vi.mock('../env.js', () => ({ readEnvFile: () => ({ WHATSAPP_ENABLED: 'true', ASSISTANT_HAS_OWN_NUMBER: 'true' }) }));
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
  /** Run one upsert batch through a connected adapter; return each inbound content. */
  async function deliverUpsert(messages: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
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
});
