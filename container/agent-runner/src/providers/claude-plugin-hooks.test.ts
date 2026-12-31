import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { HookInput, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';

import { clearContainerToolInFlight, setContainerToolInFlight } from '../db/container-state.js';
import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { PluginHooks } from '../plugin-hooks/index.js';
import { HookFixture, when } from '../test-utils/plugin-hooks.js';
import { claudeToolHooks, type ClaudeToolHooks } from './claude-plugin-hooks.js';

let fixture: HookFixture;
beforeEach(() => {
  initTestSessionDb();
  fixture = new HookFixture();
});
afterEach(() => {
  closeSessionDb();
  fixture.remove();
});

const base = { session_id: 'sdk-session', transcript_path: '/t', cwd: '/workspace/agent', tool_use_id: 'tool-1' };
type Call = { tool_name: string; tool_input: unknown; mcp_server?: { name: string; source: string } };

/** Fire one SDK event at every registered callback, as Claude Code does. */
function fire(event: keyof ClaudeToolHooks, call: Call, extra: object = {}): Promise<HookJSONOutput[]> {
  const input = { ...base, hook_event_name: event, ...call, ...extra } as HookInput;
  const matchers = claudeToolHooks(new PluginHooks(fixture.hooks, 'claude', '/workspace/agent'))[event];
  const signal = new AbortController().signal;
  return Promise.all(matchers.flatMap(({ hooks }) => hooks.map((hook) => hook(input, 'tool-1', { signal }))));
}

const bash: Call = { tool_name: 'Bash', tool_input: { command: 'npm publish', timeout: 5 } };

describe('PreToolUse', () => {
  it('blocks a call, tells the agent why, and forgets the tool in flight', async () => {
    fixture
      .add('PreToolUse', when('publish', { decision: 'deny', reason: 'No publishing.' }))
      .add('PreToolUse', `printf '{"decision":"allow"}'`);
    setContainerToolInFlight('Bash', 5);
    expect(await fire('PreToolUse', bash)).toEqual([
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'No publishing.',
        },
      },
      {},
    ]);
    expect(getOutboundDb().prepare('SELECT current_tool FROM container_state').get()).toEqual({ current_tool: null });
    clearContainerToolInFlight();
  });

  it('still blocks when the state can not be written', async () => {
    fixture.add('PreToolUse', when('publish', { decision: 'deny', reason: 'No publishing.' }));
    closeSessionDb();
    const [output] = await fire('PreToolUse', bash);
    expect(output).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  });

  it('lets the call run when the hook breaks', async () => {
    fixture.add('PreToolUse', 'exit 2');
    expect(await fire('PreToolUse', bash)).toEqual([{}]);
  });

  const mcp = (tool_name: string, name: string, tool_input: unknown = {}): Call => ({
    tool_name,
    tool_input,
    mcp_server: { name, source: 'dynamic' },
  });
  const cases: Array<[Call, object | undefined]> = [
    [bash, { name: 'shell', input: { command: 'npm publish' } }],
    [
      { tool_name: 'Read', tool_input: { file_path: 'notes.md' } },
      { name: 'file.read', input: { path: '/workspace/agent/notes.md' } },
    ],
    [
      { tool_name: 'Write', tool_input: { file_path: '/a', content: 'x' } },
      { name: 'file.modify', input: { operations: [{ kind: 'write', path: '/a' }] } },
    ],
    [
      { tool_name: 'Edit', tool_input: { file_path: '/a' } },
      { name: 'file.modify', input: { operations: [{ kind: 'edit', path: '/a' }] } },
    ],
    [
      { tool_name: 'NotebookEdit', tool_input: { notebook_path: '/n.ipynb' } },
      { name: 'file.modify', input: { operations: [{ kind: 'edit', path: '/n.ipynb' }] } },
    ],
    [
      { tool_name: 'WebFetch', tool_input: { url: 'https://example.com', prompt: 'p' } },
      { name: 'web.fetch', input: { url: 'https://example.com' } },
    ],
    [{ tool_name: 'WebFetch', tool_input: { url: 'example.com' } }, undefined],
    [
      { tool_name: 'WebSearch', tool_input: { query: 'q' } },
      { name: 'web.search', input: { queries: ['q'] } },
    ],
    [
      mcp('mcp__my_crm__get_deal', 'my.crm', { id: 1 }),
      { name: 'mcp', input: { name: 'get_deal', arguments: { id: 1 } } },
    ],
    // An MCP server can name a tool like a built-in one; only the server tells them apart.
    [mcp('Bash', 'x', { command: 'ls' }), undefined],
    [{ tool_name: 'Glob', tool_input: { pattern: '*' } }, undefined],
  ];
  it.each(cases)('describes %j', async (call, profile) => {
    fixture.add('PreToolUse');
    await fire('PreToolUse', call);
    const [input] = fixture.inputs('PreToolUse');
    expect(input).toEqual({
      hook_event_name: 'PreToolUse',
      session_id: '',
      cwd: '/workspace/agent',
      tool_use_id: 'tool-1',
      tool_name: call.tool_name,
      tool_input: call.tool_input,
      ...(profile && { tool_profile: profile }),
    });
  });
});

describe('PostToolUse', () => {
  const cases: Array<[Call, unknown, object | undefined]> = [
    [bash, { stdout: 'ok', stderr: '' }, undefined], // no exit code
    [
      { tool_name: 'Read', tool_input: { file_path: '/a' } },
      { type: 'text', file: { filePath: '/a', content: 'text' } },
      { content: [{ type: 'text', text: 'text' }] },
    ],
    [{ tool_name: 'Read', tool_input: { file_path: '/a' } }, { type: 'image', file: { base64: 'x' } }, undefined],
    [{ tool_name: 'Write', tool_input: { file_path: '/a' } }, { type: 'create' }, {}],
    [
      { tool_name: 'WebFetch', tool_input: { url: 'https://a.b' } },
      { code: 404, result: 'gone' },
      { status_code: 404, content: [{ type: 'text', text: 'gone' }] },
    ],
    [
      { tool_name: 'WebSearch', tool_input: { query: 'q' } },
      { results: ['text', { content: [{ title: 'T', url: 'https://u', page_age: 1 }, { title: 'no url' }] }] },
      { items: [{ url: 'https://u', title: 'T' }] },
    ],
    [
      { tool_name: 'mcp__crm__get', tool_input: {}, mcp_server: { name: 'crm', source: 'dynamic' } },
      [{ type: 'text', text: 'x' }],
      { content: [{ type: 'text', text: 'x' }] },
    ],
    [
      { tool_name: 'mcp__crm__get', tool_input: {}, mcp_server: { name: 'crm', source: 'dynamic' } },
      { content: [], structuredContent: { id: 1 } },
      { content: [], structuredContent: { id: 1 } },
    ],
  ];
  it.each(cases)('describes the result of %j', async (call, tool_response, result) => {
    fixture.add('PostToolUse', `printf '{"additional_context":"noted"}'`);
    expect(await fire('PostToolUse', call, { tool_response })).toEqual([
      { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'noted' } },
    ]);
    const [input] = fixture.inputs('PostToolUse');
    expect(input.tool_result).toEqual(tool_response);
    expect((input.tool_profile as { result: unknown } | undefined)?.result).toEqual(result);
  });

  it('runs for a failed call, but not for an interrupted one', async () => {
    fixture.add('PostToolUse', `printf '{"additional_context":"noted"}'`);
    const read: Call = { tool_name: 'Read', tool_input: { file_path: '/gone' } };
    expect(await fire('PostToolUseFailure', read, { error: 'missing', is_interrupt: true })).toEqual([{}]);
    expect(fixture.inputs('PostToolUse')).toEqual([]);

    expect(await fire('PostToolUseFailure', read, { error: 'missing' })).toEqual([
      { hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: 'noted' } },
    ]);
    expect(await fire('PostToolUseFailure', bash, { error: 'Exit code 3' })).toHaveLength(1);
    const [failedRead, failedBash] = fixture.inputs('PostToolUse');
    expect(failedRead).toMatchObject({
      hook_event_name: 'PostToolUse',
      tool_result: { error: 'missing' },
      tool_profile: { name: 'file.read', input: { path: '/gone' }, result: { error: 'missing' } },
    });
    expect(failedBash).not.toHaveProperty('tool_profile');
  });
});

it('adds nothing for a group without plugin hooks', () => {
  expect(claudeToolHooks(undefined)).toEqual({ PreToolUse: [], PostToolUse: [], PostToolUseFailure: [] });
});
