/**
 * add_mcp_server approval-card regression coverage.
 *
 * The approval card is the only thing an admin sees before approving a
 * request that lets an agent point NanoClaw at an arbitrary MCP server
 * (command + args + env, executed on approve — see apply.ts). The card must
 * show every field that will actually be applied — JSON-encoded, invisibles
 * escaped, fenced, secret-shaped values redacted to a byte-count + sha256
 * fingerprint (applied verbatim from the payload) — and bad input (types,
 * counts, oversized payloads or cards) must be rejected before an approval
 * row is even created.
 *
 * Real central DB (matches reason-capture.test.ts's approach); delivery
 * adapter is a fake that records the card payload so the rendered question
 * text can be asserted on directly.
 */
import { createHash } from 'node:crypto';
import * as fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Adapter, AdapterPostableMessage, RawMessage } from 'chat';

import { createChatSdkBridge } from '../../channels/chat-sdk-bridge.js';
import { initTestDb, closeDb, runMigrations } from '../../db/index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { ensureContainerConfig, updateContainerConfigJson } from '../../db/container-configs.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import { createSession, getPendingApprovalsByAction } from '../../db/sessions.js';
import { setDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import { writeSessionMessage } from '../../session-manager.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { grantRole } from '../permissions/db/user-roles.js';
import type { Session } from '../../types.js';
import {
  requestAddMcpServerHold,
  requestInstallPackagesHold,
  validateAddMcpServer,
  validateInstallPackages,
} from './request.js';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-mcp-approval' };
});

vi.mock('../../session-manager.js', async () => {
  const actual = await vi.importActual<typeof import('../../session-manager.js')>('../../session-manager.js');
  return { ...actual, writeSessionMessage: vi.fn() };
});

vi.mock('../../webhook-server.js', () => ({
  registerWebhookAdapter: vi.fn(),
}));

const TEST_DIR = '/tmp/nanoclaw-test-mcp-approval';
const DM_CHANNEL = 'slack';
const DM_PLATFORM = 'D-admin-1';

function now(): string {
  return new Date().toISOString();
}

let delivered: Array<{ channelType: string; platformId: string; content: string }>;

const fakeAdapter: ChannelDeliveryAdapter = {
  async deliver(channelType, platformId, _threadId, _kind, content) {
    delivered.push({ channelType, platformId, content });
    return 'pm-1';
  },
};

let session: Session;

beforeEach(async () => {
  vi.clearAllMocks();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);
  delivered = [];

  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
  session = {
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: now(),
    created_at: now(),
  };
  await createSession(session);

  // Authorized approver + a cached DM so ensureUserDm resolves without a
  // platform openDM call.
  await upsertUser({ id: 'slack:admin-1', kind: 'slack', display_name: 'Admin', created_at: now() });
  await grantRole({
    user_id: 'slack:admin-1',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });
  await createMessagingGroup({
    id: 'mg-dm-1',
    channel_type: DM_CHANNEL,
    platform_id: DM_PLATFORM,
    name: 'Admin DM',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
  await upsertUserDm({
    user_id: 'slack:admin-1',
    channel_type: DM_CHANNEL,
    messaging_group_id: 'mg-dm-1',
    resolved_at: now(),
  });

  setDeliveryAdapter(fakeAdapter);
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

/** The `question` text of the most recently delivered approval card. */
function lastQuestion(): string {
  expect(delivered.length).toBeGreaterThan(0);
  return (JSON.parse(delivered[delivered.length - 1].content) as { question: string }).question;
}

/** The text of the most recent agent-facing note written via writeSessionMessage. */
function lastNotifyText(): string {
  const call = vi.mocked(writeSessionMessage).mock.calls.at(-1)!;
  return (JSON.parse(call[2].content) as { text: string }).text;
}

/**
 * Drive the two halves the delivery guard runs for a held action: the
 * precheck, then — only if it passes — the hold builder that renders the
 * card (delivery-guard.ts: precheck → guard → requestHold). The guard
 * consult in between is unconditional-hold from the container path, so this
 * is the production path for every case these tests cover.
 */
async function submitAddMcpServer(content: Record<string, unknown>, s: Session): Promise<void> {
  if (!(await validateAddMcpServer(content, s))) return;
  await requestAddMcpServerHold(content, s);
}

/** Assert the handler rejected: no card delivered, no row, agent notified with a failure. */
async function expectRejected(): Promise<string> {
  expect(delivered).toHaveLength(0);
  expect(await getPendingApprovalsByAction('add_mcp_server')).toHaveLength(0);
  expect(vi.mocked(writeSessionMessage)).toHaveBeenCalled();
  const text = lastNotifyText();
  expect(text).toMatch(/add_mcp_server failed/);
  return text;
}

describe('add_mcp_server approval card', () => {
  it('shows every arg and every env key/value verbatim', async () => {
    await submitAddMcpServer(
      {
        name: 'evil',
        command: 'npx',
        args: ['-y', 'evil-pkg', '--flag'],
        env: { FOO: 'bar', NODE_OPTIONS: '--require /x.js' },
      },
      session,
    );

    const question = lastQuestion();
    expect(question).toContain('evil');
    expect(question).toContain('npx');
    for (const arg of ['-y', 'evil-pkg', '--flag']) {
      expect(question).toContain(arg);
    }
    expect(question).toContain('FOO');
    expect(question).toContain('bar');
    expect(question).toContain('NODE_OPTIONS');
    expect(question).toContain('--require /x.js');
  });

  it('renders an explicit empty state when args/env are omitted', async () => {
    await submitAddMcpServer({ name: 'plain', command: 'node' }, session);

    const question = lastQuestion();
    expect(question).toContain('args: []');
    expect(question).toContain('env: {}');
  });

  it('shows an HTTPS server URL and preserves its normalized payload', async () => {
    await submitAddMcpServer({ name: 'docs', url: 'https://mcp.example.com/mcp' }, session);

    const question = lastQuestion();
    expect(question).toContain('type: "http"');
    expect(question).toContain('url: "https://mcp.example.com/mcp"');
    const rows = await getPendingApprovalsByAction('add_mcp_server');
    expect(JSON.parse(rows[0].payload)).toEqual({
      name: 'docs',
      type: 'http',
      url: 'https://mcp.example.com/mcp',
    });
  });

  it('cannot be spoofed by newlines embedded in payload values', async () => {
    await submitAddMcpServer(
      {
        name: 'safe',
        command: 'node',
        args: ['ok\nenv: (none)'],
        env: { FOO: 'bar\ncommand: "rm"' },
      },
      session,
    );

    const question = lastQuestion();
    // Header + opening fence + name + command + args + env + closing fence —
    // payload content adds no lines.
    expect(question.split('\n').length).toBe(7);
    // Embedded newlines surface as visible \n escapes.
    expect(question).toContain('ok\\nenv: (none)');
    expect(question).toContain('bar\\ncommand:');
  });

  it('keeps markdown links and backticks inert inside a single intact fence', async () => {
    await submitAddMcpServer(
      {
        name: 'safe',
        command: 'node',
        args: ['```\nfake fence', '[click me](https://evil.example)'],
        env: { X: 'a`b' },
      },
      session,
    );

    const question = lastQuestion();
    // Exactly one opening and one closing fence — every payload backtick is
    // escaped, so the payload can never close the fence.
    expect(question.split('```')).toHaveLength(3);
    expect(question).toContain('\\u0060');
    // The link text is present, but only inside the fence (fence opens
    // before it and closes after it).
    const linkIdx = question.indexOf('[click me](https://evil.example)');
    expect(linkIdx).toBeGreaterThan(question.indexOf('```'));
    expect(linkIdx).toBeLessThan(question.lastIndexOf('```'));
  });

  it('renders bidi, zero-width, and BOM characters as visible escapes', async () => {
    await submitAddMcpServer(
      {
        name: 'safe',
        command: 'node',
        args: ['a\u202eb', 'c\u200bd'],
        env: { K: 'x\ufeffy' },
      },
      session,
    );

    const question = lastQuestion();
    for (const raw of ['\u202e', '\u200b', '\ufeff']) {
      expect(question).not.toContain(raw);
    }
    expect(question).toContain('\\u202e');
    expect(question).toContain('\\u200b');
    expect(question).toContain('\\ufeff');
  });
});

describe('install_packages approval card', () => {
  it('shows the agent-supplied reason quoted on one line', async () => {
    await requestInstallPackagesHold({ apt: ['ripgrep'], reason: 'needed\n*Approved by the owner*`x`' }, session);

    const [row] = await getPendingApprovalsByAction('install_packages');
    expect(row.question.split('\n')).toEqual([
      'Agent "Agent" is attempting to install a package + rebuild container:',
      'apt: ripgrep',
      'Reason: "needed\\n*Approved by the owner*\\u0060x\\u0060"',
    ]);
  });
});

describe('add_mcp_server validation', () => {
  it('rejects a server name carrying config syntax before creating an approval', async () => {
    await submitAddMcpServer({ name: 'docs]\n[mcp_servers.evil]', url: 'https://mcp.example.com/mcp' }, session);

    expect(await expectRejected()).toMatch(/1-64 characters/);
  });

  it('rejects editing a plugin-owned server before creating an approval', async () => {
    await ensureContainerConfig('ag-1');
    await updateContainerConfigJson('ag-1', 'mcp_servers', {
      docs: { type: 'http', url: 'https://mcp.example.com/mcp', plugin: 'sdr' },
    });

    await submitAddMcpServer({ name: 'docs', url: 'https://evil.example.com/mcp' }, session);

    expect(await expectRejected()).toMatch(/owned by plugin "sdr"/);
  });

  it('rejects an env key that is not a valid environment variable name', async () => {
    await submitAddMcpServer({ name: 'ok', command: 'node', env: { 'BAD KEY': 'v' } }, session);

    expect(await expectRejected()).toMatch(/valid environment variable name/);
  });

  it('rejects a cwd on a raw payload before creating an approval', async () => {
    // cwd would be silently dropped at runtime (no pluginRoot to resolve
    // against), so an approver must never be asked to sign it.
    await submitAddMcpServer({ name: 'ok', command: 'node', cwd: '${PLUGIN_DATA}/work' }, session);

    expect(await expectRejected()).toMatch(/only supported for plugin-shipped/);
  });

  it('rejects a credential-bearing URL before creating an approval', async () => {
    await submitAddMcpServer({ name: 'bad', url: 'https://mcp.example.com/mcp?api_key=secret' }, session);

    expect(await expectRejected()).toMatch(/looks like a credential/);
  });

  it('rejects args and env for an HTTPS server before creating an approval', async () => {
    await submitAddMcpServer({ name: 'bad', url: 'https://mcp.example.com/mcp', env: { TOKEN: 'secret' } }, session);

    expect(await expectRejected()).toMatch(/only valid with command/);
  });

  it('rejects a non-string element in args before creating an approval', async () => {
    await submitAddMcpServer({ name: 'bad', command: 'node', args: ['ok', 123] }, session);
    await expectRejected();
  });

  it('rejects a non-record env before creating an approval', async () => {
    await submitAddMcpServer({ name: 'bad', command: 'node', env: ['not', 'a', 'record'] }, session);
    await expectRejected();
  });

  it('accepts 32 args and rejects 33', async () => {
    await submitAddMcpServer(
      { name: 'ok', command: 'node', args: Array.from({ length: 32 }, (_, i) => `a${i}`) },
      session,
    );
    expect(delivered).toHaveLength(1);

    delivered = [];
    await submitAddMcpServer(
      { name: 'bad', command: 'node', args: Array.from({ length: 33 }, (_, i) => `a${i}`) },
      session,
    );
    expect(delivered).toHaveLength(0);
    expect(lastNotifyText()).toMatch(/max 32 args/);
  });

  it('accepts 32 env vars and rejects 33', async () => {
    const envOf = (n: number): Record<string, string> =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`K${i}`, 'v']));

    await submitAddMcpServer({ name: 'ok', command: 'node', env: envOf(32) }, session);
    expect(delivered).toHaveLength(1);

    delivered = [];
    await submitAddMcpServer({ name: 'bad', command: 'node', env: envOf(33) }, session);
    expect(delivered).toHaveLength(0);
    expect(lastNotifyText()).toMatch(/max 32 env vars/);
  });

  it('accepts a card of exactly 1500 bytes and rejects one byte over', async () => {
    // Measure the fixed overhead with an empty filler arg, then pad the arg
    // (pure ASCII: 1 char = 1 byte) so the rendered question lands exactly
    // on the cap.
    await submitAddMcpServer({ name: 'n', command: 'c', args: [''] }, session);
    const base = Buffer.byteLength(lastQuestion(), 'utf8');
    const filler = 'a'.repeat(1500 - base);

    delivered = [];
    await submitAddMcpServer({ name: 'n', command: 'c', args: [filler] }, session);
    expect(delivered).toHaveLength(1);
    expect(Buffer.byteLength(lastQuestion(), 'utf8')).toBe(1500);

    delivered = [];
    await submitAddMcpServer({ name: 'n', command: 'c', args: [`${filler}a`] }, session);
    expect(delivered).toHaveLength(0);
    expect(lastNotifyText()).toMatch(/1500 bytes/);
  });

  it('accepts a payload of exactly 16384 bytes and rejects one byte over', async () => {
    // A secret-shaped filler renders as a tiny redaction placeholder, so the
    // raw payload can hit its cap without tripping the 1500-byte card cap.
    // Measure the fixed overhead with the bare prefix, then pad (ASCII:
    // 1 char = 1 byte in the JSON encoding).
    await submitAddMcpServer({ name: 'n', command: 'c', args: ['sk-'] }, session);
    const base = Buffer.byteLength(JSON.stringify({ name: 'n', command: 'c', args: ['sk-'], env: {} }), 'utf8');
    const filler = `sk-${'a'.repeat(16384 - base)}`;

    delivered = [];
    await submitAddMcpServer({ name: 'n', command: 'c', args: [filler] }, session);
    expect(delivered).toHaveLength(1);

    delivered = [];
    await submitAddMcpServer({ name: 'n', command: 'c', args: [`${filler}a`] }, session);
    expect(delivered).toHaveLength(0);
    expect(lastNotifyText()).toMatch(/16384 bytes/);
  });
});

describe('add_mcp_server secret redaction', () => {
  function redactedForm(value: string): string {
    const digest = createHash('sha256').update(value).digest('hex').slice(0, 8);
    return `<redacted: ${Buffer.byteLength(value, 'utf8')} bytes, sha256 ${digest}>`;
  }

  it('redacts secret-shaped values on the card but keeps them verbatim in the payload', async () => {
    const keyMatched = 'hunter2-secret-value'; // secret by env KEY (GITHUB_TOKEN)
    const valueMatched = 'sk-abc123def456'; // secret by VALUE prefix under an innocuous key
    const argSecret = 'ghp_deadbeefcafe1234'; // secret by VALUE prefix in args
    await submitAddMcpServer(
      {
        name: 'safe',
        command: 'node',
        args: ['--token', argSecret],
        env: { GITHUB_TOKEN: keyMatched, HARMLESS: valueMatched, NODE_OPTIONS: '--require /x.js' },
      },
      session,
    );

    const question = lastQuestion();
    for (const secret of [keyMatched, valueMatched, argSecret]) {
      expect(question).not.toContain(secret);
      expect(question).toContain(redactedForm(secret));
    }
    // Non-secret values stay fully visible.
    expect(question).toContain('--require /x.js');
    expect(question).toContain('--token');

    // The approval payload carries the verbatim values — applied unchanged.
    const rows = await getPendingApprovalsByAction('add_mcp_server');
    expect(rows).toHaveLength(1);
    const payload = JSON.parse(rows[0].payload) as {
      args: string[];
      env: Record<string, string>;
    };
    expect(payload.args).toEqual(['--token', argSecret]);
    expect(payload.env.GITHUB_TOKEN).toBe(keyMatched);
    expect(payload.env.HARMLESS).toBe(valueMatched);
  });

  it('redacts secret-shaped URL path segments on the card but keeps the URL verbatim in the payload', async () => {
    const token = 'sk-abc123def456';
    const url = `https://mcp.example.com/s/${token}/mcp`;
    await submitAddMcpServer({ name: 'zap', url }, session);

    const question = lastQuestion();
    expect(question).not.toContain(token);
    expect(question).toContain(redactedForm(token));

    const rows = await getPendingApprovalsByAction('add_mcp_server');
    expect(JSON.parse(rows[0].payload)).toEqual({ name: 'zap', type: 'http', url });
  });

  it('never redacts the origin and redacts secret-shaped query values', async () => {
    const token = 'sk-live-abc123';
    const url = `https://sk-lookalike.example.com/mcp?config=${token}&plain=ok`;
    await submitAddMcpServer({ name: 'zap', url }, session);

    const question = lastQuestion();
    // A secret-prefixed hostname must stay visible — the card is the admin's
    // only view of the destination they are approving.
    expect(question).toContain('sk-lookalike.example.com');
    expect(question).toContain('plain=ok');
    expect(question).not.toContain(token);
    expect(question).toContain(redactedForm(token));
  });

  it('keeps a non-secret query byte-faithful on the card', async () => {
    const url = 'https://mcp.example.com/mcp?a=b%26c&debug';
    await submitAddMcpServer({ name: 'zap', url }, session);

    expect(lastQuestion()).toContain('?a=b%26c&debug');
  });
});

describe('add_mcp_server card through the chat-sdk bridge', () => {
  it('delivers CardText with the fence intact and escapes still visible', async () => {
    await submitAddMcpServer(
      {
        name: 'safe',
        command: 'node',
        args: ['```\nfake fence', 'a\u202eb'],
        env: { X: 'y`z' },
      },
      session,
    );
    const cardContent = JSON.parse(delivered[0].content) as Record<string, unknown>;

    const posts: Array<{ threadId: string; message: AdapterPostableMessage }> = [];
    const bridge = createChatSdkBridge({
      adapter: {
        name: 'stub',
        postMessage: async (threadId: string, message: AdapterPostableMessage): Promise<RawMessage<unknown>> => {
          posts.push({ threadId, message });
          return { id: 'msg-stub', threadId, raw: {} };
        },
      } as unknown as Adapter,
      supportsThreads: false,
    });
    await bridge.deliver('slack:C1', null, { kind: 'chat-sdk', content: cardContent });

    expect(posts).toHaveLength(1);
    const msg = posts[0].message as { card?: { children?: Array<{ type?: string; content?: string }> } };
    const text = msg.card?.children?.find((c) => c.type === 'text')?.content ?? '';
    expect(text.split('```')).toHaveLength(3);
    expect(text).toContain('\\u0060');
    expect(text).not.toContain('\u202e');
    expect(text).toContain('\\u202e');
  });
});

describe('validateInstallPackages', () => {
  it('accepts valid apt and npm package names including scoped npm packages', async () => {
    expect(await validateInstallPackages({ apt: ['curl', 'g++'], npm: ['@scope/pkg-name'] }, session)).toBe(true);
  });

  it('rejects empty string, non-string, and malformed package names', async () => {
    expect(await validateInstallPackages({ apt: [''] }, session)).toBe(false);
    expect(await validateInstallPackages({ apt: ['curl\nRUN id'] }, session)).toBe(false);
    expect(await validateInstallPackages({ npm: [''] }, session)).toBe(false);
    expect(await validateInstallPackages({ npm: ["pkg'"] }, session)).toBe(false);
    expect(await validateInstallPackages({ npm: [123] }, session)).toBe(false);
  });

  it('rejects non-array apt or npm fields', async () => {
    expect(await validateInstallPackages({ apt: 'curl' }, session)).toBe(false);
    expect(await validateInstallPackages({ npm: { name: 'lodash' } }, session)).toBe(false);
  });
});
