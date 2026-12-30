import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import path from 'node:path';

import { PluginHooks } from '../plugin-hooks/index.js';
import { serveToolHooks, TOOL_HOOKS_SOCKET } from '../plugin-hooks/tool-hooks.js';
import { HookFixture, when } from '../test-utils/plugin-hooks.js';
import { type CodexToolCall, profileCall, toolHooksRequest, withMcpProfile } from './codex-plugin-hook.js';

// Hook inputs as Codex 0.179.0 sends them.
const call = (tool_name: string, tool_input: unknown): CodexToolCall => ({
  hook_event_name: 'PreToolUse',
  cwd: '/workspace/agent',
  tool_use_id: 'exec-1',
  tool_name,
  tool_input,
});
const after = (tool_name: string, tool_input: unknown, tool_response: unknown): CodexToolCall => ({
  ...call(tool_name, tool_input),
  hook_event_name: 'PostToolUse',
  tool_response,
});
const patch = (...lines: string[]) =>
  call('apply_patch', { command: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') });

describe('the portable view of a Codex call', () => {
  it('describes a shell command and an image it opens', () => {
    expect(profileCall(call('Bash', { command: 'npm test' }))).toEqual({
      name: 'shell',
      input: { command: 'npm test' },
    });
    expect(profileCall(call('view_image', { path: 'a/b.png' }))).toEqual({
      name: 'file.read',
      input: { path: '/workspace/agent/a/b.png' },
    });
  });

  it('lists every file a patch touches, and not the file names inside its text', () => {
    const profile = profileCall(
      patch(
        '*** Add File: new.md',
        '+*** Delete File: only-text.md',
        '*** Update File: old.md',
        '*** Move to: sub/moved.md',
        '@@',
        '-*** Add File: only-text.md',
        '+two',
        '*** Delete File: /tmp/gone.md',
      ),
    );
    expect(profile).toEqual({
      name: 'file.modify',
      input: {
        operations: [
          { kind: 'write', path: '/workspace/agent/new.md' },
          { kind: 'edit', path: '/workspace/agent/old.md' },
          { kind: 'move', from: '/workspace/agent/old.md', to: '/workspace/agent/sub/moved.md' },
          { kind: 'delete', path: '/tmp/gone.md' },
        ],
      },
    });
  });

  it('reads a patch with Windows line endings, in all or some of its lines', () => {
    const lines = ['*** Begin Patch', '*** Delete File: a.md', '*** Delete File: b.md', '*** End Patch'];
    for (const command of [lines.join('\r\n'), `${lines[0]}\n${lines[1]}\r\n${lines[2]}\n${lines[3]}`]) {
      expect(profileCall(call('apply_patch', { command }))?.input).toEqual({
        operations: [
          { kind: 'delete', path: '/workspace/agent/a.md' },
          { kind: 'delete', path: '/workspace/agent/b.md' },
        ],
      });
    }
  });

  it.each([
    // Codex takes this one as a second file to add.
    ['an indented header', patch('*** Add File: a.md', '+x', '  *** Add File: hidden.md', '+y')],
    ['a file name with a space at the end', patch('*** Delete File: a.md ')],
    ['an MCP call, for the runner to add', call('mcp__srv__get_thing', {})],
    ['another Codex tool', call('collaborationspawn_agent', { message: 'x' })],
  ])('leaves out %s', (_name, input) => {
    expect(profileCall(input)).toBeUndefined();
  });

  it('adds the result only where Codex reports all of it', () => {
    const profileOf = (input: CodexToolCall) => toolHooksRequest(input).fields.tool_profile;
    expect(profileOf({ ...patch('*** Delete File: a.md'), hook_event_name: 'PostToolUse' })).toMatchObject({
      result: {},
    });
    // No exit code.
    const shell = toolHooksRequest(after('Bash', { command: 'ls' }, 'a.txt\n')).fields;
    expect(shell).toEqual({
      tool_use_id: 'exec-1',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      tool_result: 'a.txt\n',
    });
  });
});

it('describes an MCP call by the name the tool has on its server', () => {
  const before = { tool_name: 'mcp__srv__get_thing', tool_input: { q: 'x' } };
  const tool_profile = { name: 'mcp', input: { name: 'get-thing', arguments: { q: 'x' } } };
  expect(withMcpProfile(before, 'get-thing')).toEqual({ ...before, tool_profile });

  const result = { content: [{ type: 'text', text: 'found' }] };
  const done = { ...before, tool_result: result };
  expect(withMcpProfile(done, 'get-thing')).toEqual({ ...done, tool_profile: { ...tool_profile, result } });
  expect(withMcpProfile({ ...before, tool_result: 'not an MCP result' }, 'get-thing')).not.toHaveProperty(
    'tool_profile',
  );
});

describe('the command Codex runs', () => {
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
    stop = serveToolHooks(new PluginHooks(fixture.hooks, 'codex', '/workspace/agent'), socket);
  };
  const run = async (input: CodexToolCall) => {
    const child = Bun.spawn(['bun', path.join(import.meta.dir, 'codex-plugin-hook.ts')], {
      stdin: new Blob([JSON.stringify({ ...input, session_id: 'codex-thread', turn_id: 't', model: 'm' })]),
      env: { ...process.env, TMPDIR: fixture.root },
    });
    const text = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    return text ? JSON.parse(text) : undefined;
  };

  it('blocks a call with the reason of the hook, and says nothing about another', async () => {
    fixture.add('PreToolUse', when('rmdir', { decision: 'deny', reason: 'no deleting' }));
    serve();
    expect(await run(call('Bash', { command: 'rmdir a' }))).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'no deleting',
      },
    });
    expect(await run(call('Bash', { command: 'ls' }))).toBeUndefined();
    // Codex's own ids stay out: a hook sees the runner's session.
    expect(Object.keys(fixture.inputs('PreToolUse')[0]).sort()).toEqual([
      'cwd',
      'hook_event_name',
      'session_id',
      'tool_input',
      'tool_name',
      'tool_profile',
      'tool_use_id',
    ]);
  });

  it('tells a hook where the agent works, not where the call runs', async () => {
    fixture.add('PreToolUse');
    serve();
    await run({ ...patch('*** Delete File: a.md'), cwd: '/tmp/build' });
    expect(fixture.inputs('PreToolUse')[0]).toMatchObject({
      cwd: '/workspace/agent',
      tool_profile: { input: { operations: [{ kind: 'delete', path: '/tmp/build/a.md' }] } },
    });
  });

  it('adds the context of a PostToolUse hook', async () => {
    fixture.add('PostToolUse', when('a.txt', { additional_context: 'note it' }));
    serve();
    expect(await run(after('Bash', { command: 'ls' }, 'a.txt\n'))).toEqual({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'note it' },
    });
  });

  it('lets the call go on when the runner does not answer', async () => {
    expect(await run(call('Bash', { command: 'ls' }))).toBeUndefined();
  });
});
