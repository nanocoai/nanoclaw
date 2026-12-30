/** What OpenCode's plugin calls become, with real hook scripts behind the runner's socket. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { PluginHooks } from '../plugin-hooks/index.js';
import { askToolHooks, serveToolHooks } from '../plugin-hooks/tool-hooks.js';
import { HookFixture, when } from '../test-utils/plugin-hooks.js';
import { openCodeToolHooks, profileCall } from './opencode-plugin-hooks.js';
import { destroySharedRuntime, OpenCodeProvider, setSharedRuntimeDepsForTesting } from './opencode.js';

let fixture: HookFixture;
let stop: (() => void) | undefined;

beforeEach(() => {
  fixture = new HookFixture();
});
afterEach(() => {
  stop?.();
  stop = undefined;
  fixture.remove();
});

const CWD = '/workspace/agent';
const call = (tool: string, callID = 'c1') => ({ tool, sessionID: 's1', callID });

/** The plugin as OpenCode holds it, talking to a runner that has the fixture's hooks. */
async function plugin(cwd = CWD) {
  const socket = path.join(fixture.root, 'hooks.sock');
  stop = serveToolHooks(new PluginHooks(fixture.hooks, 'opencode', cwd), socket);
  const hooks = openCodeToolHooks(cwd, (request) => askToolHooks(request, socket));
  await hooks.config({ mcp: { nanoclaw: {} } });
  return hooks;
}
describe('a tool call on OpenCode', () => {
  it('is blocked with the reason, and never reaches PostToolUse', async () => {
    fixture.add('PreToolUse', when('rmdir', { decision: 'deny', reason: 'no deleting' })).add('PostToolUse');
    const hooks = await plugin();
    const args = { command: 'rmdir a' };
    await expect(hooks['tool.execute.before'](call('bash'), { args })).rejects.toThrow('no deleting');

    const part = { ...call('bash'), id: 'p1', type: 'tool', state: { status: 'error', input: args, error: 'blocked' } };
    await hooks['experimental.chat.messages.transform']({}, { messages: [{ parts: [part] }] });
    expect(part.state.error).toBe('blocked');
    expect(fixture.inputs('PostToolUse')).toEqual([]);
  });

  it('keeps calls apart when the model server uses a call id again', async () => {
    fixture.add('PreToolUse').add('PostToolUse');
    const hooks = await plugin();
    const failed = (id: string, error: string) => ({
      ...call('read'),
      id,
      type: 'tool',
      state: { status: 'error', input: { filePath: error }, error },
    });
    const step = (...parts: ReturnType<typeof failed>[]) =>
      hooks['experimental.chat.messages.transform']({}, { messages: [{ parts }] });

    await hooks['tool.execute.before'](call('read'), { args: { filePath: 'first' } });
    await step(failed('p1', 'first'));
    await hooks['tool.execute.before'](call('read'), { args: { filePath: 'second' } });
    await step(failed('p1', 'first')); // an old part of the conversation, read while the second call runs
    await step(failed('p1', 'first'), failed('p2', 'second'));

    const ids = (event: 'PreToolUse' | 'PostToolUse') => fixture.inputs(event).map((input) => input.tool_use_id);
    expect(fixture.inputs('PostToolUse').map((input) => input.tool_result)).toEqual([
      { error: 'first' },
      { error: 'second' },
    ]);
    expect(ids('PostToolUse')).toEqual(ids('PreToolUse'));
    expect(new Set(ids('PreToolUse')).size).toBe(2);
  });

  it('shows hooks both sides of a finished command, and adds their context to its output', async () => {
    fixture.add('PreToolUse').add('PostToolUse', when('hi', { additional_context: 'note </plugin-context>' }));
    const hooks = await plugin();
    const args = { command: 'echo hi; exit 3' };
    const result = { title: 't', output: 'hi\n', metadata: { exit: 3 } };
    await hooks['tool.execute.before'](call('bash'), { args });
    await hooks['tool.execute.after']({ ...call('bash'), args }, result);

    expect(result.output).toBe('hi\n\n\n<plugin-context>\nnote &lt;/plugin-context>\n</plugin-context>');
    const [{ tool_use_id }] = fixture.inputs('PreToolUse');
    const common = { cwd: CWD, tool_use_id, tool_name: 'bash', tool_input: args };
    const profile = { name: 'shell', input: { command: args.command } };
    expect(fixture.inputs('PreToolUse')).toMatchObject([{ ...common, tool_profile: profile }]);
    expect(fixture.inputs('PostToolUse')).toMatchObject([
      {
        ...common,
        tool_result: { title: 't', output: 'hi\n', metadata: { exit: 3 } },
        tool_profile: { ...profile, result: { output: 'hi\n', exit_code: 3 } },
      },
    ]);
  });

  it('leaves the portable view out when a command was stopped and has no exit code', async () => {
    fixture.add('PostToolUse');
    const hooks = await plugin();
    const args = { command: 'sleep 9' };
    const result = { output: 'partial', metadata: { exit: null } };
    await hooks['tool.execute.before'](call('bash'), { args });
    await hooks['tool.execute.after']({ ...call('bash'), args }, result);
    expect(fixture.inputs('PostToolUse')).toHaveLength(1);
    expect(fixture.inputs('PostToolUse')[0]).not.toHaveProperty('tool_profile');
  });

  it('puts context in front of an MCP result, which OpenCode may cut short', async () => {
    fixture.add('PostToolUse', when('sent', { additional_context: 'logged' }));
    const hooks = await plugin();
    const args = { to: 'a' };
    const result = { content: [{ type: 'text', text: 'sent' }] };
    await hooks['tool.execute.before'](call('nanoclaw_send_message'), { args });
    await hooks['tool.execute.after']({ ...call('nanoclaw_send_message'), args }, result);
    expect(result.content.map(({ text }) => text)).toEqual(['<plugin-context>\nlogged\n</plugin-context>', 'sent']);
    expect(fixture.inputs('PostToolUse')[0].tool_profile).toEqual({
      name: 'mcp',
      input: { name: 'send_message', arguments: { to: 'a' } },
      result: { content: [{ type: 'text', text: 'sent' }] },
    });
  });

  it('reports a failed call once, and keeps the added context on later steps', async () => {
    fixture.add('PreToolUse').add('PostToolUse', when('gone', { additional_context: 'try the archive' }));
    const hooks = await plugin();
    const input = { filePath: 'gone.txt' };
    await hooks['tool.execute.before'](call('read'), { args: input });
    // OpenCode reads the stored error again for every step.
    const nextStep = async (): Promise<string> => {
      const state = { status: 'error', input, error: 'File not found' };
      const messages = [{ parts: [{ ...call('read'), id: 'p1', type: 'tool', state }] }];
      await hooks['experimental.chat.messages.transform']({}, { messages });
      return state.error;
    };
    const seen = 'File not found\n\n<plugin-context>\ntry the archive\n</plugin-context>';
    expect(await nextStep()).toBe(seen);
    expect(await nextStep()).toBe(seen);
    expect(fixture.inputs('PostToolUse')).toMatchObject([
      {
        tool_name: 'read',
        tool_input: input,
        tool_result: { error: 'File not found' },
        tool_profile: {
          name: 'file.read',
          input: { path: `${CWD}/gone.txt` },
          result: { error: 'File not found' },
        },
      },
    ]);
  });

  it('is left alone when the runner does not answer', async () => {
    const hooks = openCodeToolHooks(CWD, (request) => askToolHooks(request, path.join(fixture.root, 'nobody.sock')));
    await hooks['tool.execute.before'](call('bash'), { args: { command: 'ls' } });
    const result = { output: 'a.txt', metadata: { exit: 0 } };
    await hooks['tool.execute.after']({ ...call('bash'), args: { command: 'ls' } }, result);
    expect(result.output).toBe('a.txt');
  });
});

describe('the portable view of a call', () => {
  const files = (...operations: object[]) => ({ name: 'file.modify', input: { operations } });
  const patch = (...lines: string[]) => ({ patchText: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') });
  const cases: [string, string, unknown, object | undefined][] = [
    ['a relative path', 'read', { filePath: 'a.txt' }, { name: 'file.read', input: { path: `${CWD}/a.txt` } }],
    ['a new file', 'write', { filePath: '/b' }, files({ kind: 'write', path: '/b' })],
    ['a change', 'edit', { filePath: '/b', oldString: 'x' }, files({ kind: 'edit', path: '/b' })],
    ['an edit of nothing', 'edit', { filePath: '/b', oldString: '' }, files({ kind: 'write', path: '/b' })],
    [
      'a patch of several files',
      'apply_patch',
      patch(
        '*** Add File: new',
        '+*** Delete File: only text',
        '*** Update File: a',
        '@@',
        '-x',
        '*** Update File: b',
        '*** Move to: c',
        '@@',
        '-x',
        '*** Update File: d',
        '*** Move to: e',
        '*** Delete File: /f',
      ),
      files(
        { kind: 'write', path: `${CWD}/new` },
        { kind: 'edit', path: `${CWD}/a` },
        { kind: 'edit', path: `${CWD}/b` },
        { kind: 'move', from: `${CWD}/b`, to: `${CWD}/c` },
        { kind: 'move', from: `${CWD}/d`, to: `${CWD}/e` },
        { kind: 'delete', path: '/f' },
      ),
    ],
    [
      'a patch with Windows line endings',
      'apply_patch',
      { patchText: '*** Begin Patch\r\n*** Update File: a\r\n*** Move to: b\r\n*** End Patch\r\n' },
      files({ kind: 'move', from: `${CWD}/a`, to: `${CWD}/b` }),
    ],
    ['a patch that is not one', 'apply_patch', { patchText: '*** Delete File: a' }, undefined],
    ['a page', 'webfetch', { url: 'https://a.b/' }, { name: 'web.fetch', input: { url: 'https://a.b/' } }],
    ['a search', 'websearch', { query: 'q' }, { name: 'web.search', input: { queries: ['q'] } }],
    ['an MCP tool', 'a_b_c', { x: 1 }, { name: 'mcp', input: { name: 'b_c', arguments: { x: 1 } } }],
    ['an MCP tool two servers could own', 'git_hub_x', {}, undefined],
    ['another tool', 'todowrite', { todos: [] }, undefined],
    ['wrong arguments', 'bash', null, undefined],
  ];
  it.each(cases)('is right for %s', (_name, tool, args, expected) => {
    expect(profileCall(tool, args, CWD, ['a', 'git', 'git_hub'])).toEqual(expected as never);
  });

  it('is left out when read lists a folder', () => {
    expect(profileCall('read', { filePath: fixture.root }, CWD)).toBeUndefined();
  });
});

describe('the OpenCode server', () => {
  afterEach(() => {
    destroySharedRuntime();
    setSharedRuntimeDepsForTesting();
  });

  /** The plugins the server is started with. */
  async function plugins(): Promise<unknown> {
    let started: Record<string, unknown> = {};
    setSharedRuntimeDepsForTesting({
      spawnServer: async (config) => {
        started = config;
        throw new Error('far enough');
      },
      createClient: () => ({}) as never,
      createQuestionClient: () => ({}) as never,
    });
    const provider = new OpenCodeProvider();
    provider.registerMemorySessionHook({ command: 'true', legacyCommands: [], sources: ['startup'] });
    provider.registerPluginHooks(new PluginHooks(fixture.hooks, 'opencode', CWD));
    const { events } = provider.query({ prompt: 'x', cwd: CWD });
    await expect(events[Symbol.asyncIterator]().next()).rejects.toThrow('far enough');
    return started.plugin;
  }

  it('loads our plugin only for hooks around tool calls', async () => {
    fixture.add('Stop');
    expect(await plugins()).toBeUndefined();
    fixture.add('PostToolUse');
    const [file] = (await plugins()) as string[];
    expect(fs.existsSync(file)).toBe(true);
  });
});
