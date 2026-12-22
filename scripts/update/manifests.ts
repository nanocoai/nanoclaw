/** Manifests the update can merge by key when git stops on adjacent lines. */
export const MANIFESTS = ['package.json', 'container/agent-runner/package.json'];

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

/** Both sides changed the same value in different ways. */
class Diverged extends Error {}

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function same(a: Json | undefined, b: Json | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function get(object: JsonObject | undefined, key: string): Json | undefined {
  return object && Object.hasOwn(object, key) ? object[key] : undefined;
}

function sorted(keys: string[]): boolean {
  return keys.every((key, i) => i === 0 || keys[i - 1] < key);
}

const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

/** `undefined` is a key that is absent, so a removal on one side merges like any other change. */
function merge(
  base: Json | undefined,
  ours: Json | undefined,
  theirs: Json | undefined,
  kind: 'manifest' | 'dependencies' | 'other' = 'other',
): Json | undefined {
  if (same(ours, theirs) || same(base, ours)) return theirs;
  if (same(base, theirs)) return ours;
  if (!isObject(ours) || !isObject(theirs) || (base !== undefined && !isObject(base))) throw new Diverged();
  // Key order can carry meaning (conditional exports), so outside the
  // dependency maps the local keys must be as upstream knew them.
  if (kind === 'other' && !same(Object.keys(ours), Object.keys(base ?? {}))) throw new Diverged();

  const keys = [...Object.keys(theirs), ...Object.keys(ours).filter((key) => !Object.hasOwn(theirs, key))];
  // Package managers keep dependency maps sorted; one sorted on both sides stays sorted.
  if (kind === 'dependencies' && sorted(Object.keys(theirs)) && sorted(Object.keys(ours))) keys.sort();
  const entries: [string, Json][] = [];
  for (const key of keys) {
    const inside = kind === 'manifest' && DEPENDENCY_SECTIONS.includes(key) ? 'dependencies' : 'other';
    const value = merge(get(base, key), get(ours, key), get(theirs, key), inside);
    if (value !== undefined) entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

/** Each package with every dependency section that lists it, and the version there. */
function listings(manifest: JsonObject): Map<string, string> {
  const found = new Map<string, string>();
  for (const section of DEPENDENCY_SECTIONS) {
    const map = get(manifest, section);
    if (!isObject(map)) continue;
    for (const [name, version] of Object.entries(map)) {
      found.set(name, `${found.get(name) ?? ''}${section}=${JSON.stringify(version)};`);
    }
  }
  return found;
}

/**
 * The merge left a package listed as neither side had it: in two sections so
 * one entry shadows the other, or gone though both sides kept it.
 */
function mixesSections(merged: JsonObject, ours: JsonObject, theirs: JsonObject): boolean {
  const [result, mine, upstream] = [merged, ours, theirs].map(listings);
  const names = new Set([...result.keys(), ...mine.keys(), ...upstream.keys()]);
  return [...names].some((name) => result.get(name) !== mine.get(name) && result.get(name) !== upstream.get(name));
}

/**
 * Three-way merge of a JSON manifest by key, laid out like upstream's copy.
 * Returns nothing when the two sides changed one value differently, when a
 * side is not valid JSON, or when upstream's layout could not be kept.
 */
export function mergeManifest(base: string, ours: string, theirs: string): string | undefined {
  const indent = /^([ \t]+)"/m.exec(theirs)?.[1] ?? '';
  const format = (value: Json): string => `${JSON.stringify(value, null, indent)}\n`;
  try {
    const [ancestor, local, upstream] = [base, ours, theirs].map((text) => JSON.parse(text) as Json);
    if (!isObject(local) || !isObject(upstream) || format(upstream).trim() !== theirs.trim()) return undefined;
    const merged = merge(ancestor, local, upstream, 'manifest');
    return isObject(merged) && !mixesSections(merged, local, upstream) ? format(merged) : undefined;
  } catch (err) {
    if (err instanceof Diverged || err instanceof SyntaxError) return undefined;
    throw err;
  }
}
