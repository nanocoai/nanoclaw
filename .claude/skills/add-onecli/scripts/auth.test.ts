import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apiFailure, fakeConnection, service, type FakeService } from './fake-onecli.js';

const child = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawnSync: child.spawn }));
const prompts = vi.hoisted(() => ({ select: vi.fn(), password: vi.fn() }));
vi.mock('@clack/prompts', () => ({
  select: prompts.select,
  password: prompts.password,
  isCancel: () => false,
  log: { success: vi.fn(), warn: vi.fn() },
}));
// The install's vault, in memory: each test hands in its own.
const vault = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('./onecli-api.js', async (original) => ({
  ...(await original<typeof import('./onecli-api.js')>()),
  onecliConnection: () => vault.current,
}));

import { run } from './auth.js';

let root: string;
const useVault = (services: FakeService[] = []) => {
  const fake = fakeConnection({ 'vault-1': services });
  vault.current = fake.connection;
  return fake;
};
const anthropic = (id: string, name: string) => service({ id, name, kind: 'llm_key', app: 'anthropic' });
const record = () =>
  JSON.parse(fs.readFileSync(path.join(root, 'data', 'onecli', 'provider-credentials.json'), 'utf8')).providers;
// The sign-in script writes the captured token to the path it is given.
const signIn = () =>
  child.spawn.mockImplementationOnce((_cmd: string, args: string[]) => {
    fs.writeFileSync(args[1], 'sk-ant-oat01-fixture');
    return { status: 0 };
  });
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-auth-'));
  vi.spyOn(process, 'cwd').mockReturnValue(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('records the id of a Claude key saved for a custom endpoint', async () => {
  vi.stubEnv('NANOCLAW_ANTHROPIC_BASE_URL', 'https://llm.example.test');
  vi.stubEnv('NANOCLAW_ANTHROPIC_AUTH_TOKEN', 'fixture-token');
  const fake = useVault();
  await run();
  expect(fake.services.create).toHaveBeenCalledExactlyOnceWith('vault-1', {
    kind: 'api_key',
    name: 'Anthropic',
    hostPattern: 'llm.example.test',
    injectionConfig: { headerName: 'Authorization', valueFormat: 'Bearer {value}' },
    value: 'fixture-token',
  });
  expect(record()).toEqual({ claude: ['created-1'] });
});

it('records the Anthropic secret a subscription sign-in saved', async () => {
  const fake = useVault([service({ id: 'sec-vercel', name: 'Vercel' })]);
  prompts.select.mockResolvedValueOnce('subscription');
  signIn();
  await run();
  expect(fake.services.create).toHaveBeenCalledExactlyOnceWith('vault-1', {
    kind: 'llm_key',
    provider: 'anthropic',
    name: 'Anthropic',
    value: 'sk-ant-oat01-fixture',
  });
  expect(record()).toEqual({ claude: ['created-1'] });
});

it('an already saved Anthropic key is recorded; a differently named or OpenCode key does not count as connected', async () => {
  useVault([anthropic('sec-a', 'Anthropic')]);
  await run();
  expect(record()).toEqual({ claude: ['sec-a'] });
  expect(prompts.select).not.toHaveBeenCalled();
  fs.rmSync(path.join(root, 'data'), { recursive: true });
  useVault([service({ id: 'sec-oc', name: 'OpenCode anthropic' }), anthropic('sec-bob', 'Anthropic (Bob)')]);
  prompts.select.mockResolvedValueOnce('skip');
  await run();
  expect(prompts.select).toHaveBeenCalledOnce();
  expect(fs.existsSync(path.join(root, 'data'))).toBe(false);
});

it('with duplicate Anthropic secrets and none recorded, asks to sign in and records only the new one', async () => {
  useVault([anthropic('sec-a', 'Anthropic'), anthropic('sec-b', 'Anthropic')]);
  prompts.select.mockResolvedValueOnce('subscription');
  signIn();
  await run();
  expect(prompts.select).toHaveBeenCalledOnce();
  expect(record()).toEqual({ claude: ['created-1'] });
});

it('a recorded Claude key counts as connected and another same-named key is not added', async () => {
  fs.mkdirSync(path.join(root, 'data', 'onecli'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'data', 'onecli', 'provider-credentials.json'),
    JSON.stringify({ providers: { claude: ['sec-own'] }, matched: [] }),
  );
  useVault([service({ id: 'sec-own', name: 'Anthropic' }), service({ id: 'sec-other', name: 'Anthropic' })]);
  await run();
  expect(prompts.select).not.toHaveBeenCalled();
  expect(record()).toEqual({ claude: ['sec-own'] });
});

const writeFile = (value: object) => {
  fs.mkdirSync(path.join(root, 'data', 'onecli'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'onecli', 'provider-credentials.json'), JSON.stringify(value));
};

it('a recorded Claude key that left the vault is not replaced by a same-named key', async () => {
  writeFile({ providers: { claude: ['sec-gone'] }, matched: ['claude'] });
  useVault([service({ id: 'sec-other', name: 'Anthropic' })]);
  prompts.select.mockResolvedValueOnce('skip');
  await run();
  expect(prompts.select).toHaveBeenCalledOnce();
  expect(record()).toEqual({ claude: ['sec-gone'] });
});

it('a login recorded while setup reads the vault is not widened by the name match', async () => {
  useVault().services.iterate.mockImplementationOnce(async function* () {
    writeFile({ providers: { claude: ['sec-own'] }, matched: [] });
    yield service({ id: 'sec-legacy', name: 'Anthropic' });
  });
  prompts.select.mockResolvedValueOnce('skip');
  await run();
  expect(record()).toEqual({ claude: ['sec-own'] });
});

it('lets OneCLI name the key when another holds the name', async () => {
  const fake = useVault();
  fake.services.create.mockRejectedValueOnce(apiFailure(409, 'CONFLICT'));
  prompts.select.mockResolvedValueOnce('subscription');
  signIn();
  await run();
  expect(fake.services.create.mock.calls[1][1]).not.toHaveProperty('name');
  expect(record()).toEqual({ claude: ['created-1'] });
});

it('a refused or failed save records nothing and never repeats the value', async () => {
  for (const [failure, message] of [
    [apiFailure(422, 'VALIDATION', 'sk-ant-oat01-fixture is invalid'), /^Anthropic refused this key/],
    [new TypeError('fetch failed sk-ant-oat01-fixture'), /Check that OneCLI is running/],
  ] as const) {
    useVault().services.create.mockRejectedValueOnce(failure);
    prompts.select.mockResolvedValueOnce('subscription');
    signIn();
    const error = await run().catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).not.toContain('sk-ant');
  }
  expect(fs.existsSync(path.join(root, 'data', 'onecli', 'provider-credentials.json'))).toBe(false);
});

it('saves a subscription token only under the name setup records', async () => {
  // A custom name would be saved but never recorded, so the group gets no key.
  const script = fs.readFileSync(path.join(__dirname, 'register-claude-token.sh'), 'utf8');
  expect(script).not.toMatch(/SECRET_NAME|onecli secrets/);
  const fake = useVault();
  prompts.select.mockResolvedValueOnce('subscription');
  signIn();
  await run();
  expect(fake.services.create.mock.calls[0][1]).toMatchObject({ name: 'Anthropic' });
  expect(record()).toEqual({ claude: ['created-1'] });
});

describe('pasted Claude keys', () => {
  const argv = process.argv;
  // What OneCLI was sent.
  let fake: ReturnType<typeof useVault>;
  const saved = () => fake.services.create.mock.calls[0]?.[1].value;
  beforeEach(() => {
    // No .env and no saved secret, so run() goes straight to the prompt.
    process.argv = [argv[0], argv[1], 'claude'];
    vi.stubEnv('NANOCLAW_ANTHROPIC_BASE_URL', '');
    fake = useVault();
  });
  afterEach(() => {
    process.argv = argv;
  });

  it('saves a pasted service-account API key, and the API-key prompt accepts every API key type', async () => {
    prompts.select.mockResolvedValueOnce('api');
    prompts.password.mockResolvedValueOnce(' sk-ant-svc01-\nfixture ');
    await run();
    expect(fake.services.create).toHaveBeenCalledWith(
      'vault-1',
      expect.objectContaining({ kind: 'llm_key', provider: 'anthropic' }),
    );
    expect(saved()).toBe('sk-ant-svc01-fixture');
    expect(record()).toEqual({ claude: ['created-1'] });
    const { message, validate } = prompts.password.mock.calls[0][0];
    expect(message).toMatch(/one workspace/);
    for (const key of ['sk-ant-api03-x', 'sk-ant-usr01-x', 'sk-ant-svc01-x']) expect(validate?.(key)).toBeUndefined();
    expect(validate?.('')).toBe('Required');
  });

  it('saves an OAuth token pasted into the API-key prompt the same way as the OAuth path', async () => {
    // OneCLI reads the auth mode from the value, so both paths make the same call.
    prompts.select.mockResolvedValueOnce('api');
    prompts.password.mockResolvedValueOnce(' sk-ant-oat01-\nfixture ');
    await run();
    expect(fake.services.create).toHaveBeenCalledExactlyOnceWith('vault-1', {
      kind: 'llm_key',
      provider: 'anthropic',
      name: 'Anthropic',
      value: 'sk-ant-oat01-fixture',
    });
    expect(prompts.password.mock.calls[0][0].validate?.('sk-ant-oat01-x')).toBeUndefined();
  });

  it('rejects an API key in the OAuth-token prompt', async () => {
    prompts.select.mockResolvedValueOnce('oauth');
    prompts.password.mockResolvedValueOnce('sk-ant-oat01-fixture');
    await run();
    const { validate } = prompts.password.mock.calls[0][0];
    expect(validate?.('sk-ant-oat01-x')).toBeUndefined();
    expect(validate?.('sk-ant-svc01-x')).toMatch(/sk-ant-oat/);
  });
});
