/**
 * Step: onecli — Install + configure the OneCLI gateway and CLI.
 *
 * Three modes:
 *   (default) run the OneCLI installer at the pin when no OneCLI runs here.
 *   reuse     a OneCLI already running on the host is reused: never
 *             reinstalled or rebound, since other apps may use it. One older
 *             than 3.0 stops the step: docs/onecli-upgrades.md moves it.
 *   remote    NANOCLAW_ONECLI_API_HOST (or --remote-url) names the API, and
 *             NANOCLAW_ONECLI_API_TOKEN its key.
 *
 * Then the install gets its own managing key (manage + approve) and vault,
 * written to .env with ONECLI_URL. On a OneCLI with nobody in it, setup makes
 * the dashboard's owner account and keeps its sign-in in
 * data/onecli/console-login.json (0600).
 */
import { execFileSync, execSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import type { OneCLI } from '@onecli-sh/sdk';

import { log } from '../../../../src/log.js';
import { readEnvFile } from '../../../../src/env.js';
import { emitStatus } from '../../../../setup/status.js';
import {
  readProviderCredentials,
  savedProviderCredentials,
} from '../payload/src/gateway-providers/onecli-provider-credentials.js';
import {
  groupEntry,
  readSessionRecord,
  updateSessionRecord,
} from '../payload/src/gateway-providers/onecli-sessions.js';
import { agentGroups, apiError, sdk, type AgentGroupRow } from './onecli-api.js';
import { readLegacyGrants, snapshotLegacyGrants } from './legacy-grants.js';

const LOCAL_BIN = path.join(os.homedir(), '.local', 'bin');
const ONECLI_HOME = path.join(os.homedir(), '.onecli');
export const VAULT_NAME = 'NanoClaw';

function childEnv(): NodeJS.ProcessEnv {
  const parts = [LOCAL_BIN];
  if (process.env.PATH) parts.push(process.env.PATH);
  // The CLI stays at its pin: it never updates itself during setup.
  return { ...process.env, PATH: parts.join(path.delimiter), ONECLI_UPDATE: 'off' };
}

export function majorOf(version: string | undefined | null): number | null {
  const major = /^v?(\d+)\./.exec(version?.trim() ?? '')?.[1];
  return major === undefined ? null : Number(major);
}

function onecliVersion(): string | null {
  try {
    const out = execFileSync('onecli', ['version'], {
      encoding: 'utf-8',
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    try {
      const parsed = JSON.parse(out) as { version?: unknown };
      if (typeof parsed.version === 'string') return parsed.version;
    } catch {
      // not JSON
    }
    return /\d+\.\d+\.\d+/.exec(out)?.[0] ?? null;
  } catch {
    return null;
  }
}

function ensureShellProfilePath(): void {
  const home = os.homedir();
  const line = 'export PATH="$HOME/.local/bin:$PATH"';
  for (const profile of [path.join(home, '.bashrc'), path.join(home, '.zshrc')]) {
    try {
      const content = fs.existsSync(profile) ? fs.readFileSync(profile, 'utf-8') : '';
      if (!content.includes('.local/bin')) {
        fs.appendFileSync(profile, `\n${line}\n`);
        log.info('Added ~/.local/bin to PATH in shell profile', { profile });
      }
    } catch (err) {
      log.warn('Could not update shell profile', { profile, err });
    }
  }
}

export function withEnvVar(content: string, name: string, value: string): string {
  const re = new RegExp(`^${name}=.*$`, 'm');
  if (re.test(content)) {
    return content.replace(re, `${name}=${value}`);
  }
  return content.trimEnd() + (content ? '\n' : '') + `${name}=${value}\n`;
}

// .env now holds a managing key, so it is written owner-only.
function writeEnvVar(name: string, value: string, envFile = path.join(process.cwd(), '.env')): void {
  const content = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf-8') : '';
  fs.writeFileSync(envFile, withEnvVar(content, name, value), { mode: 0o600 });
  fs.chmodSync(envFile, 0o600);
}

/**
 * True for hosts reachable without an outbound proxy: loopback, docker bridge
 * and RFC 1918 ranges, link-local, CGNAT (tailnets), single-label names and
 * .local names. IP ranges only match IPv4 literals, not hostnames.
 */
export function isLocalHost(host: string): boolean {
  if (net.isIPv4(host)) {
    return /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
      host,
    );
  }
  return (
    host === 'localhost' ||
    host === 'host.docker.internal' ||
    host === '::1' ||
    host.endsWith('.local') ||
    (!host.includes('.') && !host.includes(':'))
  );
}

/**
 * Adds the gateway host to NO_PROXY in .env content when it is local or
 * private, so a host behind an outbound proxy still reaches a gateway bound
 * to the docker bridge. A remote gateway keeps going through the proxy.
 */
export function withGatewayNoProxy(content: string, gatewayUrl: string): string {
  let host: string;
  try {
    host = new URL(gatewayUrl).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return content;
  }
  if (!host || !isLocalHost(host)) return content;
  const rawCurrent = content.match(/^NO_PROXY=(.*)$/m)?.[1]?.trim() ?? '';
  const current = /^(['"])(.*)\1$/.exec(rawCurrent)?.[2] ?? rawCurrent;
  const entries = current
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.includes(host)) return content;
  return withEnvVar(content, 'NO_PROXY', [...entries, host].join(','));
}

function writeEnvOnecliUrl(url: string): void {
  writeEnvVar('ONECLI_URL', url);
  const envFile = path.join(process.cwd(), '.env');
  const content = fs.readFileSync(envFile, 'utf-8');
  const next = withGatewayNoProxy(content, url);
  if (next !== content) fs.writeFileSync(envFile, next);
}

// The SANCTIONED gateway version: fresh installs pin to it. Upgrading an
// existing gateway is NOT done here — the gateway is a separate out-of-band
// component, and the migrator is the user's coding agent following
// docs/onecli-upgrades.md during /update-nanoclaw. The pin lives in
// versions.json ("onecli-gateway") so that flow can diff it across updates and
// route the agent to the doc; bump it there deliberately on a new release.
const pins = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'versions.json'), 'utf8'),
) as Record<string, string>;
const ONECLI_GATEWAY_VERSION = pins['onecli-gateway'];
// The CLI binary follows the same convention: installed at its pin
// ("onecli-cli" in versions.json), never at whatever "latest" means today.
const ONECLI_CLI_VERSION = pins['onecli-cli'];
const ONECLI_SDK_VERSION = pins['onecli-sdk'];
const ONECLI_CLI_REPO = 'onecli/onecli-cli';

/** `Dashboard:` and `API:` from the installer's success block. */
export function installerUrls(output: string): { dashboard?: string; api?: string } {
  const line = (label: string) => new RegExp(`^\\s*${label}:\\s*(https?://\\S+)\\s*$`, 'm').exec(output)?.[1];
  return { dashboard: line('Dashboard'), api: line('API') };
}

function installOnecli(): { stdout: string; ok: boolean } {
  // Gateway install (docker-compose based, no rate-limit concerns).
  // Pipe into the system shell by absolute path. `sh` resolved through PATH can
  // be a foreign shell (exe.dev images ship /exe.dev/bin/sh first on PATH; its
  // builtin lsof always exits 0, so the installer's port probe reports every
  // port as busy and the install fails with "Port 5432 is already in use").
  // The script runs in a shell, so fetch it over HTTPS only: a scheme-less URL
  // makes curl use plain HTTP, and --proto-redir blocks a redirect downgrade.
  const gw = runInstall(
    `export ONECLI_VERSION=${ONECLI_GATEWAY_VERSION} && curl --proto '=https' --proto-redir '=https' -fsSL https://onecli.sh/install | /bin/sh`,
  );
  if (!gw.ok) {
    log.error('OneCLI gateway install failed', { stderr: gw.stderr });
    return { stdout: gw.stdout + (gw.stderr ?? ''), ok: false };
  }
  // The installer does not save its version: without it a later bare
  // `docker compose up` in ~/.onecli pulls `latest`.
  try {
    writeEnvVar('ONECLI_VERSION', ONECLI_GATEWAY_VERSION, path.join(ONECLI_HOME, '.env'));
  } catch (err) {
    log.warn(`Could not save ONECLI_VERSION=${ONECLI_GATEWAY_VERSION} in ~/.onecli/.env; set it by hand`, { err });
  }
  return { stdout: gw.stdout, ok: true };
}

function runInstall(cmd: string): {
  stdout: string;
  stderr?: string;
  ok: boolean;
} {
  try {
    const stdout = execSync(cmd, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout, ok: true };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { stdout: e.stdout ?? '', stderr: e.stderr, ok: false };
  }
}

/**
 * Install the OneCLI CLI at the sanctioned pin by downloading the release
 * archive straight from GitHub. Deliberately no "latest" resolution — the
 * upstream installer script always chases the newest release, which would
 * drift from the pin. PATH setup is not lost by skipping it:
 * ensureShellProfilePath() in run() covers it.
 */
function installOnecliCliDirect(): { stdout: string; ok: boolean } {
  const lines: string[] = [];
  const append = (s: string): void => {
    lines.push(s);
  };

  const osName = process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : null;
  if (!osName) {
    append(`Unsupported platform: ${process.platform}`);
    return { stdout: lines.join('\n'), ok: false };
  }
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null;
  if (!arch) {
    append(`Unsupported arch: ${process.arch}`);
    return { stdout: lines.join('\n'), ok: false };
  }

  const version = ONECLI_CLI_VERSION;
  const archive = `onecli_${version}_${osName}_${arch}.tar.gz`;
  const url = `https://github.com/${ONECLI_CLI_REPO}/releases/download/v${version}/${archive}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-'));
  const archivePath = path.join(tmpDir, archive);

  try {
    append(`Downloading ${url}`);
    execSync(`curl -fsSL -o ${JSON.stringify(archivePath)} ${JSON.stringify(url)}`, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    execSync(`tar -xzf ${JSON.stringify(archivePath)} -C ${JSON.stringify(tmpDir)}`, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let installDir = '/usr/local/bin';
    try {
      fs.accessSync(installDir, fs.constants.W_OK);
    } catch {
      installDir = LOCAL_BIN;
      fs.mkdirSync(installDir, { recursive: true });
    }
    const binSrc = path.join(tmpDir, 'onecli');
    const binDest = path.join(installDir, 'onecli');
    fs.copyFileSync(binSrc, binDest);
    fs.chmodSync(binDest, 0o755);
    append(`onecli ${version} installed to ${binDest}.`);
    return { stdout: lines.join('\n'), ok: true };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    append(`Direct install failed: ${e.stderr ?? e.message ?? String(err)}`);
    return { stdout: lines.join('\n'), ok: false };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export type ApiHealth =
  { status: 'ok'; version: string } | { status: 'legacy'; version?: string } | { status: 'unreachable' };

/**
 * Poll `/v1/health` until the deadline. The API answers its version there; a
 * gateway that answers without one, or with a major below 3, is 1.x or 2.x.
 */
export async function pollApiHealth(
  url: string,
  deadline: number,
  fetchImpl: typeof fetch = fetch,
): Promise<ApiHealth> {
  let last: ApiHealth = { status: 'unreachable' };
  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return last;
    try {
      const res = await fetchImpl(`${url}/v1/health`, { signal: AbortSignal.timeout(Math.min(5000, remainingMs)) });
      const body = (await res.json().catch(() => null)) as { version?: unknown } | null;
      const version = typeof body?.version === 'string' ? body.version : undefined;
      const major = majorOf(version);
      if (res.ok && (major ?? 0) >= 3) return { status: 'ok', version: version! };
      // An older major answers, or has no such route. An API still starting
      // answers 5xx: keep waiting for it.
      const older = major !== null ? major < 3 : res.ok || res.status === 404;
      if (older && res.ok) return { status: 'legacy', version };
      last = older ? { status: 'legacy', version } : { status: 'unreachable' };
    } catch {
      // A failed retry must not discard an earlier HTTP response.
    }
    const delayMs = Math.min(1000, deadline - Date.now());
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

/** Where a local install publishes its API, from the installer's record in ~/.onecli/.env. */
export function localApiUrl(home = ONECLI_HOME): string {
  const saved = readEnvFile(['ONECLI_BIND_HOST', 'ONECLI_API_PORT'], home);
  const host = saved.ONECLI_BIND_HOST || '127.0.0.1';
  return `http://${host.includes(':') ? `[${host}]` : host}:${saved.ONECLI_API_PORT || '10256'}`;
}

/** A 1.x install publishes one all-in-one `onecli` container; later ones split it into api, web and gateway. */
export function legacyComposeInstalled(home = ONECLI_HOME): boolean {
  try {
    const compose = fs.readFileSync(path.join(home, 'docker-compose.yml'), 'utf8');
    return /^\s*container_name:\s*onecli\s*$/m.test(compose) || /ghcr\.io\/onecli\/onecli:/.test(compose);
  } catch {
    return false;
  }
}

interface Instance {
  version?: string;
  origins?: { external?: string; api?: string; gateway?: string };
}

async function instance(apiUrl: string, fetchImpl: typeof fetch = fetch): Promise<Instance> {
  try {
    const res = await fetchImpl(`${apiUrl}/v1/instance`, { signal: AbortSignal.timeout(5000) });
    return res.ok ? ((await res.json()) as Instance) : {};
  } catch {
    return {};
  }
}

/** Thrown with a status code and a hint the setup flow shows the user. */
export class SetupStop extends Error {
  constructor(
    readonly code: string,
    readonly hint: string,
  ) {
    super(hint);
  }
}

async function readError(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const body = JSON.parse(text) as { error?: { code?: string; message?: string }; code?: string; message?: string };
    return body.error?.code ?? body.code ?? body.error?.message ?? body.message ?? `status ${res.status}`;
  } catch {
    return `status ${res.status}`;
  }
}

/**
 * Make a managing key as the install's owner: sign in with the saved login
 * (or sign up when nobody owns the install yet), confirm the password (a key
 * needs a sign-in confirmed in the last ten minutes), make the key, sign out.
 * Only an install with nobody in it lets anyone sign up; any other answers
 * SIGNUP_ONE_PERSON. A saved login that no longer signs in is tried as a
 * sign-up, for a run that saved it but never reached OneCLI.
 */
export async function createOwnerKey(
  apiUrl: string,
  dashboardUrl: string,
  login: { email: string; password: string; name: string },
  keyName: string,
  fetchImpl: typeof fetch = fetch,
  saved = false,
): Promise<string> {
  const origin = new URL(dashboardUrl).origin;
  const call = async (pathname: string, body: unknown, cookie?: string) =>
    fetchImpl(`${apiUrl}${pathname}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  const ownerExists = new SetupStop(
    'onecli_owner_exists',
    `This OneCLI already has an owner. Sign in at ${dashboardUrl}, open Settings > API keys, make a key with Manage and Approve and no expiry, then run setup again with NANOCLAW_ONECLI_API_TOKEN=<that key> in the environment.`,
  );
  let entered: Response | undefined;
  if (saved) {
    const signIn = await call('/auth/sign-in/email', { email: login.email, password: login.password });
    if (signIn.ok) entered = signIn;
  }
  if (!entered) {
    const signUp = await call('/auth/sign-up/email', login);
    if (!signUp.ok) {
      const reason = await readError(signUp);
      if (/SIGNUP_ONE_PERSON|USER_ALREADY_EXISTS/.test(reason) || signUp.status === 403) throw ownerExists;
      throw new Error(`OneCLI sign-up failed: ${reason}`);
    }
    entered = signUp;
  }
  const cookieOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((header) => header.split(';', 1)[0])
      .join('; ');
  let cookie = cookieOf(entered);
  if (!cookie) throw new Error('OneCLI sign-in set no session cookie');
  try {
    let confirmed = await call('/v2/session/confirmation', { password: login.password }, cookie);
    if (confirmed.status === 401) {
      // On an install upgraded from OneCLI 1.x, the first signed-in request
      // hands the 1.x data to this person, and that request itself answers
      // `unauthenticated`. A new sign-in is the adopted person's.
      await call('/auth/sign-out', {}, cookie).catch(() => undefined);
      const again = await call('/auth/sign-in/email', { email: login.email, password: login.password });
      if (!again.ok) throw new Error(`OneCLI sign-in failed: ${await readError(again)}`);
      cookie = cookieOf(again);
      if (!cookie) throw new Error('OneCLI sign-in set no session cookie');
      confirmed = await call('/v2/session/confirmation', { password: login.password }, cookie);
    }
    if (confirmed.status !== 204) throw new Error(`OneCLI password confirmation failed: ${await readError(confirmed)}`);
    const create = () =>
      call('/v2/keys', { name: keyName, permissions: ['manage', 'approve'], expiresInDays: null }, cookie);
    let created = await create();
    if (created.status === 409) {
      // This install's key from a run that stopped before saving it: nobody
      // holds it. Revoke it and make the one this run keeps.
      const lost = await findKeyByName(apiUrl, origin, cookie, keyName, fetchImpl);
      if (lost) {
        const revoked = await fetchImpl(`${apiUrl}/v2/keys/${encodeURIComponent(lost)}`, {
          method: 'DELETE',
          headers: { Origin: origin, Cookie: cookie },
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
        });
        if (revoked.status !== 204)
          throw new Error(`OneCLI could not revoke the unsaved key: ${await readError(revoked)}`);
        created = await create();
      }
    }
    if (created.status !== 201) throw new Error(`OneCLI key creation failed: ${await readError(created)}`);
    const { key } = (await created.json()) as { key?: unknown };
    if (typeof key !== 'string' || !key.startsWith('oc_key_')) throw new Error('OneCLI answered no key');
    return key;
  } finally {
    await call('/auth/sign-out', {}, cookie).catch(() => undefined);
  }
}

/** The id of the signed-in person's key named `name`, if any. Never the key itself. */
async function findKeyByName(
  apiUrl: string,
  origin: string,
  cookie: string,
  name: string,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  let cursor: string | undefined;
  do {
    const res = await fetchImpl(`${apiUrl}/v2/keys?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, {
      headers: { Origin: origin, Cookie: cookie },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`OneCLI could not list keys: ${await readError(res)}`);
    const page = (await res.json()) as { data?: Array<{ id: string; name: string }>; nextCursor?: string | null };
    const found = page.data?.find((key) => key.name === name);
    if (found) return found.id;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return undefined;
}

/** Whether `key` manages this API and answers held calls. A refusal says which is missing. */
export async function checkKey(client: OneCLI): Promise<'ok' | 'unauthenticated' | 'no_manage' | 'no_approve'> {
  try {
    await client.vaults.list({ limit: 1 });
  } catch (err) {
    if (apiError(err)?.status === 401) return 'unauthenticated';
    if (apiError(err)?.status === 403) return 'no_manage';
    throw err;
  }
  try {
    await client.approvals.list();
  } catch (err) {
    if (apiError(err)?.status === 403) return 'no_approve';
    throw err;
  }
  return 'ok';
}

const dataDir = () => path.join(process.cwd(), 'data');
const consoleLoginFile = () => path.join(dataDir(), 'onecli', 'console-login.json');

/** One name per install: this host and this checkout, so a rerun finds its own key and never another install's. */
export function installKeyName(host = os.hostname(), root = process.cwd()): string {
  const tag = crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 6);
  return `NanoClaw (${host.slice(0, 40)} ${tag})`;
}

function saveConsoleLogin(login: { dashboard: string; email: string; password: string }): string {
  const file = consoleLoginFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(login, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** The owner login an earlier run saved, when it is whole. */
export function readConsoleLogin(file = consoleLoginFile()): { email: string; password: string } | undefined {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { email?: unknown; password?: unknown };
    return typeof saved.email === 'string' && typeof saved.password === 'string' && saved.password
      ? { email: saved.email, password: saved.password }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The install's vault: the one `.env` names, else the one named NanoClaw.
 * After an upgrade from 1.x, the vault OneCLI moved this install's model
 * credentials into (it keeps their ids). Else a new NanoClaw vault.
 */
export async function resolveVault(
  client: OneCLI,
  opts: { configured?: string; legacyInstall: boolean; dataDir: string },
): Promise<{ id: string; name: string; how: 'configured' | 'named' | 'upgraded' | 'created' }> {
  if (opts.configured) {
    try {
      const vault = await client.vaults.get(opts.configured);
      return { id: vault.id, name: vault.name, how: 'configured' };
    } catch (err) {
      if (apiError(err)?.status !== 404) throw err;
      log.warn('The OneCLI vault in .env no longer exists; choosing another', { vault: opts.configured });
    }
  }
  const vaults = [];
  for await (const vault of client.vaults.iterate()) vaults.push(vault);
  const named = vaults.filter((vault) => vault.name === VAULT_NAME);
  if (named.length === 1) return { id: named[0].id, name: named[0].name, how: 'named' };
  if (named.length > 1) {
    throw new SetupStop(
      'onecli_vault_ambiguous',
      `More than one OneCLI vault is named ${VAULT_NAME}. Rename the ones this install does not use, or set ONECLI_VAULT_ID in .env, and run setup again.`,
    );
  }
  if (opts.legacyInstall) {
    const recorded = new Set(Object.values(readProviderCredentials(opts.dataDir).providers).flat());
    const holders: Array<{ id: string; name: string; count: number }> = [];
    for (const vault of vaults) {
      const services: Array<{ id: string; name: string }> = [];
      for await (const service of client.services.iterate(vault.id)) services.push(service);
      const count = recorded.size
        ? services.filter((service) => recorded.has(service.id)).length
        : ['claude', 'codex', 'opencode', 'cursor'].reduce(
            (sum, provider) => sum + savedProviderCredentials(provider, services).ids.length,
            0,
          );
      if (count) holders.push({ id: vault.id, name: vault.name, count });
    }
    holders.sort((a, b) => b.count - a.count);
    if (holders.length > 1) {
      log.warn('This install’s model credentials are in more than one OneCLI vault; using the one with the most', {
        vaults: holders.map((holder) => holder.name),
      });
    }
    if (holders.length) return { id: holders[0].id, name: holders[0].name, how: 'upgraded' };
  }
  const created = await client.vaults.create({ name: VAULT_NAME });
  return { id: created.id, name: created.name, how: 'created' };
}

/**
 * After an upgrade from 1.x: give each agent group what its 1.x agent could
 * use. The copy setup saved while 1.x ran (`legacy-grants.json`) says
 * exactly; OneCLI keeps a secret's id as its service's id. Without it, a
 * vault the move made for one agent alone holds what that agent had; a vault
 * several old agents share kept no trace of who held what, so those groups
 * get nothing beyond their model key: guessing would hand a key to a group
 * that never had it. A group whose old agent sits in another vault keeps that
 * vault. Returns the groups adopted and the services no group was given.
 */
export async function adoptUpgradedGroups(
  client: OneCLI,
  groups: Array<Pick<AgentGroupRow, 'id' | 'name'>>,
  installVault: string,
  dir: string,
): Promise<{ adopted: number; ungranted: string[]; snapshot: boolean }> {
  const record = readSessionRecord(dir);
  const pending = groups.filter((group) => !record.groups[group.id]);
  const snapshot = readLegacyGrants(dir);
  const legacy = new Map<string, string>();
  const perVault = new Map<string, number>();
  const sessions = pending.length ? client.agentSessions.iterate({ status: 'ended' }) : [];
  for await (const session of sessions) {
    // The upgrade's sessions: started by no person or key, with no labels.
    if (session.kind || session.runtime || session.startedBy.person || session.startedBy.keyName) continue;
    if (!legacy.has(session.name)) legacy.set(session.name, session.vault.id);
    perVault.set(session.vault.id, (perVault.get(session.vault.id) ?? 0) + 1);
  }
  const models = new Set(Object.values(readProviderCredentials(dir).providers).flat());
  const servicesOf = new Map<string, Array<{ id: string; name: string; set: boolean }>>();
  const services = async (vault: string) => {
    if (!servicesOf.has(vault)) {
      const rows: Array<{ id: string; name: string; set: boolean }> = [];
      for await (const service of client.services.iterate(vault)) {
        rows.push({ id: service.id, name: service.name, set: !!service.permissionSummary.service });
      }
      servicesOf.set(vault, rows);
    }
    return servicesOf.get(vault)!;
  };
  const plan: Array<{ id: string; vaultId: string; grants: string[] }> = [];
  for (const group of pending) {
    const vaultId = legacy.get(group.name) ?? installVault;
    let grants: string[];
    if (snapshot) {
      const held = new Set(snapshot.groups[group.id]?.serviceIds ?? []);
      grants = (await services(vaultId)).filter((s) => held.has(s.id) && !models.has(s.id)).map((s) => s.id);
    } else if (legacy.has(group.name) && perVault.get(vaultId) === 1) {
      // A vault the move made for this agent alone: what it gives is what the agent had.
      grants = (await services(vaultId)).filter((s) => s.set && !models.has(s.id)).map((s) => s.id);
    } else {
      // A vault several old agents share: the move kept no trace of who held what.
      if (vaultId === installVault) continue;
      grants = [];
    }
    plan.push({ id: group.id, vaultId, grants });
  }
  await updateSessionRecord(dir, (current) => {
    for (const { id, vaultId, grants } of plan) {
      if (current.groups[id]) continue;
      const entry = groupEntry(current, id);
      if (vaultId !== installVault) entry.vaultId = vaultId;
      entry.grants = grants;
    }
  });
  // What the install's vault holds that no group (and no model) uses now.
  const given = new Set(Object.values(readSessionRecord(dir).groups).flatMap((entry) => entry.grants));
  const ungranted = (await services(installVault))
    .filter((s) => !models.has(s.id) && !given.has(s.id))
    .map((s) => s.name);
  return { adopted: plan.length, ungranted, snapshot: !!snapshot };
}

/**
 * After an upgrade: keys must reach agents with no approval on every call, as
 * on 1.x, where a key could not ask. The move sets a key several old agents
 * did not share to ask, and leaves one no agent held unset. At ask or unset,
 * the model keys NanoClaw recorded change, and so do the keys (not apps) that
 * `legacy-grants.json` shows a group held: each group got back only what it
 * held, so no group gains access. App tools could ask on 1.x, so apps stay as
 * the move left them. Tool levels are kept.
 */
export async function allowModelKeys(client: OneCLI, vaultId: string, dir: string): Promise<string[]> {
  const models = new Set(Object.values(readProviderCredentials(dir).providers).flat());
  const held = new Set(Object.values(readLegacyGrants(dir)?.groups ?? {}).flatMap((group) => group.serviceIds));
  const changed: string[] = [];
  for await (const service of client.services.iterate(vaultId)) {
    const key = models.has(service.id) || (service.kind !== 'app' && held.has(service.id));
    // A key a person set to never stays never.
    if (!key || service.permissionSummary.service === 'allow') continue;
    if (service.permissionSummary.service === 'never') continue;
    const current = await client.services.getPermissions(service.id);
    await client.services.setPermissions(service.id, {
      service: 'allow',
      tools: current.tools.filter((t) => t.level).map(({ tool, level }) => ({ tool, level: level! })),
    });
    changed.push(service.name);
  }
  return changed;
}

/** The services of the vault whose every call waits for a person. */
async function askingServices(client: OneCLI, vaultId: string): Promise<string[]> {
  const names: string[] = [];
  for await (const service of client.services.iterate(vaultId)) {
    if (service.permissionSummary.service === 'ask') names.push(service.name);
  }
  return names;
}

/**
 * OneCLI's upgrade from 1.x drops which agent held which key: keep NanoClaw's
 * own copy while 1.x still answers. Says where it is, or that none could be read.
 */
async function legacySnapshot(): Promise<string> {
  try {
    return path.relative(process.cwd(), await snapshotLegacyGrants());
  } catch (err) {
    log.warn('Could not read the OneCLI 1.x grants', { err });
    return readLegacyGrants(dataDir()) ? 'kept from an earlier run' : 'none';
  }
}

function failed(fields: Record<string, string | boolean>): never {
  emitStatus('ONECLI', { STATUS: 'failed', LOG: 'logs/setup.log', ...fields });
  process.exit(1);
}

/** Installs the CLI at its pin when the host has none, or one older than 3.0 (it lacks `vaults`). */
function ensureCli(): string | undefined {
  if ((majorOf(onecliVersion()) ?? 0) >= 3) return undefined;
  const res = installOnecliCliDirect();
  if (!res.ok || (majorOf(onecliVersion()) ?? 0) < 3) {
    log.error('OneCLI CLI install failed', { output: res.stdout });
    return 'CLI binary install failed: skills that add keys need it. Make sure curl is installed and ~/.local/bin is writable, then run setup again.';
  }
  return undefined;
}

export async function run(args: string[]): Promise<void> {
  const requestedRemote = process.env.NANOCLAW_ONECLI_API_HOST?.trim();
  if (requestedRemote && !args.includes('--remote-url')) args = [...args, '--remote-url', requestedRemote];
  const remoteUrlIdx = args.indexOf('--remote-url');
  const remoteUrl = remoteUrlIdx !== -1 ? args[remoteUrlIdx + 1]?.replace(/\/+$/, '') : null;
  const previous = readEnvFile(['ONECLI_URL', 'ONECLI_API_KEY', 'ONECLI_VAULT_ID']);
  // A 1.x install's .env names the gateway but no vault.
  const legacyInstall = !!previous.ONECLI_URL && !previous.ONECLI_VAULT_ID;
  ensureShellProfilePath();
  // Every later step needs the SDK: stop before installing or signing up anything.
  try {
    sdk();
  } catch {
    failed({
      INSTALLED: false,
      ERROR: 'sdk_missing',
      HINT: `The OneCLI SDK is not installed. Run \`pnpm add @onecli-sh/sdk@${ONECLI_SDK_VERSION}\` (the skill's dependency step), then run setup again.`,
    });
  }

  let url: string;
  let installed = false;
  let installOutput = '';
  if (remoteUrl) {
    url = remoteUrl;
  } else {
    // Reuse-mode: a OneCLI already answering here is never reinstalled or
    // rebound. One older than 3.0 stops the step; the agent moves it with
    // docs/onecli-upgrades.md.
    url = localApiUrl();
    const found = await pollApiHealth(url, Date.now() + 3000);
    const legacyUrl = previous.ONECLI_URL?.replace(/\/+$/, '');
    const legacy =
      found.status === 'legacy' ||
      legacyComposeInstalled() ||
      (found.status === 'unreachable' &&
        !!legacyUrl &&
        legacyUrl !== url &&
        (await pollApiHealth(legacyUrl, Date.now() + 2000)).status === 'legacy');
    if (found.status !== 'ok' && legacy) {
      failed({
        INSTALLED: true,
        ERROR: 'gateway_upgrade_required',
        LEGACY_GRANTS: await legacySnapshot(),
        HINT: `This host runs OneCLI 1.x or 2.x; NanoClaw needs OneCLI ${ONECLI_GATEWAY_VERSION}. Follow docs/onecli-upgrades.md, section 2 (Upgrading from OneCLI 1.x or 2.x), then run setup again.`,
      });
    }
    if (found.status === 'unreachable' && fs.existsSync(path.join(ONECLI_HOME, 'docker-compose.yml'))) {
      failed({
        INSTALLED: true,
        ERROR: 'gateway_not_running',
        HINT: `OneCLI is installed in ~/.onecli but its API does not answer at ${url}. Start it with \`docker compose -p onecli -f ~/.onecli/docker-compose.yml up -d\` (check that ~/.onecli/.env has ONECLI_VERSION=${ONECLI_GATEWAY_VERSION} first) and run setup again.`,
      });
    }
    if (found.status === 'unreachable') {
      log.info('Installing OneCLI gateway', { version: ONECLI_GATEWAY_VERSION });
      const res = installOnecli();
      installOutput = res.stdout;
      if (!res.ok) failed({ INSTALLED: false, ERROR: 'install_failed' });
      url = installerUrls(res.stdout).api?.replace(/\/+$/, '') ?? localApiUrl();
      installed = true;
    }
  }

  const health = await pollApiHealth(url, Date.now() + (installed ? 60_000 : 5000));
  if (health.status !== 'ok') {
    failed({
      INSTALLED: !remoteUrl,
      ERROR: health.status === 'legacy' ? 'gateway_upgrade_required' : 'gateway_not_ready',
      ...(health.status === 'legacy' ? { LEGACY_GRANTS: await legacySnapshot() } : {}),
      HINT:
        health.status === 'legacy'
          ? `The OneCLI at ${url} is older than 3.0. Follow docs/onecli-upgrades.md, then run setup again.`
          : `The OneCLI API at ${url} does not answer.`,
    });
  }
  // An install moved from 1.x keeps `ONECLI_VERSION=1.x` in ~/.onecli/.env,
  // which its new compose file would pull on the next `docker compose up`.
  if (!remoteUrl && /^\d+\.\d+\.\d+$/.test(health.version)) {
    const onecliEnv = path.join(ONECLI_HOME, '.env');
    const saved = readEnvFile(['ONECLI_VERSION'], ONECLI_HOME).ONECLI_VERSION;
    const major = majorOf(saved);
    if (major !== null && major < 3) {
      try {
        writeEnvVar('ONECLI_VERSION', health.version, onecliEnv);
        log.info('Saved the running OneCLI version in ~/.onecli/.env', { was: saved, now: health.version });
      } catch (err) {
        log.warn(`Could not save ONECLI_VERSION=${health.version} in ~/.onecli/.env; set it by hand`, { err });
      }
    }
  }
  const origins = (await instance(url)).origins ?? {};
  const dashboard = (installerUrls(installOutput).dashboard ?? origins.external ?? url).replace(/\/+$/, '');

  // The managing key: one given, the one setup saved before, or a new owner's.
  const given = process.env.NANOCLAW_ONECLI_API_TOKEN?.trim();
  let apiKey = given || (previous.ONECLI_API_KEY?.startsWith('oc_key_') ? previous.ONECLI_API_KEY : undefined);
  let consoleLogin: string | undefined;
  if (!apiKey) {
    if (remoteUrl) {
      failed({
        INSTALLED: true,
        REMOTE: true,
        ERROR: 'api_key_required',
        HINT: `Make a key with Manage and Approve in the OneCLI dashboard (${dashboard}), then run setup again with NANOCLAW_ONECLI_API_TOKEN=<that key>.`,
      });
    }
    const saved = readConsoleLogin();
    const login = {
      email: saved?.email || process.env.NANOCLAW_ONECLI_OWNER_EMAIL?.trim() || 'admin@nanoclaw.local',
      password: saved?.password || crypto.randomBytes(24).toString('base64url'),
      name: 'NanoClaw admin',
    };
    // Saved before OneCLI hears of it: a run that stops after the sign-up
    // still leaves the owner's way in, and the next run signs in with it.
    consoleLogin = saveConsoleLogin({ dashboard, email: login.email, password: login.password });
    try {
      apiKey = await createOwnerKey(url, dashboard, login, installKeyName(), fetch, !!saved);
    } catch (err) {
      if (err instanceof SetupStop) {
        // Someone else owns this OneCLI: the login is not theirs, and not a way in.
        if (!saved) fs.rmSync(consoleLogin, { force: true });
        failed({ INSTALLED: true, ERROR: err.code, HINT: err.hint });
      }
      throw err;
    }
    // A key is shown once: keep it before anything else can stop this run.
    writeEnvVar('ONECLI_API_KEY', apiKey);
  }
  const client = new (sdk().OneCLI)({ key: apiKey, url });
  const keyState = await checkKey(client);
  if (keyState !== 'ok') {
    failed({
      INSTALLED: true,
      ERROR: `api_key_${keyState}`,
      HINT:
        keyState === 'unauthenticated'
          ? `OneCLI refused the key (revoked or expired). Make a new one with Manage and Approve at ${dashboard} and run setup again with NANOCLAW_ONECLI_API_TOKEN=<key>.`
          : `The OneCLI key lacks the ${keyState === 'no_manage' ? 'Manage' : 'Approve'} permission. Make one with Manage and Approve at ${dashboard} and run setup again with NANOCLAW_ONECLI_API_TOKEN=<key>.`,
    });
  }

  let vault: Awaited<ReturnType<typeof resolveVault>>;
  try {
    vault = await resolveVault(client, { configured: previous.ONECLI_VAULT_ID, legacyInstall, dataDir: dataDir() });
  } catch (err) {
    if (err instanceof SetupStop) failed({ INSTALLED: true, ERROR: err.code, HINT: err.hint });
    throw err;
  }
  writeEnvOnecliUrl(url);
  writeEnvVar('ONECLI_CONSOLE_URL', dashboard);
  writeEnvVar('ONECLI_API_KEY', apiKey);
  writeEnvVar('ONECLI_VAULT_ID', vault.id);
  log.info('Wrote the OneCLI settings to .env', { url, vault: vault.id });

  const upgrade =
    vault.how === 'upgraded'
      ? {
          ...(await adoptUpgradedGroups(client, await agentGroups(), vault.id, dataDir())),
          allowed: await allowModelKeys(client, vault.id, dataDir()),
        }
      : undefined;
  const asking = upgrade ? await askingServices(client, vault.id) : [];
  const cliHint = ensureCli();

  emitStatus('ONECLI', {
    INSTALLED: true,
    ...(remoteUrl ? { REMOTE: true } : {}),
    ...(installed ? {} : { REUSED: true }),
    ONECLI_URL: url,
    ONECLI_VERSION: health.version,
    DASHBOARD: dashboard,
    VAULT: `${vault.name} (${vault.id})`,
    ...(upgrade
      ? {
          UPGRADED_GROUPS: upgrade.adopted,
          LEGACY_GRANTS: upgrade.snapshot ? 'used' : 'none',
          ...(upgrade.allowed.length ? { KEYS_SET_TO_ALLOW: upgrade.allowed.join(', ') } : {}),
          ...(upgrade.ungranted.length
            ? {
                UNGRANTED_SERVICES: upgrade.ungranted.join(', '),
                UNGRANTED_HINT:
                  'No agent group has these yet. Give each to the groups that should use it: pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts set <service> --group <agent-group-id> (grant.ts list shows the groups).',
              }
            : {}),
          ...(asking.length
            ? {
                ASK_SERVICES: asking.join(', '),
                ASK_HINT:
                  'OneCLI asks a person before each call with these (the move from 1.x sets an app or key several agents did not share to ask). To let agents use one freely: pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts level <service> allow',
              }
            : {}),
        }
      : {}),
    ...(consoleLogin
      ? {
          CONSOLE_LOGIN_HINT: `Sign in to the OneCLI dashboard at ${dashboard} with the email and password in ${path.relative(process.cwd(), consoleLogin)}.`,
        }
      : {}),
    ...(cliHint ? { CLI_HINT: cliHint } : {}),
    STATUS: 'success',
    LOG: 'logs/setup.log',
  });
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
) {
  void run(process.argv.slice(2)).catch((err) => {
    log.error('OneCLI setup failed', { err });
    // The shared logger handles unhandled rejections without failing the process.
    process.exitCode = 1;
  });
}
