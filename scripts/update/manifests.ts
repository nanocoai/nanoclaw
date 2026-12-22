/** Manifests whose dependency lists the update can merge when git stops on adjacent lines. */
export const MANIFESTS = ['package.json', 'container/agent-runner/package.json'];

const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

type Manifest = Record<string, unknown>;

function isObject(value: unknown): value is Manifest {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function section(manifest: Manifest, name: string): Map<string, unknown> {
  const value = Object.hasOwn(manifest, name) ? manifest[name] : undefined;
  return new Map(isObject(value) ? Object.entries(value) : []);
}

function sorted(keys: string[]): boolean {
  return keys.every((key, i) => i === 0 || keys[i - 1] < key);
}

/** Every dependency section that lists the package, with the version there. */
function listings(manifest: Manifest, name: string): string {
  return SECTIONS.filter((s) => section(manifest, s).has(name))
    .map((s) => `${s}=${JSON.stringify(section(manifest, s).get(name))}`)
    .join(';');
}

/**
 * Upstream's manifest with the install's own dependency changes put back.
 * Returns nothing, leaving the conflict to the operator, when the install
 * changed anything else, when both sides changed one package, or when
 * upstream's layout could not be kept.
 */
export function mergeManifest(base: string, ours: string, theirs: string): string | undefined {
  const indent = /^([ \t]+)"/m.exec(theirs)?.[1] ?? '';
  const format = (value: Manifest): string => `${JSON.stringify(value, null, indent)}\n`;
  let manifests: unknown[];
  try {
    manifests = [base, ours, theirs].map((text) => JSON.parse(text));
  } catch {
    return undefined;
  }
  const [ancestor, local, upstream] = manifests;
  if (!isObject(ancestor) || !isObject(local) || !isObject(upstream)) return undefined;
  if (format(upstream).trim() !== theirs.trim()) return undefined;
  const rest = (manifest: Manifest) => Object.entries(manifest).filter(([key]) => !SECTIONS.includes(key));
  if (!same(rest(local), rest(ancestor))) return undefined;

  const merged = new Map(Object.entries(upstream));
  const changed = new Set<string>();
  for (const name of SECTIONS) {
    const [was, mine, theirDeps] = [ancestor, local, upstream].map((manifest) => section(manifest, name));
    const deps = new Map(theirDeps);
    for (const pkg of new Set([...was.keys(), ...mine.keys()])) {
      if (same(mine.get(pkg), was.get(pkg))) continue;
      if (!same(theirDeps.get(pkg), was.get(pkg)) && !same(theirDeps.get(pkg), mine.get(pkg))) return undefined;
      if (mine.has(pkg)) deps.set(pkg, mine.get(pkg));
      else deps.delete(pkg);
      changed.add(pkg);
    }
    if (deps.size === 0 && !merged.has(name)) continue;
    // Package managers keep these sorted; one sorted on both sides stays sorted.
    const keep = sorted([...theirDeps.keys()]) && sorted([...mine.keys()]);
    merged.set(name, Object.fromEntries(keep ? [...deps].sort(([a], [b]) => (a < b ? -1 : 1)) : deps));
  }
  const result = Object.fromEntries(merged);
  // Upstream may list a package the install changed in another section, where one entry shadows the other.
  for (const pkg of changed) if (listings(result, pkg) !== listings(local, pkg)) return undefined;
  return format(result);
}
