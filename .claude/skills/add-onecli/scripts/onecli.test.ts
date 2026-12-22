import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { onecliEnv, withInstallVault } from './onecli.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-cli-'));
  for (const name of ['ONECLI_URL', 'ONECLI_API_KEY', 'ONECLI_VAULT_ID']) vi.stubEnv(name, '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('onecliEnv', () => {
  it('runs as the install, never as the user’s own sign-in', () => {
    fs.writeFileSync(
      path.join(root, '.env'),
      'ONECLI_URL=http://127.0.0.1:10256/\nONECLI_API_KEY=oc_key_fixture\nONECLI_VAULT_ID=vault-1\n',
    );
    const env = onecliEnv(root, {
      PATH: '/usr/bin',
      HOME: '/home/fixture',
      ONECLI_AUTH_KEY: 'oc_auth_fixture',
      ONECLI_AGENT_TOKEN: 'oc_agent_fixture',
      ONECLI_UPDATE: 'on',
    });
    expect(env).toMatchObject({
      HOME: '/home/fixture',
      ONECLI_API_HOST: 'http://127.0.0.1:10256',
      ONECLI_API_KEY: 'oc_key_fixture',
      ONECLI_VAULT: 'vault-1',
      CI: '1',
      ONECLI_UPDATE: 'off',
    });
    expect(env).not.toHaveProperty('ONECLI_AUTH_KEY');
    expect(env).not.toHaveProperty('ONECLI_AGENT_TOKEN');
    expect(env.PATH).toBe(`${path.join(os.homedir(), '.local', 'bin')}${path.delimiter}/usr/bin`);
  });

  it('refuses an install with no OneCLI settings', () => {
    expect(() => onecliEnv(root, {})).toThrow(/run \/add-onecli first/);
  });
});

describe('withInstallVault', () => {
  it.each([
    [['vaults', 'services', 'list']],
    [['vaults', 'services', 'add', '--name', 'Tavily']],
    [['sessions', 'list']],
    [['sessions', 'create', '--name', 'x']],
  ])('adds the install’s vault to %j', (args) => {
    expect(withInstallVault(args, 'vault-1')).toEqual([...args, '--vault', 'vault-1']);
  });

  it.each([
    [['vaults', 'list']],
    [['vaults', 'services', 'remove', 'svc-1']],
    [['sessions', 'end', 'sess-1']],
    [['version']],
    [['vaults', 'services', 'remove', 'svc-1', '--reason', 'sessions list']],
  ])('leaves %j alone', (args) => {
    expect(withInstallVault(args, 'vault-1')).toEqual(args);
  });

  it('keeps a vault the caller named', () => {
    for (const args of [
      ['vaults', 'services', 'list', '--vault', 'vault-9'],
      ['sessions', 'list', '--vault=vault-9'],
    ]) {
      expect(withInstallVault(args, 'vault-1')).toEqual(args);
    }
  });
});
