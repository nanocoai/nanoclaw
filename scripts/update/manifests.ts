/** Manifests the update can merge when the install only added dependencies. */
export const MANIFESTS = ['package.json', 'container/agent-runner/package.json'];

const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

type Manifest = Record<string, unknown>;

function isObject(value: unknown): value is Manifest {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function section(manifest: Manifest, name: string): [string, unknown][] {
  const value = Object.hasOwn(manifest, name) ? manifest[name] : undefined;
  return isObject(value) ? Object.entries(value) : [];
}

/**
 * Upstream's manifest plus the dependencies the install added. Returns nothing,
 * leaving the conflict to the operator, when the install changed anything else,
 * when upstream lists an added package too, or when upstream's layout could not
 * be kept.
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

  const merged: Manifest = { ...upstream };
  const without: Manifest = { ...local };
  const taken = new Set(SECTIONS.flatMap((name) => section(upstream, name).map(([pkg]) => pkg)));
  for (const name of SECTIONS) {
    const known = new Set(section(ancestor, name).map(([pkg]) => pkg));
    const added = section(local, name).filter(([pkg]) => !known.has(pkg));
    if (added.length === 0) continue;
    if (added.some(([pkg]) => taken.has(pkg))) return undefined;
    if (Object.hasOwn(ancestor, name)) {
      without[name] = Object.fromEntries(section(local, name).filter(([pkg]) => known.has(pkg)));
    } else {
      delete without[name];
    }
    // Package managers keep these sorted.
    const entries = [...section(upstream, name), ...added].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    merged[name] = Object.fromEntries(entries);
  }
  // Without its added packages, the install's manifest must be the base's.
  if (JSON.stringify(without) !== JSON.stringify(ancestor)) return undefined;
  return format(merged);
}
