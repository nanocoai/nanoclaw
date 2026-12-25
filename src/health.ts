/**
 * Liveness report at /webhook/health on the shared webhook server.
 *
 * Answers what an external monitor needs to page on: how long the oldest due
 * outbound message has waited, and whether each channel adapter is connected.
 * Always 200 while the host serves it, so the monitor decides the thresholds.
 * Registered at the end of startup, so a response also means startup finished.
 */
import type http from 'http';

import { getActiveAdapters } from './channels/channel-registry.js';
import { getDeliveryBacklog } from './delivery.js';
import { registerWebhookHandler } from './webhook-server.js';

export interface HealthReport {
  /** Age of the oldest due outbound message not yet delivered; null when none is waiting. */
  oldest_undelivered_age_ms: number | null;
  undelivered: number;
  channels: { instance: string; type: string; connected: boolean }[];
}

export function getHealthReport(now: number = Date.now()): HealthReport {
  const backlog = getDeliveryBacklog(now);
  return {
    oldest_undelivered_age_ms: backlog.oldestUndeliveredAgeMs,
    undelivered: backlog.undelivered,
    channels: getActiveAdapters().map((adapter) => ({
      instance: adapter.instance ?? adapter.channelType,
      type: adapter.channelType,
      connected: adapter.isConnected(),
    })),
  };
}

export function handleHealthRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain' });
    res.end('Method not allowed');
    return;
  }
  const body = JSON.stringify(getHealthReport());
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(req.method === 'HEAD' ? undefined : body);
}

export function registerHealthEndpoint(): void {
  registerWebhookHandler('health', handleHealthRequest);
}
