/**
 * /webhook/health: the report shape, served through the real webhook server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./channels/channel-registry.js', () => ({
  getActiveAdapters: vi.fn(() => [
    { channelType: 'imessage', isConnected: () => false },
    { channelType: 'linear', instance: 'linear-atm', isConnected: () => true },
  ]),
}));

vi.mock('./delivery.js', () => ({
  getDeliveryBacklog: vi.fn(() => ({ undelivered: 2, oldestUndeliveredAgeMs: 90_000 })),
}));

import { getDeliveryBacklog } from './delivery.js';
import { getHealthReport, registerHealthEndpoint } from './health.js';
import { stopWebhookServer } from './webhook-server.js';

const PORT = 3921;
const BASE = `http://127.0.0.1:${PORT}`;

async function request(path: string, init?: RequestInit): Promise<Response> {
  // The server binds asynchronously after registration.
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(`${BASE}${path}`, init);
    } catch (err) {
      if (attempt >= 20) throw err;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

beforeEach(() => {
  process.env.WEBHOOK_PORT = String(PORT);
  process.env.WEBHOOK_HOST = '127.0.0.1';
});

afterEach(async () => {
  await stopWebhookServer();
  delete process.env.WEBHOOK_PORT;
  delete process.env.WEBHOOK_HOST;
});

describe('getHealthReport', () => {
  it('reports the delivery backlog and each adapter by instance', () => {
    expect(getHealthReport()).toEqual({
      oldest_undelivered_age_ms: 90_000,
      undelivered: 2,
      channels: [
        { instance: 'imessage', type: 'imessage', connected: false },
        { instance: 'linear-atm', type: 'linear', connected: true },
      ],
    });
  });

  it('reports null age when nothing is waiting', () => {
    vi.mocked(getDeliveryBacklog).mockReturnValueOnce({ undelivered: 0, oldestUndeliveredAgeMs: null });
    expect(getHealthReport()).toMatchObject({ oldest_undelivered_age_ms: null, undelivered: 0 });
  });
});

describe('/webhook/health', () => {
  it('serves the report as uncached JSON with 200', async () => {
    registerHealthEndpoint();
    const res = await request('/webhook/health');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(getHealthReport());
  });

  it('answers HEAD without a body and rejects other methods', async () => {
    registerHealthEndpoint();
    const head = await request('/webhook/health', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');

    const post = await request('/webhook/health', { method: 'POST', body: '{}' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
  });
});
