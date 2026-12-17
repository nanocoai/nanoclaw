import { describe, expect, it } from 'vitest';

import type { InboundEvent } from '../../channels/adapter.js';
import { isOutdatedWhatsAppMessage, resolveSender } from './sender-identity.js';

function ev(channelType: string, content: unknown, extra: Partial<InboundEvent> = {}): InboundEvent {
  return {
    channelType,
    platformId: `${channelType}:chat`,
    threadId: null,
    message: {
      id: 'm1',
      kind: 'chat',
      content: typeof content === 'string' ? content : JSON.stringify(content),
      timestamp: '2026-12-17T00:00:00.000Z',
    },
    ...extra,
  };
}

// What the Chat SDK bridge emits: the nested author plus the flat projection
// (src/channels/chat-sdk-bridge.ts), with senderId = author.userId.
function bridge(userId: string | undefined, fullName: string) {
  return { text: 'hi', author: { userId, fullName }, senderId: userId, sender: fullName, senderName: fullName };
}

describe('resolveSender', () => {
  const table: Array<[string, InboundEvent, string | null]> = [
    ['bridge shape with an id', ev('slack', bridge('U123', 'Alice')), 'slack:U123'],
    ['bridge shape with an id only on author', ev('slack', { text: 'hi', author: { userId: 'U123' } }), 'slack:U123'],
    ['bridge shape with a name only', ev('slack', bridge(undefined, 'Alice')), null],
    ['bridge name with a colon', ev('slack', bridge(undefined, 'telegram:42')), null],
    [
      'native senderId',
      ev('signal', { text: 'hi', senderId: 'signal:+15551234567', sender: 'Bob' }),
      'signal:+15551234567',
    ],
    // sender is never an id, on any channel: an old adapter's JID-only message is no one.
    [
      'WhatsApp with the JID in sender only (old adapter)',
      ev('whatsapp', { text: 'hi', sender: '4915@s.whatsapp.net' }),
      null,
    ],
    ['WhatsApp sender that is a name', ev('whatsapp', { text: 'hi', sender: 'Bob' }), null],
    ['DeltaChat with no address (name in sender)', ev('deltachat', { text: 'hi', sender: 'Bob' }), null],
    ['native sender field on a non-WhatsApp channel', ev('telegram', { text: 'hi', sender: 'telegram:42' }), null],
    ['own-prefixed id', ev('telegram', { text: 'hi', senderId: 'telegram:42' }), 'telegram:42'],
    [
      'foreign-prefixed id gets the own prefix',
      ev('discord', { text: 'hi', senderId: 'telegram:42' }),
      'discord:telegram:42',
    ],
    [
      'host-marked cli:local is taken as given',
      ev('telegram', { text: 'hi', senderId: 'cli:local' }, { hostOrigin: true }),
      'cli:local',
    ],
    [
      'host-marked foreign id is taken as given',
      ev('discord', { text: 'hi', senderId: 'telegram:42' }, { hostOrigin: true }),
      'telegram:42',
    ],
    [
      'host-marked bare handle keeps the own prefix',
      ev('telegram', { text: 'hi', senderId: '42' }, { hostOrigin: true }),
      'telegram:42',
    ],
    [
      'unmarked cli:local (an agent-run send) gets the own prefix',
      ev('telegram', { text: 'hi', senderId: 'cli:local' }),
      'telegram:cli:local',
    ],
    [
      'a marker inside the content is ignored',
      ev('discord', { text: 'hi', senderId: 'telegram:42', hostOrigin: true }),
      'discord:telegram:42',
    ],
    ['Teams 29: id from the bridge', ev('teams', bridge('29:1Eiqnrl', 'Alice')), 'teams:29:1Eiqnrl'],
    ['Teams id already prefixed', ev('teams', { text: 'hi', senderId: 'teams:29:1Eiqnrl' }), 'teams:29:1Eiqnrl'],
    [
      'Matrix id (the adapter prefixes it)',
      ev('matrix', { text: 'hi', senderId: 'matrix:@alice:example.org' }),
      'matrix:@alice:example.org',
    ],
    [
      'empty senderId falls through to author',
      ev('slack', { text: 'hi', senderId: '', author: { userId: 'U9' } }),
      'slack:U9',
    ],
    ['non-JSON content', ev('telegram', 'not json'), null],
    ['JSON that is not an object', ev('telegram', '"telegram:42"'), null],
  ];

  it.each(table)('%s', (_name, event, expected) => {
    expect(resolveSender(event)?.userId ?? null).toBe(expected);
  });

  it('takes the display name from senderName, then the author', () => {
    expect(resolveSender(ev('slack', bridge('U1', 'Alice')))?.displayName).toBe('Alice');
    expect(resolveSender(ev('slack', { author: { userId: 'U1', userName: 'alice' } }))?.displayName).toBe('alice');
    expect(resolveSender(ev('signal', { senderId: 'signal:+1', sender: 'Bob' }))?.displayName).toBeNull();
  });

  it('keeps the marker through the JSON an approval stores and replays', () => {
    const stored = JSON.stringify(ev('telegram', { text: 'hi', senderId: 'cli:local' }, { hostOrigin: true }));
    expect(resolveSender(JSON.parse(stored) as InboundEvent)?.userId).toBe('cli:local');
    // A row stored before the marker existed reads as unmarked.
    const legacy = JSON.stringify(ev('telegram', { text: 'hi', senderId: 'cli:local' }));
    expect(resolveSender(JSON.parse(legacy) as InboundEvent)?.userId).toBe('telegram:cli:local');
  });
});

describe('isOutdatedWhatsAppMessage', () => {
  it.each([
    ['old adapter: JID in sender, no senderId', ev('whatsapp', { text: 'hi', sender: '4915@s.whatsapp.net' }), true],
    [
      'current adapter: senderId present',
      ev('whatsapp', { text: 'hi', sender: '4915@s.whatsapp.net', senderId: 'whatsapp:4915@s.whatsapp.net' }),
      false,
    ],
    ['a name in sender', ev('whatsapp', { text: 'hi', sender: 'Bob' }), false],
    ['another channel', ev('deltachat', { text: 'hi', sender: 'bob@example.org' }), false],
  ])('%s', (_label, event, expected) => {
    expect(isOutdatedWhatsAppMessage(event)).toBe(expected);
  });
});
