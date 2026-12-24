import net from 'net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Adapter } from 'chat';

import { allocateFreePort } from '../test-utils/free-port.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';

// GATEWAY_WEBHOOK_PORT pins the loopback server the Gateway listener forwards
// to, so a host firewall can allow exactly that port.
describe('createChatSdkBridge — GATEWAY_WEBHOOK_PORT', () => {
  const BOT_TOKEN = 'test-bot-token';

  function gatewayBridge() {
    let webhookUrl = '';
    const adapter = {
      name: 'discord',
      initialize: async () => {},
      handleWebhook: async () => new Response('ok'),
      channelIdFromThreadId: (threadId: string) => threadId,
      startGatewayListener: async (_opts: unknown, _ms: number, _signal: AbortSignal, url: string) => {
        webhookUrl = url;
        return new Response('{}');
      },
    } as unknown as Adapter;
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, botToken: BOT_TOKEN });
    const setup = () =>
      bridge.setup({ onInbound: () => {}, onInboundEvent: () => {}, onMetadata: () => {}, onAction: () => {} });
    return { bridge, setup, url: () => webhookUrl };
  }

  beforeEach(async () => {
    const { initTestDb } = await import('../db/connection.js');
    const { runMigrations } = await import('../db/migrations/index.js');
    await runMigrations(await initTestDb());
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    const { closeDb } = await import('../db/connection.js');
    await closeDb();
  });

  it('listens on the configured port and frees it on teardown', async () => {
    const port = await allocateFreePort('127.0.0.1');
    vi.stubEnv('GATEWAY_WEBHOOK_PORT', String(port));

    const first = gatewayBridge();
    await first.setup();
    expect(first.url()).toBe(`http://127.0.0.1:${port}/webhook`);
    const res = await fetch(first.url(), {
      method: 'POST',
      headers: { 'x-discord-gateway-token': BOT_TOKEN },
      body: '{}',
    });
    expect(res.status).toBe(200);
    await first.bridge.teardown();

    const second = gatewayBridge();
    await second.setup();
    expect(second.url()).toBe(`http://127.0.0.1:${port}/webhook`);
    await second.bridge.teardown();
  });

  it('keeps a free OS-picked port when unset', async () => {
    vi.stubEnv('GATEWAY_WEBHOOK_PORT', undefined);
    const b = gatewayBridge();
    await b.setup();
    expect(b.url()).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/webhook$/);
    await b.bridge.teardown();
  });

  it('fails setup when the port is taken instead of hanging', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('GATEWAY_WEBHOOK_PORT', String((blocker.address() as net.AddressInfo).port));
    try {
      await expect(gatewayBridge().setup()).rejects.toThrow(/EADDRINUSE/);
    } finally {
      blocker.close();
    }
  });

  it.each(['abc', '-1', '65536', '08'])('rejects invalid value %s', async (invalid) => {
    vi.stubEnv('GATEWAY_WEBHOOK_PORT', invalid);
    await expect(gatewayBridge().setup()).rejects.toThrow(/Invalid GATEWAY_WEBHOOK_PORT/);
  });
});
