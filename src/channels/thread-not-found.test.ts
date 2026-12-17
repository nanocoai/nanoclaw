/**
 * Each threaded channel tells a send into a gone thread apart from every other
 * failure, and hands that test to the bridge. Error shapes are the ones the
 * installed Chat SDK adapters throw: the platform error, often wrapped in the
 * adapter's NetworkError under `originalError`.
 */
import { describe, expect, it, vi } from 'vitest';

import type { ChannelRegistration } from './adapter.js';

const { registrations, bridgeConfigs } = vi.hoisted(() => ({
  registrations: new Map<string, ChannelRegistration>(),
  bridgeConfigs: [] as Array<Record<string, unknown>>,
}));

vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (name: string, registration: ChannelRegistration) => registrations.set(name, registration),
}));
vi.mock('./chat-sdk-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./chat-sdk-bridge.js')>()),
  createChatSdkBridge: (config: Record<string, unknown>) => {
    bridgeConfigs.push(config);
    return {};
  },
}));
vi.mock('../env.js', () => ({
  readEnvFile: (keys: string[]) =>
    Object.fromEntries(keys.filter((k) => !k.endsWith('INSTANCES')).map((k) => [k, 'test-value'])),
}));

import { createTeamsAdapter } from '@chat-adapter/teams';

import './discord.js';
import { isSlackThreadNotFound } from './slack.js';
import { isTeamsThreadNotFound } from './teams.js';

/** The adapter's wrapper: `@chat-adapter/shared` NetworkError keeps the cause as `originalError`. */
function networkError(message: string, originalError?: unknown): Error {
  return Object.assign(new Error(message), { name: 'NetworkError', code: 'NETWORK_ERROR', originalError });
}

function slackPlatformError(code: string): Error {
  return Object.assign(new Error(`An API error occurred: ${code}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error: code },
  });
}

function axiosError(status: number, code?: string): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    status,
    response: { status, data: code ? { error: { code, message: code } } : {} },
  });
}

/** What the installed Teams adapter throws when its send is refused with `raw`. */
async function teamsPostError(raw: unknown): Promise<unknown> {
  const adapter = createTeamsAdapter({ appId: 'app', appPassword: 'secret', appTenantId: 'tenant' } as never);
  const app = (adapter as unknown as { app: { sendTo: () => Promise<unknown> } }).app;
  vi.spyOn(app, 'sendTo').mockRejectedValue(raw);
  const b64 = (text: string) => Buffer.from(text).toString('base64url');
  const thread = `teams:${b64('19:chat@thread.tacv2;messageid=1')}:${b64('https://service.example/')}:channel`;
  return adapter.postMessage(thread, { markdown: 'hi' }).then(
    () => expect.unreachable('the post was refused'),
    (err: unknown) => err,
  );
}

describe('Slack: a gone thread', () => {
  it.each(['thread_not_found', 'message_not_found', 'invalid_thread_ts'])('%s is a gone thread', (code) => {
    expect(isSlackThreadNotFound(slackPlatformError(code))).toBe(true);
    expect(isSlackThreadNotFound(new Error('send failed', { cause: slackPlatformError(code) }))).toBe(true);
    expect(isSlackThreadNotFound(networkError('send failed', slackPlatformError(code)))).toBe(true);
  });

  it.each(['channel_not_found', 'is_archived', 'not_in_channel', 'ratelimited', 'restricted_action_thread_locked'])(
    '%s is not',
    (code) => {
      expect(isSlackThreadNotFound(slackPlatformError(code))).toBe(false);
    },
  );

  it('a bare code, or the Web API message, is read exactly', () => {
    expect(isSlackThreadNotFound(Object.assign(new Error('send failed'), { code: 'thread_not_found' }))).toBe(true);
    expect(isSlackThreadNotFound(new Error('An API error occurred: invalid_thread_ts'))).toBe(true);
    expect(isSlackThreadNotFound(new Error('An API error occurred: channel_not_found (thread_not_found)'))).toBe(false);
    expect(isSlackThreadNotFound(new Error('upload failed: thread_not_found'))).toBe(false);
    // The platform code decides before anything it wraps.
    expect(
      isSlackThreadNotFound(
        Object.assign(slackPlatformError('ratelimited'), { cause: slackPlatformError('thread_not_found') }),
      ),
    ).toBe(false);
  });

  it.each(['ratelimited', 'channel_not_found'])('an outer bare %s decides before a gone thread it wraps', (code) => {
    const outer = (inner: unknown) => Object.assign(new Error('send failed'), { code, cause: inner });
    expect(isSlackThreadNotFound(outer(slackPlatformError('thread_not_found')))).toBe(false);
    expect(isSlackThreadNotFound(outer(Object.assign(new Error('x'), { code: 'thread_not_found' })))).toBe(false);
  });

  it('a server or network error is not', () => {
    const http = Object.assign(new Error('An HTTP protocol error occurred: statusCode = 503'), {
      code: 'slack_webapi_http_error',
      statusCode: 503,
    });
    expect(isSlackThreadNotFound(http)).toBe(false);
    expect(isSlackThreadNotFound(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe(false);
    expect(isSlackThreadNotFound('thread_not_found')).toBe(false);
  });
});

describe('Teams: a gone thread', () => {
  // Teams answers a gone reply chain and a gone channel with the same 404; both count.
  it.each([
    ['a gone reply chain', axiosError(404, 'MessageNotFound')],
    ['a gone conversation', axiosError(404, 'ConversationNotFound')],
    ['a 404 that is not an Error', { statusCode: 404, message: 'Not Found' }],
    ['a 404 kept only as a numeric code', Object.assign(new Error('Not Found'), { code: 404 })],
    [
      'a 404 from the Bot Framework client',
      Object.assign(new Error('Not Found'), { innerHttpError: { statusCode: 404 } }),
    ],
  ])('%s is a gone thread', async (_name, raw) => {
    expect(isTeamsThreadNotFound(await teamsPostError(raw))).toBe(true);
  });

  it.each([
    ['401', axiosError(401)],
    ['403', axiosError(403)],
    ['429', axiosError(429)],
    ['500', axiosError(500)],
    ['a 503 whose body names a missing conversation', axiosError(503, 'ConversationNotFound')],
    ['a 400 whose body names a missing message', axiosError(400, 'MessageNotFound')],
    ['a 404 the adapter reads as a permission refusal', Object.assign(axiosError(404), { message: 'no permission' })],
    ['an error with no status', new Error('socket hang up')],
  ])('%s is not', async (_name, raw) => {
    expect(isTeamsThreadNotFound(await teamsPostError(raw))).toBe(false);
  });
});

describe('each channel hands its test to the bridge', () => {
  it.each([
    ['slack', isSlackThreadNotFound],
    ['teams', isTeamsThreadNotFound],
  ])('%s', async (name, classify) => {
    bridgeConfigs.length = 0;
    await registrations.get(name)!.factory();
    expect(bridgeConfigs).toHaveLength(1);
    expect(bridgeConfigs[0].isThreadNotFoundError).toBe(classify);
  });

  // A Discord thread can be private under a public channel: a top-level repost could reach readers it never had.
  it('discord hands none, so a send to a gone thread is never reposted', async () => {
    bridgeConfigs.length = 0;
    await registrations.get('discord')!.factory();
    expect(bridgeConfigs).toHaveLength(1);
    expect(bridgeConfigs[0]).not.toHaveProperty('isThreadNotFoundError');
  });
});
