/**
 * Canonical hooks.json reader (Agent Plugins §7.3), shared by the host, which
 * reports problems at install, and the runner, which runs the hooks. Both must
 * agree on what is valid, or a hook the install accepted would never fire.
 *
 * Edit `src/plugin-hooks-config.ts` only, then run `pnpm plugin-hooks:generate`. The
 * runner copy is checked in because the Node host and Bun container are packaged
 * independently and deliberately share no runtime module. Keep this file import-free.
 */
export const HOOKS_FILE = 'hooks.json';

/** The moments a hook can run at, in the order they happen. */
export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface HookHandler {
  /** A bare program name, or a `./` path inside the plugin. */
  command: string;
  args: string[];
}

export interface PluginHooks {
  handlers: Partial<Record<HookEvent, HookHandler[]>>;
  /** What was skipped and why, one line each. */
  report: string[];
}

/** Agent Plugins versions that define hooks.json with the rules below. */
const HOOK_VERSIONS = ['1.1.0'];

const HANDLER_FIELDS = new Set(['command', 'args', 'extensions']);

function schemaUrl(file: 'plugin' | 'hooks', version: string): string {
  return `https://agent-plugins.org/schemas/${version}/${file}.schema.json`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The `$schema` a plugin's hooks.json must declare, from its plugin.json
 * `$schema`. Null when that version has no hooks: the file is then ignored.
 */
export function hooksSchemaFor(pluginSchema: unknown): string | null {
  const version = HOOK_VERSIONS.find((candidate) => pluginSchema === schemaUrl('plugin', candidate));
  return version === undefined ? null : schemaUrl('hooks', version);
}

/**
 * Read hooks.json text. A bad file turns off this plugin's hooks, a bad event
 * only that event, and a bad handler only that handler. Never throws.
 */
export function parsePluginHooks(text: string, schema: string): PluginHooks {
  const off = (reason: string): PluginHooks => ({
    handlers: {},
    report: [`${HOOKS_FILE}: ${reason}; no hooks will run`],
  });

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return off('not valid JSON');
  }
  if (!isPlainObject(raw)) return off('not a JSON object');
  if (raw.$schema !== schema) return off(`$schema must be "${schema}" to match plugin.json`);
  const unknownField = Object.keys(raw).find((key) => key !== '$schema' && key !== 'hooks');
  if (unknownField !== undefined) return off(`allows exactly $schema and hooks (found ${quoteText(unknownField)})`);
  if (!isPlainObject(raw.hooks)) return off('hooks must be an object');

  const handlers: PluginHooks['handlers'] = {};
  const report: string[] = [];
  for (const [name, entries] of Object.entries(raw.hooks)) {
    const event = HOOK_EVENTS.find((candidate) => candidate === name);
    if (!event) {
      report.push(`${HOOKS_FILE}: unknown event ${quoteText(name)} skipped`);
      continue;
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      report.push(`${HOOKS_FILE}: ${event} skipped: must be a nonempty array`);
      continue;
    }
    const valid: HookHandler[] = [];
    entries.forEach((entry, index) => {
      const handler = readHandler(entry);
      if (typeof handler === 'string') report.push(`${HOOKS_FILE}: ${event} hook ${index + 1} skipped: ${handler}`);
      else valid.push(handler);
    });
    if (valid.length > 0) handlers[event] = valid;
  }
  return { handlers, report };
}

/** Plugin text for a terminal or a log: in quotes, with nothing left that could redraw or forge a line. */
export function quoteText(text: string): string {
  const escape = (char: string) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
  return JSON.stringify(text).replace(/\p{C}/gu, (chars) => chars.split('').map(escape).join(''));
}

/** Validate one handler. Returns it, or the reason to skip it. */
function readHandler(entry: unknown): HookHandler | string {
  if (!isPlainObject(entry)) return 'not an object';
  const unknownField = Object.keys(entry).find((key) => !HANDLER_FIELDS.has(key));
  if (unknownField !== undefined) return `unknown field ${quoteText(unknownField)}`;

  const { command, args = [], extensions = {} } = entry;
  if (typeof command !== 'string' || command === '') return 'command must be a nonempty string';
  // One token, as for a plugin's MCP servers: no shell string, no expansion. And
  // no control characters: the command is printed in terminals and logs.
  if (/[\s\p{C}]/u.test(command)) return 'command must be a single token (no shell strings)';
  if (command.includes('${')) return 'command does not support ${PLUGIN_ROOT}/${PLUGIN_DATA} expansion';
  if (command.startsWith('./')) {
    const segments = command.slice(2).split('/');
    if (segments.some((segment) => segment === '..' || segment === '')) return 'command escapes the plugin root';
  } else if (command === '.' || command === '..' || /[/\\]/.test(command)) {
    return 'command must be a bare executable name or a ./-relative path';
  }
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string')) {
    return 'args must be an array of strings';
  }
  // NanoClaw implements no handler extensions; only their shape is checked.
  if (!isPlainObject(extensions) || !Object.values(extensions).every(isPlainObject)) {
    return 'extensions must be an object whose values are objects';
  }
  return { command, args };
}
