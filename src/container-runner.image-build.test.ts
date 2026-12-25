/**
 * The per-group image build runs from an isolated temporary directory under
 * DATA_DIR (inside the install folder). A folder name with a space must reach
 * docker as one argument, DATA_DIR contents must stay outside the build
 * context, the temporary directory must be removed afterward, and invalid
 * package entries must be rejected before invoking docker.
 * A stub `docker` on PATH records the argv it receives, one argument per line.
 */
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  const root = mkdtempSync(join(tmpdir(), 'image-build-'));
  return {
    root,
    dataDir: join(root, 'My NanoClaw', 'data'),
    getContainerConfigMock: vi.fn(async () => ({ packages_apt: '["curl"]', packages_npm: '[]' })),
  };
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
  getContainerConfig: fixture.getContainerConfigMock,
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
const metaDir = path.join(fixture.root, 'meta');
const failBuildFlag = path.join(fixture.root, 'fail-build');
const originalPath = process.env.PATH;

beforeAll(() => {
  fs.mkdirSync(fixture.dataDir, { recursive: true });
  fs.writeFileSync(path.join(fixture.dataDir, 'v2.db'), 'synthetic-db-sentinel');
  fs.mkdirSync(binDir);
  fs.mkdirSync(callsDir);
  fs.mkdirSync(metaDir);
  fs.writeFileSync(
    path.join(binDir, 'docker'),
    `#!/bin/sh
n=$(ls "${callsDir}" | wc -l | tr -d ' ')
printf '%s\n' "$@" > "${callsDir}/$n"
if [ "$1" = image ]; then
  echo sha256:fixture
  exit 0
fi
if [ "$1" = build ]; then
  pwd > "${metaDir}/build.cwd"
  ls -A > "${metaDir}/build.entries"
  [ -f .dockerignore ] && cat .dockerignore > "${metaDir}/build.dockerignore"
  [ -f "${failBuildFlag}" ] && exit 1
fi
exit 0
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
});

beforeEach(() => {
  fs.rmSync(callsDir, { recursive: true, force: true });
  fs.mkdirSync(callsDir);
  fs.rmSync(metaDir, { recursive: true, force: true });
  fs.mkdirSync(metaDir);
  fs.rmSync(failBuildFlag, { force: true });
  fixture.getContainerConfigMock.mockReset();
  fixture.getContainerConfigMock.mockResolvedValue({ packages_apt: '["curl"]', packages_npm: '[]' });
});

afterAll(() => {
  process.env.PATH = originalPath;
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

function recordedCalls(): string[][] {
  return fs
    .readdirSync(callsDir)
    .sort((a, b) => Number(a) - Number(b))
    .map((name) => fs.readFileSync(path.join(callsDir, name), 'utf8').replace(/\n$/, '').split('\n'));
}

describe('buildAgentGroupImage', () => {
  it('builds from an isolated temp context under DATA_DIR with spaces and cleans it up', async () => {
    fixture.getContainerConfigMock.mockResolvedValue({
      packages_apt: '["curl","g++","python3.11-dev"]',
      packages_npm: '["@scope/pkg-name","lodash"]',
    });

    await buildAgentGroupImage('ag-1');

    const buildCwd = fs.readFileSync(path.join(metaDir, 'build.cwd'), 'utf8').trim();
    const entries = fs.readFileSync(path.join(metaDir, 'build.entries'), 'utf8').trim().split('\n').sort();
    const dockerignore = fs.readFileSync(path.join(metaDir, 'build.dockerignore'), 'utf8');

    expect(buildCwd).not.toBe(fixture.dataDir);
    expect(path.dirname(buildCwd)).toBe(fixture.dataDir);
    expect(path.basename(buildCwd)).toMatch(/^\.image-build-/);
    expect(entries).toEqual(['.dockerignore', 'Dockerfile']);
    expect(entries).not.toContain('v2.db');
    expect(dockerignore).toBe('*\n');
    expect(fs.existsSync(buildCwd)).toBe(false);
    expect(fs.readdirSync(fixture.dataDir)).toEqual(['v2.db']);

    expect(recordedCalls()).toEqual([
      ['image', 'inspect', '--format', '{{.Id}}', 'nanoclaw-agent:fixture'],
      ['build', '-t', 'nanoclaw-agent:ag-1', '-f', path.join(buildCwd, 'Dockerfile'), '.'],
    ]);
  });

  it('removes the temporary build context directory when docker build fails', async () => {
    fs.writeFileSync(failBuildFlag, '1');

    await expect(buildAgentGroupImage('ag-1')).rejects.toThrow();

    const buildCwd = fs.readFileSync(path.join(metaDir, 'build.cwd'), 'utf8').trim();
    expect(fs.existsSync(buildCwd)).toBe(false);
    expect(fs.readdirSync(fixture.dataDir)).toEqual(['v2.db']);
  });

  it.each([
    ['apt newline', '["curl\nRUN id"]', '[]'],
    ['apt single quote', `["curl'"]`, '[]'],
    ['apt space', '["curl wget"]', '[]'],
    ['apt semicolon', '["curl;id"]', '[]'],
    ['apt and-list', '["curl&&id"]', '[]'],
    ['apt leading dash', '["--allow-unauthenticated"]', '[]'],
    ['apt empty string', '[""]', '[]'],
    ['apt non-string number', '[123]', '[]'],
    ['apt non-string null', '[null]', '[]'],
    ['apt non-string object', '[{}]', '[]'],
    ['npm newline', '[]', '["lodash\nRUN id"]'],
    ['npm single quote', '[]', `["pkg'"]`],
    ['npm space', '[]', '["lodash chalk"]'],
    ['npm semicolon', '[]', '["lodash;id"]'],
    ['npm and-list', '[]', '["lodash&&id"]'],
    ['npm version spec', '[]', '["@scope/pkg@1.0.0"]'],
    ['npm empty string', '[]', '[""]'],
    ['npm non-string number', '[]', '[42]'],
    ['packages_apt not an array', '{}', '[]'],
    ['packages_npm not an array', '[]', '"lodash"'],
  ])('rejects invalid stored package data (%s) before invoking docker', async (_label, aptJson, npmJson) => {
    fixture.getContainerConfigMock.mockResolvedValue({ packages_apt: aptJson, packages_npm: npmJson });

    await expect(buildAgentGroupImage('ag-1')).rejects.toThrow();

    expect(recordedCalls()).toEqual([]);
    expect(fs.readdirSync(fixture.dataDir)).toEqual(['v2.db']);
  });
});
