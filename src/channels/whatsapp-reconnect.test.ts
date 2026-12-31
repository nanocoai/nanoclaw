/**
 * Reconnect behavior of the real adapter, with only Baileys and the network faked:
 * it keeps trying through an outage, backs off when sockets close quickly, and
 * opens nothing after teardown.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChannelAdapter, ChannelRegistration, ChannelSetup } from './adapter.js';

type Handler = (event: Record<string, unknown>) => unknown;

const fixture = vi.hoisted(() => ({
  registrations: new Map<string, ChannelRegistration>(),
  /** The connection.update handler of every socket opened, oldest first. */
  sockets: [] as Handler[],
  loadAuth: vi.fn(),
}));
vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (name: string, registration: ChannelRegistration) =>
    fixture.registrations.set(name, registration),
}));
vi.mock('../env.js', () => ({ readEnvFile: () => ({ WHATSAPP_ENABLED: 'true' }) }));
vi.mock('fs', () => ({ default: { existsSync: () => false, mkdirSync: vi.fn(), writeFileSync: vi.fn() } }));
vi.mock('@whiskeysockets/baileys', () => ({
  makeWASocket: () => ({
    ev: {
      on: (event: string, handler: Handler) => {
        if (event === 'connection.update') fixture.sockets.push(handler);
      },
    },
    sendPresenceUpdate: async () => {},
    groupFetchAllParticipating: async () => ({}),
    end: vi.fn(),
  }),
  useMultiFileAuthState: fixture.loadAuth,
  makeCacheableSignalKeyStore: () => ({}),
  Browsers: { macOS: () => [] },
  DisconnectReason: { loggedOut: 401 },
}));
import './whatsapp.js';

const AUTH = { state: { creds: { me: { id: 'bot' } }, keys: {} }, saveCreds: vi.fn() };
let adapter: ChannelAdapter;

const close = (statusCode: number) =>
  fixture.sockets.at(-1)!({ connection: 'close', lastDisconnect: { error: { output: { statusCode } } } });
const open = () => fixture.sockets.at(-1)!({ connection: 'open' });

/** Closes the socket (when given a status) and asserts the next attempt comes after exactly `ms`. */
async function expectNextAttemptAfter(ms: number, closeWith?: number): Promise<void> {
  const before = fixture.loadAuth.mock.calls.length;
  if (closeWith) close(closeWith);
  if (ms > 0) {
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(fixture.loadAuth).toHaveBeenCalledTimes(before);
    await vi.advanceTimersByTimeAsync(1);
  } else {
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(fixture.loadAuth).toHaveBeenCalledTimes(before + 1);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, text: async () => '2.3000.123456' })),
  );
  fixture.sockets.length = 0;
  fixture.loadAuth.mockReset().mockResolvedValue(AUTH);
  adapter = (await fixture.registrations.get('whatsapp')!.factory())!;
  const setup = adapter.setup({ onMetadata: vi.fn() } as unknown as ChannelSetup);
  await vi.advanceTimersByTimeAsync(0);
  open();
  await setup;
});

afterEach(async () => {
  await adapter.teardown();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps trying through a long outage and recovers', async () => {
  fixture.loadAuth.mockRejectedValue(new Error('offline'));
  await expectNextAttemptAfter(0, 428);
  for (const ms of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) await expectNextAttemptAfter(ms);
  expect(fixture.sockets).toHaveLength(1);

  fixture.loadAuth.mockResolvedValue(AUTH);
  await expectNextAttemptAfter(60_000);
  expect(fixture.sockets).toHaveLength(2);
  open();
  expect(adapter.isConnected()).toBe(true);
});

it('backs off when each new socket opens and is closed again', async () => {
  for (const ms of [0, 5_000, 10_000, 20_000]) {
    await expectNextAttemptAfter(ms, 440);
    open();
  }
});

it('reconnects at once again after a socket that lasted', async () => {
  await expectNextAttemptAfter(0, 440);
  await expectNextAttemptAfter(5_000, 440);
  open();
  await vi.advanceTimersByTimeAsync(60_000);
  await expectNextAttemptAfter(0, 428);
});

it('cancels a waiting reconnect on teardown', async () => {
  await expectNextAttemptAfter(0, 440);
  close(440);
  await adapter.teardown();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(fixture.sockets).toHaveLength(2);
});

it('opens no socket when teardown runs during a reconnect', async () => {
  let loaded!: (auth: typeof AUTH) => void;
  fixture.loadAuth.mockReturnValue(new Promise((resolve) => (loaded = resolve)));
  await expectNextAttemptAfter(0, 428);
  await adapter.teardown();
  loaded(AUTH);
  await vi.advanceTimersByTimeAsync(0);
  expect(fixture.sockets).toHaveLength(1);
});
