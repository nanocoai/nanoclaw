import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import path from 'node:path';

import { PluginHooks } from '../plugin-hooks/index.js';
import { serveToolHooks, TOOL_HOOKS_SOCKET } from '../plugin-hooks/tool-hooks.js';
import { HookFixture, when } from '../test-utils/plugin-hooks.js';
import { cursorHookOutput, type CursorToolCall, profileCall, toolHooksRequest } from './cursor-plugin-hook.js';

// Hook inputs as @cursor/sdk 1.6.1 sends them.
const call = (tool_name: string, tool_input: unknown): CursorToolCall => ({
  hook_event_name: 'preToolUse',
  workspace_roots: ['/workspace/agent'],
  tool_use_id: 'tool-1',
  tool_name,
  tool_input,
});
const done = (before: CursorToolCall, output: object): CursorToolCall => ({
  ...before,
  hook_event_name: 'postToolUse',
  tool_output: JSON.stringify(output),
});
const failed = (before: CursorToolCall, rest: Partial<CursorToolCall> = {}): CursorToolCall => ({
  ...before,
  hook_event_name: 'postToolUseFailure',
  error_message: 'it broke',
  failure_type: 'error',
  ...rest,
});

const shell = call('Shell', { command: 'npm test', cwd: '/tmp' });
const read = call('Read', { file_path: '/tmp/a.md' });
const write = call('Write', { file_path: 'notes/a.md', content: 'x' });
const mcp = call('MCP:get_thing', { id: 1 });

describe('the portable view of a Cursor call', () => {
  it.each([
    [shell, 'shell', { command: 'npm test' }],
    [read, 'file.read', { path: '/tmp/a.md' }],
    [write, 'file.modify', { operations: [{ kind: 'write', path: '/workspace/agent/notes/a.md' }] }],
    [call('Delete', { file_path: '/tmp/a' }), 'file.modify', { operations: [{ kind: 'delete', path: '/tmp/a' }] }],
    [call('Fetch', { url: 'https://example.com/' }), 'web.fetch', { url: 'https://example.com/' }],
    [mcp, 'mcp', { name: 'get_thing', arguments: { id: 1 } }],
  ])('describes %j', (input, name, projection) => {
    expect(profileCall(input)).toEqual({ name, input: projection });
  });

  it.each([
    call('Grep', { pattern: 'x', file_path: '/tmp' }),
    call('Read', { file_path: '~/a.md' }),
    call('Fetch', { url: 'file:///etc/hosts' }),
    call('WebSearch', { search_term: 'x' }),
  ])('leaves out %j', (input) => {
    expect(profileCall(input)).toBeUndefined();
  });

  it('adds the result only where Cursor reports all of it', () => {
    const profileOf = (input: CursorToolCall) => toolHooksRequest(input)!.fields.tool_profile;
    expect(profileOf(done(write, { file_path: 'notes/a.md', success: true }))).toMatchObject({ result: {} });
    expect(profileOf(failed(write))).toMatchObject({ result: { error: 'it broke' } });
    expect(profileOf(failed(read))).toMatchObject({ result: { error: 'it broke' } });
    for (const inexact of [
      done(shell, { output: 'ok', exitCode: 0 }),
      done(read, { file_path: '/tmp/a.md', content_length: 2 }),
      done(mcp, { content: [], isError: false }),
      failed(shell),
      failed(mcp),
    ]) {
      expect(profileOf(inexact)).toBeUndefined();
    }
  });
});

describe('what the runner is asked', () => {
  it("passes on Cursor's own result", () => {
    const fields = { tool_use_id: 'tool-1', tool_name: 'Shell', tool_input: shell.tool_input };
    expect(toolHooksRequest(done(shell, { output: 'ok', exitCode: 0 }))).toEqual({
      event: 'PostToolUse',
      fields: { ...fields, tool_result: '{"output":"ok","exitCode":0}' },
    });
    expect(toolHooksRequest(failed(shell))!.fields).toEqual({
      ...fields,
      tool_result: { error_message: 'it broke', failure_type: 'error' },
    });
  });

  it('is nothing for a call that was denied', () => {
    expect(toolHooksRequest(failed(shell, { failure_type: 'permission_denied' }))).toBeUndefined();
  });
});

describe('the command Cursor runs', () => {
  let fixture: HookFixture;
  let stop: (() => void) | undefined;

  beforeEach(() => void (fixture = new HookFixture()));
  afterEach(() => {
    stop?.();
    stop = undefined;
    fixture.remove();
  });

  // Where the command looks for the runner: on Linux a name, elsewhere a file under TMPDIR.
  const serve = () => {
    const file = path.join(fixture.root, path.basename(TOOL_HOOKS_SOCKET));
    const socket = process.platform === 'linux' ? TOOL_HOOKS_SOCKET : file;
    stop = serveToolHooks(new PluginHooks(fixture.hooks, 'cursor', '/workspace/agent'), socket);
  };
  const run = async (input: CursorToolCall) => {
    const child = Bun.spawn(['bun', path.join(import.meta.dir, 'cursor-plugin-hook.ts')], {
      stdin: new Blob([JSON.stringify({ ...input, session_id: 'cursor-agent', user_email: null })]),
      env: { ...process.env, TMPDIR: fixture.root },
    });
    const text = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    return JSON.parse(text);
  };

  it('blocks a call with the reason of the hook, and says nothing about another', async () => {
    fixture.add('PreToolUse', when('rmdir', { decision: 'deny', reason: 'no deleting' }));
    serve();
    expect(await run(call('Shell', { command: 'rmdir a' }))).toEqual({
      permission: 'deny',
      user_message: 'no deleting',
      agent_message: 'no deleting',
    });
    expect(await run(shell)).toEqual({});
    // Cursor's own ids stay out: a hook sees the runner's session.
    expect(Object.keys(fixture.inputs('PreToolUse')[0]!).sort()).toEqual([
      'cwd',
      'hook_event_name',
      'session_id',
      'tool_input',
      'tool_name',
      'tool_profile',
      'tool_use_id',
    ]);
  });

  it('adds the context of a PostToolUse hook, which does not run for a denied call', async () => {
    fixture.add('PostToolUse', when('npm', { additional_context: 'note it' }));
    serve();
    expect(await run(failed(shell, { failure_type: 'permission_denied' }))).toEqual({});
    expect(await run(done(shell, { output: 'ok', exitCode: 0 }))).toEqual({ additional_context: 'note it' });
    expect(fixture.inputs('PostToolUse')).toHaveLength(1);
  });

  it('lets the call go on when the runner does not answer', async () => {
    expect(await run(shell)).toEqual({});
  });
});

it('keeps added context within what Cursor takes', () => {
  expect(cursorHookOutput({ context: 'x'.repeat(20_001) }).additional_context).toHaveLength(10_000);
});
