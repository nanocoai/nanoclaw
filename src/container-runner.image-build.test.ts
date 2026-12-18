/**
 * The per-group image build runs from DATA_DIR, which lives in the install
 * folder. A folder name with a space must reach docker as one argument.
 * A stub `docker` on PATH records the argv it receives, one argument per line.
 * The host's outbound proxy settings reach the build as build args (RUN steps get no host env).
 */
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  const root = mkdtempSync(join(tmpdir(), 'image-build-'));
  return { root, dataDir: join(root, 'My NanoClaw', 'data') };
});

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: fixture.dataDir,
  CONTAINER_IMAGE: 'nanoclaw-agent:fixture',
  CONTAINER_IMAGE_BASE: 'nanoclaw-agent',
}));
vi.mock('./db/agent-groups.js', () => ({
  getAgentGroup: vi.fn(async (id: string) => ({ id })),
}));
vi.mock('./db/container-configs.js', () => ({
  getContainerConfig: vi.fn(async () => ({ packages_apt: '["curl"]', packages_npm: '[]' })),
  updateContainerConfigScalars: vi.fn(async () => undefined),
}));
vi.mock('./drivers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./drivers/index.js')>()),
  getSessionDriver: () => ({ capabilities: () => ({ imageBuild: true }) }),
}));
vi.mock('./log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { buildAgentGroupImage } from './container-runner.js';

const binDir = path.join(fixture.root, 'bin');
const callsDir = path.join(fixture.root, 'calls');
const originalPath = process.env.PATH;
const proxyKeys = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy'];
const originalProxy = Object.fromEntries(proxyKeys.map((k) => [k, process.env[k]]));

beforeAll(() => {
  fs.mkdirSync(fixture.dataDir, { recursive: true });
  fs.mkdirSync(binDir);
  fs.mkdirSync(callsDir);
  fs.writeFileSync(
    path.join(binDir, 'docker'),
    `#!/bin/sh\nn=$(ls "${callsDir}" | wc -l | tr -d ' ')\nprintf '%s\\n' "$@" > "${callsDir}/$n"\n` +
      `[ "$1" = image ] && echo sha256:fixture\nexit 0\n`,
    { mode: 0o755 },
  );
  process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
});

beforeEach(() => {
  for (const k of proxyKeys) delete process.env[k];
  for (const name of fs.readdirSync(callsDir)) fs.rmSync(path.join(callsDir, name));
});

afterAll(() => {
  process.env.PATH = originalPath;
  for (const k of proxyKeys)
    if (originalProxy[k] === undefined) delete process.env[k];
    else process.env[k] = originalProxy[k];
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

function recordedCalls(): string[][] {
  return fs
    .readdirSync(callsDir)
    .sort((a, b) => Number(a) - Number(b))
    .map((name) => fs.readFileSync(path.join(callsDir, name), 'utf8').replace(/\n$/, '').split('\n'));
}

describe('buildAgentGroupImage', () => {
  it('hands docker the Dockerfile path as one argument when the install folder has a space', async () => {
    await buildAgentGroupImage('ag-1');
    expect(recordedCalls()).toEqual([
      ['image', 'inspect', '--format', '{{.Id}}', 'nanoclaw-agent:fixture'],
      ['build', '-t', 'nanoclaw-agent:ag-1', '-f', path.join(fixture.dataDir, 'Dockerfile.ag-1'), '.'],
    ]);
  });

  it('forwards the host proxy settings by name, skipping a loopback proxy the build cannot reach', async () => {
    process.env.HTTPS_PROXY = 'http://proxy.example:3128';
    process.env.http_proxy = 'http://proxy.example:3128';
    process.env.HTTP_PROXY = 'http://127.0.0.1:3128';
    process.env.NO_PROXY = 'localhost,127.0.0.1';
    await buildAgentGroupImage('ag-2');
    const build = recordedCalls()[1];
    expect(build.slice(0, 3)).toEqual(['build', '-t', 'nanoclaw-agent:ag-2']);
    const args = build.flatMap((a, i) => (build[i - 1] === '--build-arg' ? [a] : []));
    expect(args.sort()).toEqual(['HTTPS_PROXY', 'NO_PROXY', 'http_proxy']);
  });
});
