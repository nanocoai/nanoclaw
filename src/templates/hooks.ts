/**
 * hooks.json on the host: checked at install, never run. The runner reads the
 * same file again from the read-only plugin mount, with the same checker.
 */
import fs from 'fs';
import path from 'path';

import {
  HOOK_EVENTS,
  HOOKS_FILE,
  hooksSchemaFor,
  parsePluginHooks,
  quoteText,
  type PluginHooks,
} from '../plugin-hooks-config.js';
import { schemaUrl, type PluginSpec } from './manifest.js';

const IN_PLUGIN = '${PLUGIN_ROOT}/';

export function readPluginHooks(pluginDir: string, spec: PluginSpec): PluginHooks {
  const file = path.join(pluginDir, HOOKS_FILE);
  const schema = hooksSchemaFor(schemaUrl('plugin', spec.version));
  if (schema === null || !fs.existsSync(file)) return { handlers: {}, report: [] };

  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { handlers: {}, report: [`${HOOKS_FILE}: cannot be read (${message}); no hooks will run`] };
  }
  const { handlers, report } = parsePluginHooks(text, schema);
  for (const [event, list] of Object.entries(handlers)) {
    for (const { command, args } of list) {
      // The plugin folder is read-only, so a file named in it has to ship with the plugin.
      const words = [command.replace(/^\.\//, IN_PLUGIN), ...args];
      const files = words.filter((word) => word.startsWith(IN_PLUGIN)).map((word) => word.slice(IN_PLUGIN.length));
      for (const name of files) {
        const inside = !path.normalize(name).startsWith('..');
        if (inside && fs.existsSync(path.join(pluginDir, name))) continue;
        report.push(`${HOOKS_FILE}: ${event} hook needs ${quoteText(name)}, which is not in the plugin`);
      }
    }
  }
  return { handlers, report };
}

/** One line per hook, for whoever installs or updates the plugin: when it runs, and what. */
export function describeHooks(handlers: PluginHooks['handlers']): string[] {
  return HOOK_EVENTS.flatMap((event) =>
    (handlers[event] ?? []).map(({ command, args }) => `${event}: ${[command, ...args].map(quote).join(' ')}`),
  );
}

/** Show where a word ends. */
function quote(word: string): string {
  return /^[\w./:=@%+,-]+$/.test(word) ? word : quoteText(word);
}
