import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { heartbeatPath } from '../heartbeat.js';
import { closeSessionDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { MockProvider } from '../providers/mock.js';
import type { AgentProvider } from '../providers/types.js';
import { HookFixture } from '../test-utils/plugin-hooks.js';
import { createPluginHooks, PluginHooks } from './index.js';

let fixture: HookFixture;
const savedHeartbeat = process.env.NANOCLAW_HEARTBEAT_PATH;
beforeEach(() => {
  initTestSessionDb();
  fixture = new HookFixture();
  process.env.NANOCLAW_HEARTBEAT_PATH = path.join(fixture.root, 'heartbeat');
});
afterEach(() => {
  if (savedHeartbeat === undefined) delete process.env.NANOCLAW_HEARTBEAT_PATH;
  else process.env.NANOCLAW_HEARTBEAT_PATH = savedHeartbeat;
  closeSessionDb();
  fixture.remove();
});

describe('PluginHooks', () => {
  it('keeps the runner alive while a hook runs', async () => {
    fixture.add('Stop', 'sleep 1.5');
    const hooks = new PluginHooks(fixture.hooks, 'mock', '/tmp', 200);
    const running = hooks.stop(false);
    await Bun.sleep(1_000);
    expect(Date.now() - fs.statSync(heartbeatPath()).mtimeMs).toBeLessThan(700);
    await running;
  });

  it('gives a conversation from before the plugin an id, but no SessionStart', async () => {
    fixture.add('SessionStart').add('Stop');
    const first = new PluginHooks(fixture.hooks, 'mock', '/tmp');
    await first.openSession('old-conversation');
    await first.stop(false);
    const afterRestart = new PluginHooks(fixture.hooks, 'mock', '/tmp');
    await afterRestart.openSession('old-conversation');
    await afterRestart.stop(false);
    expect(fixture.inputs('SessionStart')).toEqual([]);
    expect(fixture.inputs('Stop')).toHaveLength(2);
    expect(fixture.sessionIds().size).toBe(1);
  });

  it('holds what SessionStart added back from a slash command, for the next message', async () => {
    fixture.add('SessionStart', `printf '{"additional_context":"rules"}'`);
    const hooks = new PluginHooks(fixture.hooks, 'mock', '/tmp');
    await hooks.openSession(undefined);
    expect(hooks.withContext('/compact', [], true)).toBe('/compact');
    expect(hooks.withContext('hello', [])).toBe('<plugin-context plugin="guard">\nrules\n</plugin-context>\nhello');
    expect(hooks.withContext('again', [])).toBe('again');
  });
});

// Root writes anywhere, so the read-only stand-in below needs a normal user.
describe.skipIf(process.getuid?.() === 0)('createPluginHooks', () => {
  const plugin = () => path.join(fixture.root, 'plugins', 'guard');
  beforeEach(() => {
    fs.mkdirSync(plugin(), { recursive: true });
    const schema = (file: string) => `https://agent-plugins.org/schemas/1.1.0/${file}.schema.json`;
    fs.writeFileSync(path.join(plugin(), 'plugin.json'), JSON.stringify({ $schema: schema('plugin'), name: 'guard' }));
    const hooks = { Stop: [{ command: 'node' }] };
    fs.writeFileSync(path.join(plugin(), 'hooks.json'), JSON.stringify({ $schema: schema('hooks'), hooks }));
    fs.chmodSync(plugin(), 0o555);
  });
  afterEach(() => fs.chmodSync(plugin(), 0o755));

  it('hands the hooks to a provider that can run all of them, and runs none otherwise', () => {
    const registered: PluginHooks[] = [];
    const able: AgentProvider = Object.assign(new MockProvider(), {
      registerPluginHooks: (hooks: PluginHooks) => void registered.push(hooks),
    });
    expect(createPluginHooks(able, 'able', fixture.root)).toBe(registered[0]);
    expect(registered).toHaveLength(1);
    expect(createPluginHooks(new MockProvider(), 'mock', fixture.root)).toBeUndefined();
  });
});
