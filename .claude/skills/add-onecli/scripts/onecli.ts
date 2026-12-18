/**
 * `onecli` for this install: runs the onecli CLI against the install's API,
 * key and vault from `.env`, for this one command. The user's own `onecli
 * login` and config are neither read nor changed, and the key never appears
 * in an argument (the CLI takes it out of its environment as it starts).
 *
 *   pnpm exec tsx .claude/skills/add-onecli/scripts/onecli.ts vaults services list
 *   pnpm exec tsx .claude/skills/add-onecli/scripts/onecli.ts vaults services add \
 *     --name Tavily --host api.tavily.com --header X-Api-Key < tavily.key
 *
 * Commands that take a vault use the install's (`ONECLI_VAULT`) unless one
 * is named. Output is JSON.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { onecliSettings } from './onecli-api.js';

export function onecliEnv(root = process.cwd(), base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { url, apiKey, vaultId } = onecliSettings(root);
  if (!url || !apiKey || !vaultId) {
    throw new Error('OneCLI is not set up for this install: run /add-onecli first.');
  }
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const env: NodeJS.ProcessEnv = {
    ...base,
    PATH: `${localBin}${path.delimiter}${base.PATH ?? ''}`,
    ONECLI_API_HOST: url,
    ONECLI_API_KEY: apiKey,
    ONECLI_VAULT: vaultId,
    // Never ask, never update on its own, never borrow the user's sign-in.
    CI: '1',
    ONECLI_UPDATE: 'off',
  };
  delete env.ONECLI_AUTH_KEY;
  delete env.ONECLI_AGENT_TOKEN;
  return env;
}

/** Commands whose `--vault` names the install's vault unless the caller named one. */
const VAULT_COMMANDS = ['vaults services add', 'vaults services list', 'sessions list', 'sessions create'];

export function withInstallVault(args: string[], vaultId: string): string[] {
  const takesVault = VAULT_COMMANDS.some((command) => args.slice(0, command.split(' ').length).join(' ') === command);
  return takesVault && !args.some((arg) => arg === '--vault' || arg.startsWith('--vault='))
    ? [...args, '--vault', vaultId]
    : args;
}

export function runOnecli(args: string[], root = process.cwd()): number {
  const env = onecliEnv(root);
  const full = withInstallVault(args, env.ONECLI_VAULT!);
  const result = spawnSync('onecli', [...full, ...(full.includes('--json') ? [] : ['--json'])], {
    env,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error('onecli is not installed: run /add-onecli setup again.');
    return 127;
  }
  return result.status ?? 1;
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
) {
  try {
    process.exitCode = runOnecli(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
