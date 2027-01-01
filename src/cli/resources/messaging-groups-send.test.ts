/**
 * `ncl messaging-groups send`: only the operator's own ncl (a host caller) may
 * post as a sender of another channel. An agent's send (global scope, after
 * approval) goes through the normal sender rule.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { InboundEvent } from '../../channels/adapter.js';
import { resolveSender } from '../../modules/permissions/sender-identity.js';

const routed: InboundEvent[] = [];
vi.mock('../../router.js', () => ({
  routeInbound: vi.fn(async (event: InboundEvent) => {
    routed.push(event);
  }),
}));
vi.mock('../../db/messaging-groups.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../db/messaging-groups.js');
  return {
    ...actual,
    getMessagingGroupByPlatform: vi.fn(async () => ({
      id: 'mg-1',
      channel_type: 'discord',
      platform_id: 'discord:c1',
    })),
  };
});

import { lookup } from '../registry.js';
import './messaging-groups.js';

const agentCtx = { caller: 'agent' as const, sessionId: 's1', agentGroupId: 'ag1', messagingGroupId: 'mg-1' };

async function send(ctx: Parameters<NonNullable<ReturnType<typeof lookup>>['handler']>[1], senderId?: string) {
  const cmd = lookup('messaging-groups-send');
  if (!cmd) throw new Error('messaging-groups-send is not registered');
  await cmd.handler(
    { channel_type: 'discord', platform_id: 'discord:c1', text: 'hello', ...(senderId ? { sender_id: senderId } : {}) },
    ctx,
  );
  return routed[routed.length - 1];
}

describe('messaging-groups send', () => {
  beforeEach(() => {
    routed.length = 0;
  });

  it('marks a host caller, so a foreign --sender-id is taken as given', async () => {
    const event = await send({ caller: 'host' }, 'telegram:owner');
    expect(event.hostOrigin).toBe(true);
    expect(resolveSender(event)?.userId).toBe('telegram:owner');
  });

  it('marks a host caller with the default cli:local sender', async () => {
    const event = await send({ caller: 'host' });
    expect(resolveSender(event)?.userId).toBe('cli:local');
  });

  it('does not mark an agent caller: a foreign --sender-id gets the channel prefix', async () => {
    const event = await send(agentCtx, 'telegram:owner');
    expect(event.hostOrigin).toBeUndefined();
    expect(resolveSender(event)?.userId).toBe('discord:telegram:owner');
  });

  it('an agent caller naming the channel own-prefixed id still resolves to it', async () => {
    const event = await send(agentCtx, 'discord:owner');
    expect(resolveSender(event)?.userId).toBe('discord:owner');
  });
});
