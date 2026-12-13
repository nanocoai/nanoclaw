import { getProviderHostContract, registerProviderHostContract } from '../../../../src/provider-contracts/index.js';
if (!getProviderHostContract('codex'))
  registerProviderHostContract('codex', {
    ...getProviderHostContract('claude')!,
    modelDomains: ['openai.com', 'chatgpt.com'],
    modelEndpoints: {
      api: 'https://api.openai.com',
      subscription: 'https://chatgpt.com',
      token: 'https://auth.openai.com/oauth/token',
    },
  });
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { apiFailure, fakeConnection, service, type FakeService } from './fake-onecli.js';

// The install's vault, in memory: each test hands in its own.
const vault = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('./onecli-api.js', async (original) => ({
  ...(await original<typeof import('./onecli-api.js')>()),
  onecliConnection: () => vault.current,
}));
import { createCredentialStore } from './credential-store.js';
const useVault = (services: FakeService[] = []) => {
  const fake = fakeConnection({ 'vault-1': services });
  vault.current = fake.connection;
  return fake;
};
afterEach(() => vi.resetAllMocks());
it('saves an API key, or the login file a ChatGPT sign-in wrote, as an OpenAI LLM key', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-save-'));
  try {
    const fake = useVault();
    await createCredentialStore(root).save('codex', { kind: 'api-key', value: 'fixture-key' });
    const file = path.join(root, 'auth.json');
    fs.writeFileSync(file, '{"tokens":{"refresh_token":"fixture"}}', { mode: 0o600 });
    await createCredentialStore(root).save('codex', { kind: 'oauth', file });
    expect(fake.services.create.mock.calls).toEqual([
      ['vault-1', { kind: 'llm_key', provider: 'openai', name: 'Codex', value: 'fixture-key' }],
      [
        'vault-1',
        { kind: 'llm_key', provider: 'openai', name: 'Codex', value: '{"tokens":{"refresh_token":"fixture"}}' },
      ],
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
it('counts only credentials Codex groups will be granted, records them, and fails explicitly without a vault', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-has-'));
  const record = () =>
    JSON.parse(fs.readFileSync(path.join(root, 'data', 'onecli', 'provider-credentials.json'), 'utf8')).providers;
  try {
    // OpenCode's credentials are not Codex's: Codex setup must still sign in.
    const fake = useVault([
      service({ id: 'sec-oc', name: 'OpenCode openai' }),
      service({ id: 'sec-chatgpt', name: 'OpenCode ChatGPT', kind: 'llm_key', app: 'openai' }),
    ]);
    expect(await createCredentialStore(root).has('codex')).toBe(false);
    // A credential Codex setup saved is counted and recorded, so a retried login repairs the record.
    useVault([service({ id: 'sec-codex', name: 'Codex', kind: 'llm_key', app: 'openai' })]);
    expect(await createCredentialStore(root).has('codex')).toBe(true);
    expect(record()).toEqual({ codex: ['sec-codex'] });
    expect(fake.services.iterate).toHaveBeenCalledExactlyOnceWith('vault-1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  useVault().services.iterate.mockImplementation(() => {
    throw new Error('fixture-private-error');
  });
  await expect(createCredentialStore().has('codex')).rejects.toThrow('Cannot read the selected OneCLI vault');
});
it('records the created Codex secret id so Codex groups are granted it, and only after a successful save', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-record-'));
  const file = path.join(root, 'data', 'onecli', 'provider-credentials.json');
  try {
    const fake = useVault();
    await createCredentialStore(root).save('codex', { kind: 'api-key', value: 'fixture-key' });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).providers).toEqual({ codex: ['created-1'] });
    fs.rmSync(path.join(root, 'data'), { recursive: true });
    // Another key holds the name: OneCLI names this one.
    fake.services.create.mockRejectedValueOnce(apiFailure(409, 'CONFLICT'));
    await createCredentialStore(root).save('codex', { kind: 'api-key', value: 'fixture-key' });
    expect(fake.services.create.mock.calls[2][1]).not.toHaveProperty('name');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).providers).toEqual({ codex: ['created-2'] });
    fs.rmSync(path.join(root, 'data'), { recursive: true });
    fake.services.create.mockRejectedValueOnce(apiFailure(422, 'VALIDATION', 'k is invalid'));
    await expect(createCredentialStore(root).save('codex', { kind: 'api-key', value: 'k' })).rejects.toThrow(
      /^OpenAI refused this key/,
    );
    fake.services.create.mockRejectedValueOnce(new Error('fixture-private-error'));
    await expect(createCredentialStore(root).save('codex', { kind: 'api-key', value: 'k' })).rejects.toThrow(
      'Cannot save Codex credentials',
    );
    expect(fs.existsSync(file)).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('Codex: a recorded id counts as connected; duplicate names without one do not, and nothing is recorded', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dupes-'));
  const file = path.join(root, 'data', 'onecli', 'provider-credentials.json');
  try {
    const dupes = () => useVault([service({ id: 'c1', name: 'Codex' }), service({ id: 'c2', name: 'Codex' })]);
    dupes();
    expect(await createCredentialStore(root).has('codex')).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ providers: { codex: ['c1'] }, matched: [] }));
    dupes();
    expect(await createCredentialStore(root).has('codex')).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).providers).toEqual({ codex: ['c1'] });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('Codex: a recorded id that left the vault is not replaced by another install’s same-named key', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-gone-'));
  const file = path.join(root, 'data', 'onecli', 'provider-credentials.json');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ providers: { codex: ['c-gone'] }, matched: ['codex'] }));
    useVault([service({ id: 'c-other', name: 'Codex' })]);
    expect(await createCredentialStore(root).has('codex')).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).providers).toEqual({ codex: ['c-gone'] });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('Codex: after the one-time match found nothing, a later same-named key is not adopted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-matched-'));
  const file = path.join(root, 'data', 'onecli', 'provider-credentials.json');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ providers: { codex: [] }, matched: ['codex'] }));
    useVault([service({ id: 'c-other', name: 'Codex' })]);
    expect(await createCredentialStore(root).has('codex')).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).providers).toEqual({ codex: [] });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
