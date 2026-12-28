/**
 * plugin.json validation, and the Agent Plugins versions NanoClaw accepts.
 *
 * Hand-rolled against the published schemas
 * (https://agent-plugins.org/schemas/<version>/plugin.schema.json), no new
 * dependency. The manifest is a closed object: unknown top-level fields are
 * NON-fatal (report + ignore, the forward-compatibility valve); every other
 * schema violation rejects the whole plugin.
 */
export const PLUGIN_MANIFEST_FILE = 'plugin.json';

/** What an Agent Plugins version allows, where the versions differ. */
export interface PluginSpec {
  version: string;
  /** plugin.json string fields added since 1.0.0. */
  extraFields: string[];
  /** A malformed plugin.json `extensions` rejects the plugin instead of being ignored. */
  strictExtensions: boolean;
  /** An mcp.json server may carry `extensions`. */
  serverExtensions: boolean;
  /** The version defines hooks.json. */
  hooks: boolean;
}

/**
 * Every version NanoClaw accepts. Add a row only once the reader implements that
 * version's rules: the spec has clients refuse versions they don't recognize.
 */
const PLUGIN_SPECS: PluginSpec[] = [
  { version: '1.0.0', extraFields: [], strictExtensions: false, serverExtensions: false, hooks: false },
  {
    version: '1.1.0',
    extraFields: ['displayName', 'privacyPolicyUrl', 'termsOfServiceUrl'],
    strictExtensions: true,
    serverExtensions: true,
    hooks: true,
  },
];

/** The `$schema` value a plugin.json or mcp.json of this version declares. */
export function schemaUrl(file: 'plugin' | 'mcp', version: string): string {
  return `https://agent-plugins.org/schemas/${version}/${file}.schema.json`;
}

export const PLUGIN_SCHEMA_URL = schemaUrl('plugin', '1.0.0');
export const MCP_SCHEMA_URL = schemaUrl('mcp', '1.0.0');

export interface PluginManifest {
  /** The version the plugin targets, declared by its `$schema`. */
  spec: PluginSpec;
  name: string;
  version?: string;
  description?: string;
  /** Namespace → payload. Foreign namespaces are kept but never validated. */
  extensions: Record<string, unknown>;
  /** Non-fatal notices (unknown fields, ignored extensions). */
  report: string[];
}

const STRING_FIELDS = ['version', 'description', 'homepage', 'repository', 'license'];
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

/** A well-formed `extensions` field: namespace → object, contents unchecked. */
export function isExtensionData(value: unknown): value is Record<string, Record<string, unknown>> {
  return isPlainObject(value) && Object.values(value).every(isPlainObject);
}

/** Validate a parsed plugin.json document. Fatal violations throw. */
export function parsePluginManifest(raw: unknown): PluginManifest {
  if (!isPlainObject(raw)) throw new Error('plugin.json must be a JSON object');
  const report: string[] = [];

  const spec = PLUGIN_SPECS.find(({ version }) => raw.$schema === schemaUrl('plugin', version));
  if (!spec) {
    const accepted = PLUGIN_SPECS.map(({ version }) => `"${schemaUrl('plugin', version)}"`);
    throw new Error(`plugin.json $schema must be ${accepted.join(' or ')}`);
  }
  const stringFields = [...STRING_FIELDS, ...spec.extraFields];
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
    if (spec.strictExtensions && !isExtensionData(raw.extensions)) {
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
    spec,
    name: raw.name,
    ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    extensions,
    report,
  };
}
