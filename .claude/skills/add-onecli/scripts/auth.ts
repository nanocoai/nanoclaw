import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';

import * as p from '@clack/prompts';

import {
  hasProviderCredential,
  recordProviderCredentials,
} from '../payload/src/gateway-providers/onecli-provider-credentials.js';
import {
  anthropicCredentialError,
  anthropicCredentialPrompt,
  pastedCredential,
} from '../../../../setup/lib/anthropic-credential.js';
import { apiError, onecliConnection, serviceRows, type ServiceRow } from './onecli-api.js';

type Method = 'subscription' | 'oauth' | 'api' | 'skip';

function childEnv(): NodeJS.ProcessEnv {
  const localBin = path.join(os.homedir(), '.local', 'bin');
  return {
    ...process.env,
    PATH: `${localBin}${path.delimiter}${process.env.PATH ?? ''}`,
  };
}

function listSecrets(): Promise<ServiceRow[]> {
  return serviceRows(onecliConnection());
}

const dataDir = () => path.join(process.cwd(), 'data');

// Connected means Claude groups will be granted a recorded credential.
async function hasAnthropicSecret(): Promise<boolean> {
  let secrets: ServiceRow[];
  try {
    secrets = await listSecrets();
  } catch {
    return false;
  }
  return hasProviderCredential(dataDir(), 'claude', secrets);
}

// New groups get only the recorded model credential, so record what was saved.
// A name another key already holds is left to OneCLI to pick.
async function saveSecret(value: string, baseUrl?: string): Promise<void> {
  const { client, vaultId } = onecliConnection();
  const create = (name?: string) =>
    baseUrl
      ? client.services.create(vaultId, {
          kind: 'api_key',
          name: name ?? `Anthropic (${new URL(baseUrl).hostname})`,
          hostPattern: new URL(baseUrl).hostname,
          injectionConfig: { headerName: 'Authorization', valueFormat: 'Bearer {value}' },
          value,
        })
      : client.services.create(vaultId, { kind: 'llm_key', provider: 'anthropic', ...(name ? { name } : {}), value });
  let id: string;
  try {
    id = (await create('Anthropic').catch((err) => (apiError(err)?.status === 409 ? create() : Promise.reject(err))))
      .id;
  } catch (err) {
    // The API's answer may repeat the value: never pass it on.
    throw new Error(
      apiError(err)?.status === 422
        ? 'Anthropic refused this key. Check it and try again.'
        : 'Could not save the Claude credential in OneCLI. Check that OneCLI is running, then retry.',
    );
  }
  await recordProviderCredentials(dataDir(), 'claude', [id]);
}

// The script only captures the token, into a private file: saving it here
// keeps a failed save as redacted as a pasted token's.
function capturedSubscriptionToken(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-claude-token-'));
  const output = path.join(dir, 'token');
  try {
    const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'register-claude-token.sh');
    const result = spawnSync('bash', [script, output], { env: childEnv(), stdio: 'inherit' });
    const token = result.status === 0 && fs.existsSync(output) ? fs.readFileSync(output, 'utf8').trim() : '';
    if (!token) throw new Error('Claude subscription sign-in failed');
    return token;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function saveEnv(key: string, value: string): void {
  const file = path.join(process.cwd(), '.env');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  fs.writeFileSync(
    file,
    pattern.test(current)
      ? current.replace(pattern, line)
      : `${current}${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`,
    { mode: 0o600 },
  );
}

async function migrateLegacyEnvSecret(): Promise<boolean> {
  const file = path.join(process.cwd(), '.env');
  if (!fs.existsSync(file)) return false;
  const current = fs.readFileSync(file, 'utf8');
  const keys = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'];
  const found = keys.flatMap((key) => {
    const value = current.match(new RegExp(`^${key}=(.+)$`, 'm'))?.[1]?.trim();
    return value ? [{ key, value }] : [];
  });
  if (found.length === 0) return false;
  if (found.length > 1) {
    throw new Error(
      `Multiple Anthropic credentials exist in .env (${found.map(({ key }) => key).join(', ')}); keep one and retry`,
    );
  }
  await saveSecret(found[0].value);
  const next = current
    .split('\n')
    .filter((line) => !line.startsWith(`${found[0].key}=`))
    .join('\n');
  fs.writeFileSync(file, next, { mode: 0o600 });
  p.log.success('Migrated the Anthropic credential from .env into OneCLI.');
  return true;
}

function answer<T>(value: T | symbol): T {
  if (p.isCancel(value)) throw new Error('Authentication cancelled');
  return value as T;
}

export async function run(): Promise<void> {
  const provider = process.argv[2] || 'claude';
  if (provider !== 'claude') {
    await import('../../../../setup/providers/index.js');
    const { getSetupProvider } = await import('../../../../setup/providers/registry.js');
    const entry = getSetupProvider(provider);
    if (!entry?.runAuth) throw new Error(`No authentication flow installed for ${provider}`);
    await entry.runAuth();
    return;
  }
  const customUrl = process.env.NANOCLAW_ANTHROPIC_BASE_URL?.trim();
  const customToken = process.env.NANOCLAW_ANTHROPIC_AUTH_TOKEN?.trim();
  if (customUrl && customToken) {
    await saveSecret(customToken, customUrl);
    saveEnv('ANTHROPIC_BASE_URL', customUrl);
    p.log.success('Claude endpoint connected.');
    return;
  }

  if (await migrateLegacyEnvSecret()) return;

  if (await hasAnthropicSecret()) {
    p.log.success('Claude account is already connected.');
    return;
  }

  const method = answer<Method>(
    await p.select({
      message: 'How would you like to connect to Claude?',
      options: [
        {
          value: 'subscription',
          label: 'Claude subscription',
          hint: 'recommended for Pro or Max',
        },
        { value: 'oauth', label: 'Paste an OAuth token' },
        { value: 'api', label: 'Paste an Anthropic API key' },
        { value: 'skip', label: 'Skip for now' },
      ],
    }),
  );

  if (method === 'skip') {
    p.log.warn('Claude is not connected. Run setup again before starting an agent.');
    return;
  }
  if (method === 'subscription') {
    await saveSecret(capturedSubscriptionToken());
    p.log.success('Claude account connected.');
    return;
  }

  const token = pastedCredential(
    answer<string>(
      await p.password({
        message: anthropicCredentialPrompt(method),
        clearOnError: true,
        validate: (raw) => anthropicCredentialError(method, raw),
      }),
    ),
  );
  await saveSecret(token);
  p.log.success('Claude account connected.');
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
) {
  void run().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
