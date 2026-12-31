import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadPluginHooks } from './load.js';

let group: string;
let logs: string[];
const load = () => loadPluginHooks(path.join(group, 'plugins'), (msg) => logs.push(msg));

beforeEach(() => {
  group = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-load-'));
  logs = [];
});
afterEach(() => {
  for (const name of fs.existsSync(path.join(group, 'plugins')) ? fs.readdirSync(path.join(group, 'plugins')) : []) {
    fs.chmodSync(path.join(group, 'plugins', name), 0o755);
  }
  fs.rmSync(group, { recursive: true, force: true });
});

function plugin(name: string, hooks: unknown, { version = '1.1.0', mode = 0o555 } = {}): string {
  const root = path.join(group, 'plugins', name);
  fs.mkdirSync(root, { recursive: true });
  const schema = (file: string) => `https://agent-plugins.org/schemas/${version}/${file}.schema.json`;
  fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify({ $schema: schema('plugin'), name }));
  fs.writeFileSync(path.join(root, 'hooks.json'), JSON.stringify({ $schema: schema('hooks'), hooks }));
  fs.chmodSync(root, mode); // stands in for the read-only mount
  return root;
}

// Root writes anywhere, so the read-only stand-in above needs a normal user.
describe.skipIf(process.getuid?.() === 0)('loadPluginHooks', () => {
  it('resolves commands and expands the plugin paths in arguments only once', () => {
    const root = plugin('guard', {
      Stop: [{ command: 'node', args: ['${PLUGIN_ROOT}/a.js', '--data=${PLUGIN_DATA}', '${HOME}'] }],
      SessionStart: [{ command: './hooks/start' }],
    });
    const data = path.join(group, 'plugin-data', 'guard');
    const common = { plugin: 'guard', pluginRoot: root, pluginData: data };
    expect(load()).toEqual([
      { ...common, event: 'SessionStart', command: './hooks/start', file: path.join(root, 'hooks/start'), args: [] },
      { ...common, event: 'Stop', command: 'node', file: 'node', args: [`${root}/a.js`, `--data=${data}`, '${HOME}'] },
    ]);
    expect(logs).toEqual([]);
  });

  it('loads nothing the agent could edit, and says so', () => {
    plugin('open', { Stop: [{ command: 'node' }] }, { mode: 0o755 });
    expect(load()).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^WARNING: hooks of plugin "open" not loaded: the agent can write to /);
  });

  it('ignores a hooks.json in a 1.0 plugin', () => {
    plugin('old', { Stop: [{ command: 'node' }] }, { version: '1.0.0' });
    expect(load()).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('keeps the hooks of other plugins when one is broken', () => {
    const broken = plugin('broken', {}, { mode: 0o755 });
    fs.writeFileSync(path.join(broken, 'plugin.json'), '{');
    plugin('good', { Stop: [{ command: 'node' }, { command: 'a b' }] });
    expect(load().map((hook) => hook.plugin)).toEqual(['good']);
    expect(logs).toHaveLength(2);
    expect(logs.every((line) => line.startsWith('WARNING: '))).toBe(true);
  });

  it('is quiet when the group has no plugins', () => {
    expect(load()).toEqual([]);
    expect(logs).toEqual([]);
  });
});
