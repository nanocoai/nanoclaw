/**
 * The agent SDK ships one Claude binary per libc. Bun installs only the one that
 * fits the image when bun.lock carries `libc` on each Linux entry; without it,
 * both land in the image (about 320 MB more). Dependabot's lockfile updates drop
 * the field, and neither `bun install` nor `--frozen-lockfile` reports it.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const PREFIX = '@anthropic-ai/claude-agent-sdk-linux-';

// bun.lock is JSON with trailing commas, which YAML flow syntax accepts.
const lock = parse(readFileSync(new URL('./agent-runner/bun.lock', import.meta.url), 'utf8')) as {
  packages: Record<string, [string, string, { libc?: string }, string]>;
};
const linuxBinaries = Object.keys(lock.packages).filter((name) => name.includes(PREFIX));

describe('agent-runner bun.lock', () => {
  it('lists the Linux builds of the agent SDK', () => {
    expect(linuxBinaries).toContain(`${PREFIX}x64`);
    expect(linuxBinaries).toContain(`${PREFIX}arm64`);
  });

  it.each(linuxBinaries)('keeps the libc field on %s', (name) => {
    const libc = name.endsWith('-musl') ? 'musl' : 'glibc';
    expect(
      lock.packages[name][2].libc,
      `Add "libc": "${libc}" after "cpu" to the ${name} entry in container/agent-runner/bun.lock. ` +
        '`bun install` does not put it back.',
    ).toBe(libc);
  });
});
