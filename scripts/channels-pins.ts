// The channels branch keeps its own package.json and lockfile for the adapters
// it ships, and nothing ties them to the versions skills on main pin. This
// compares the two, so the channels tests run the adapter users get (#4552).
//
//   pnpm run skill-pins:channels [ref]   ref defaults to origin/channels

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';

import { GENERATE, NpmPin, collect, groupPins } from './skill-pins.js';

// For a package listed in several sections, pnpm installs and locks only the first of these.
const SECTIONS = ['optionalDependencies', 'dependencies', 'devDependencies'] as const;
type Section = (typeof SECTIONS)[number];

type Manifest = Partial<Record<Section, Record<string, string>>>;
type Lockfile = {
  importers?: Record<string, Partial<Record<Section, Record<string, { specifier?: string; version?: string }>>>>;
};

/** A pin `nc:dep` writes into the host package.json (no cwd, or cwd `.`). */
function hostPin(pin: NpmPin): boolean {
  if (pin.via !== 'nc:dep') return false;
  const cwd = pin.detail.match(/(?:^| )cwd:(\S+)/)?.[1];
  // normalize, not relative: relative would resolve against process.cwd().
  return cwd === undefined || path.posix.normalize(`${cwd}/`) === './';
}

/** The lockfile's entry in the same section: the specifier it was made from, and the version installed. */
function locked(lock: Lockfile, section: Section, name: string): { specifier?: string; version?: string } {
  const entry = lock.importers?.['.']?.[section]?.[name];
  // `0.1.1(chat@4.41.1)(...)` -> `0.1.1`
  return { specifier: entry?.specifier, version: entry?.version?.replace(/\(.*$/, '') };
}

/**
 * Packages both channels' package.json and a host skill pin list, where a
 * package.json section is not exactly the pin (a range drifts once a newer
 * version is out), the lockfile installs another version or was made from
 * another specifier (stale), or the skills pin two versions. Packages channels
 * does not list are fine: the skill adds them on install.
 */
export function channelsPinProblems(pins: Map<string, NpmPin[]>, pkg: Manifest, lock: Lockfile, ref: string): string[] {
  const problems: string[] = [];
  for (const [name, list] of [...pins].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const host = list.filter(hostPin);
    if (!host.length) continue;
    const declared = SECTIONS.flatMap((s) => {
      const spec = pkg[s]?.[name];
      return spec === undefined ? [] : [{ section: s, spec }];
    });
    if (!declared.length) continue;
    const wants = [...new Set(host.map((p) => p.version))];
    const { specifier, version } = locked(lock, declared[0].section, name);
    if (wants.length === 1 && [version, specifier, ...declared.map((d) => d.spec)].every((v) => v === wants[0])) {
      continue;
    }
    const has =
      declared.length === 1
        ? `"${declared[0].spec}"`
        : declared.map(({ section, spec }) => `"${spec}" in ${section}`).join(' and ');
    const at = host.map((p) => `${p.file}:${p.line}`).join(', ');
    const lockText = version ? `lockfile: "${specifier ?? '?'}" -> ${version}` : 'not in the lockfile';
    problems.push(`${name}: ${ref} has ${has} (${lockText}), the skills pin ${wants.join(' and ')} (${at})`);
  }
  return problems;
}

export function report(problems: string[], ref: string): { ok: boolean; message: string } {
  if (!problems.length) return { ok: true, message: `${ref} package.json matches the skill pins.` };
  return {
    ok: false,
    message: [
      `${ref} package.json or pnpm-lock.yaml does not match the skill pins:`,
      ...problems.map((p) => `  ${p}`),
      'Fix: if this change moved a skill pin, open a PR to channels with the same version, link it',
      'here, and merge that one first. Otherwise channels drifted on its own: fix it in a PR to channels.',
      'In that PR, set package.json to the exact pinned version (no ^ or ~). If the package has a patch,',
      'do what the skill does for that version: move the patch to it (rename the patches/ file, and set',
      'its pnpm.patchedDependencies key and path to the new name), or drop it if the new version no',
      'longer needs it. Then run `pnpm install` and commit package.json, pnpm-lock.yaml and patches/.',
      'If package.json is already exact and only the lockfile specifier differs, the lockfile is stale:',
      '`pnpm install` alone fixes it.',
      `If channels is right instead, change the pin in the skill and run \`${GENERATE}\`.`,
    ].join('\n'),
  };
}

const show = (root: string, ref: string, file: string) =>
  execFileSync('git', ['show', `${ref}:${file}`], { cwd: root, encoding: 'utf8' });

export function checkChannels(root: string, ref: string): { ok: boolean; message: string } {
  // Only the pins channels shares matter here; skill-pins:check reports every other pin problem.
  const { pins } = groupPins(collect(root));
  const pkg = JSON.parse(show(root, ref, 'package.json')) as Manifest;
  const lock = parse(show(root, ref, 'pnpm-lock.yaml')) as Lockfile;
  return report(channelsPinProblems(pins, pkg, lock, ref), ref);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkChannels(process.cwd(), process.argv[2] ?? 'origin/channels');
  (result.ok ? console.log : console.error)(result.message);
  process.exitCode = result.ok ? 0 : 1;
}
