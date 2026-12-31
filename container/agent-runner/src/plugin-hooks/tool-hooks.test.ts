import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { HookFixture, when } from '../test-utils/plugin-hooks.js';
import { PluginHooks } from './index.js';
import { askToolHooks, serveToolHooks, TOOL_HOOKS_SOCKET } from './tool-hooks.js';

let fixture: HookFixture;
let stop: (() => void) | undefined;
let socket: string;

beforeEach(() => {
  fixture = new HookFixture();
  socket = path.join(fixture.root, 'hooks.sock');
});
afterEach(() => {
  stop?.();
  stop = undefined;
  fixture.remove();
});

const call = (command: string) => ({ tool_use_id: 't1', tool_name: 'shell', tool_input: { command } });

it('answers another process with every reason to block, and passes the call on as it came', async () => {
  fixture
    .add('PreToolUse', when('rmdir', { decision: 'deny', reason: 'no deleting' }))
    .add('PreToolUse', when('rmdir', { decision: 'deny', reason: 'ask first' }));
  stop = serveToolHooks(new PluginHooks(fixture.hooks, 'other', '/workspace/agent'), socket);

  const ask = (command: string) => askToolHooks({ event: 'PreToolUse', fields: call(command) }, socket);
  expect(await ask('rmdir a')).toEqual({ deny: 'no deleting\nask first' });
  expect(await ask('ls')).toEqual({});
  expect(fixture.inputs('PreToolUse')[0]).toMatchObject({
    hook_event_name: 'PreToolUse',
    cwd: '/workspace/agent',
    ...call('rmdir a'),
  });
});

it('lets the asking process set only what is its own', async () => {
  fixture.add('PreToolUse').add('Stop');
  stop = serveToolHooks(new PluginHooks(fixture.hooks, 'other', '/workspace/agent'), socket);
  await askToolHooks({ event: 'PreToolUse', fields: { ...call('ls'), session_id: 'mine', cwd: '/tmp' } }, socket);
  expect(fixture.inputs('PreToolUse')[0].session_id).not.toBe('mine');
  expect(fixture.inputs('PreToolUse')[0].cwd).toBe('/workspace/agent');
  await askToolHooks({ event: 'Stop' as never, fields: {} }, socket);
  expect(fixture.inputs('Stop')).toEqual([]);
});

it('returns what PostToolUse hooks add', async () => {
  fixture.add('PostToolUse', when('ls', { additional_context: 'note it' }));
  stop = serveToolHooks(new PluginHooks(fixture.hooks, 'other', '/workspace/agent'), socket);
  const fields = { ...call('ls'), tool_result: 'a.txt' };
  expect(await askToolHooks({ event: 'PostToolUse', fields }, socket)).toEqual({ context: 'note it' });
});

it('lets the provider complete the fields, and runs the hooks also when it fails to', async () => {
  fixture.add('PreToolUse');
  let ask = 0;
  stop = serveToolHooks(new PluginHooks(fixture.hooks, 'other', '/workspace/agent'), socket, async ({ fields }) => {
    if (++ask > 1) throw new Error('unknown');
    return { ...fields, tool_name: 'completed' };
  });
  await askToolHooks({ event: 'PreToolUse', fields: call('ls'), cwd: '/work' }, socket);
  await askToolHooks({ event: 'PreToolUse', fields: call('ls'), cwd: '/work' }, socket);
  expect(fixture.inputs('PreToolUse').map(({ tool_name }) => tool_name)).toEqual(['completed', 'shell']);
});

it('waits for a hook that takes longer than the server default', async () => {
  fixture.add('PreToolUse', `sleep 11; printf '{"decision":"deny","reason":"late"}'`);
  stop = serveToolHooks(new PluginHooks(fixture.hooks, 'other', '/workspace/agent'), socket);
  expect(await askToolHooks({ event: 'PreToolUse', fields: call('ls') }, socket)).toEqual({
    deny: 'late',
  });
}, 20_000);

it.if(process.platform === 'linux')('leaves no file the agent could delete', async () => {
  fixture.add('PreToolUse', when('ls', { decision: 'deny', reason: 'no' }));
  stop = serveToolHooks(new PluginHooks(fixture.hooks, 'other', '/workspace/agent'));
  expect(fs.existsSync(TOOL_HOOKS_SOCKET.replace('\0', '/tmp/'))).toBe(false);
  expect(await askToolHooks({ event: 'PreToolUse', fields: call('ls') })).toEqual({ deny: 'no' });
});

it('has no say when the runner is not there', async () => {
  expect(await askToolHooks({ event: 'PreToolUse', fields: call('ls') }, socket)).toEqual({});
});
