/**
 * Finds the hooks of the plugins stamped into this group. The host copies each
 * plugin to plugins/<name> and mounts that folder read-only; the hooks run from
 * there, so the agent can't edit a hook that checks it.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  HOOK_EVENTS,
  HOOKS_FILE,
  hooksSchemaFor,
  parsePluginHooks,
  type HookEvent,
} from '../plugin-hooks-config.generated.js';
import { expandPluginPaths, pluginDataDir } from '../plugin-mcp.js';

export interface LoadedHook {
  plugin: string;
  event: HookEvent;
  /** The command as the plugin wrote it, for logs. */
  command: string;
  /** What to launch: a bare program name, or an absolute path in the plugin. */
  file: string;
  args: string[];
  pluginRoot: string;
  pluginData: string;
}

function isWritable(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Every valid hook under `pluginsDir`, by plugin name. Never throws. */
export function loadPluginHooks(pluginsDir: string, log: (msg: string) => void): LoadedHook[] {
  let names: string[];
  try {
    names = fs.readdirSync(pluginsDir).sort();
  } catch {
    return []; // no plugins folder
  }
  return names.flatMap((plugin) => {
    try {
      return loadPlugin(plugin, path.join(pluginsDir, plugin), log);
    } catch (err) {
      log(`WARNING: hooks of plugin "${plugin}" not loaded: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  });
}

function loadPlugin(plugin: string, pluginRoot: string, log: (msg: string) => void): LoadedHook[] {
  const hooksFile = path.join(pluginRoot, HOOKS_FILE);
  if (!fs.existsSync(hooksFile)) return [];
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8')) as { $schema?: unknown };
  const schema = hooksSchemaFor(manifest.$schema);
  if (schema === null) return [];

  if (isWritable(pluginRoot)) {
    log(`WARNING: hooks of plugin "${plugin}" not loaded: the agent can write to ${pluginRoot}`);
    return [];
  }

  const { handlers, report } = parsePluginHooks(fs.readFileSync(hooksFile, 'utf8'), schema);
  for (const line of report) log(`WARNING: plugin "${plugin}": ${line}`);

  const pluginData = pluginDataDir(pluginRoot);
  return HOOK_EVENTS.flatMap((event) =>
    (handlers[event] ?? []).map(({ command, args }) => ({
      plugin,
      event,
      command,
      file: command.startsWith('./') ? path.join(pluginRoot, command) : command,
      args: args.map((arg) => expandPluginPaths(arg, pluginRoot, pluginData)),
      pluginRoot,
      pluginData,
    })),
  );
}
