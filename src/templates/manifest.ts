/**
 * plugin.json validation — the Agent Plugins 1.0.0 and 1.1.0 manifests.
 *
 * Hand-rolled against the published schemas
 * (https://agent-plugins.org/schemas/<version>/plugin.schema.json), no new
 * dependency. The manifest is a closed object: unknown top-level fields are
 * NON-fatal (report + ignore, the forward-compatibility valve); every other
 * schema violation rejects the whole plugin. The one difference between the
 * versions is `extensions`: malformed, 1.0.0 ignores it and 1.1.0 rejects.
 */
export const PLUGIN_SCHEMA_URL = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
export const MCP_SCHEMA_URL = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';
export const PLUGIN_SCHEMA_URL_1_1 = 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json';
export const MCP_SCHEMA_URL_1_1 = 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json';
export const PLUGIN_MANIFEST_FILE = 'plugin.json';

/** The Agent Plugins version a plugin targets, declared by its plugin.json `$schema`. */
export type SpecVersion = '1.0.0' | '1.1.0';

export interface PluginManifest {
  specVersion: SpecVersion;
  name: string;
  version?: string;
  description?: string;
  /** Namespace → payload. Foreign namespaces are kept but never validated. */
  extensions: Record<string, unknown>;
  /** Non-fatal notices (unknown fields, ignored extensions). */
  report: string[];
}

const STRING_FIELDS = ['version', 'description', 'homepage', 'repository', 'license'];
const STRING_FIELDS_1_1 = [...STRING_FIELDS, 'displayName', 'privacyPolicyUrl', 'termsOfServiceUrl'];
const AUTHOR_FIELDS = new Set(['name', 'email', 'url']);

// Published schema pattern: lowercase alphanumerics, hyphens, periods; must
// start and end alphanumeric; no "--" or ".." runs; 1–64 chars.
const NAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

export function isValidPluginName(name: string): boolean {
  return name.length >= 1 && name.length <= 64 && NAME_RE.test(name) && !name.includes('--') && !name.includes('..');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The shape every 1.1.0 `extensions` field shares: namespace → object, contents unchecked. */
export function isExtensionData(value: unknown): value is Record<string, Record<string, unknown>> {
  return isPlainObject(value) && Object.values(value).every(isPlainObject);
}

/** Validate a parsed plugin.json document. Fatal violations throw. */
export function parsePluginManifest(raw: unknown): PluginManifest {
  if (!isPlainObject(raw)) throw new Error('plugin.json must be a JSON object');
  const report: string[] = [];

  if (raw.$schema !== PLUGIN_SCHEMA_URL && raw.$schema !== PLUGIN_SCHEMA_URL_1_1) {
    throw new Error(`plugin.json $schema must be "${PLUGIN_SCHEMA_URL}" or "${PLUGIN_SCHEMA_URL_1_1}"`);
  }
  const specVersion: SpecVersion = raw.$schema === PLUGIN_SCHEMA_URL_1_1 ? '1.1.0' : '1.0.0';
  const stringFields = specVersion === '1.1.0' ? STRING_FIELDS_1_1 : STRING_FIELDS;
  const knownFields = new Set(['$schema', 'name', 'author', 'keywords', 'extensions', ...stringFields]);
  if (typeof raw.name !== 'string' || !isValidPluginName(raw.name)) {
    throw new Error(
      'plugin.json name must be 1-64 chars of lowercase alphanumerics, hyphens, and periods, ' +
        'starting and ending alphanumeric, with no "--" or ".." runs',
    );
  }

  for (const field of stringFields) {
    if (raw[field] !== undefined && typeof raw[field] !== 'string') {
      throw new Error(`plugin.json ${field} must be a string`);
    }
  }
  if (raw.keywords !== undefined) {
    if (!Array.isArray(raw.keywords) || !raw.keywords.every((k) => typeof k === 'string')) {
      throw new Error('plugin.json keywords must be an array of strings');
    }
  }
  if (raw.author !== undefined) {
    if (!isPlainObject(raw.author)) throw new Error('plugin.json author must be an object');
    for (const [key, value] of Object.entries(raw.author)) {
      if (!AUTHOR_FIELDS.has(key)) throw new Error(`plugin.json author has unknown field "${key}"`);
      if (typeof value !== 'string') throw new Error(`plugin.json author.${key} must be a string`);
    }
  }

  // Foreign namespace payloads are deliberately NOT validated (spec §8.1:
  // ignore namespaces you don't implement).
  let extensions: Record<string, unknown> = {};
  if (raw.extensions !== undefined) {
    if (specVersion === '1.1.0' && !isExtensionData(raw.extensions)) {
      throw new Error('plugin.json extensions must be an object whose values are objects');
    }
    if (isPlainObject(raw.extensions)) {
      extensions = raw.extensions;
    } else {
      report.push('plugin.json: extensions is not an object; ignored');
    }
  }

  for (const key of Object.keys(raw)) {
    if (!knownFields.has(key)) report.push(`plugin.json: unknown field "${key}" ignored`);
  }

  return {
    specVersion,
    name: raw.name,
    ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    extensions,
    report,
  };
}
