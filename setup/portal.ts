import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as p from '@clack/prompts';
import { brightSelect } from './lib/bright-select.js';
import { openUrl } from './lib/browser.js';
import {
  HARDENED_IMAGE_ENV_KEY,
  readRegistryAccount,
  restoreImageSetting,
  savedImageSetting,
  writeImageSource,
  type RegistryAccount,
} from './lib/registry-state.js';
import { LoginError, finishDeviceFlow, startDeviceFlow, type DeviceFlow } from './registry-login.js';
import {
  SetupClient,
  ensureDeviceKey,
  errorCode,
  errorStatus,
  readInstallIdentity,
  type DeviceKey,
  type InstallIdentity,
  type SetupState,
} from '../src/community-portal/index.js';
import type { ProvisioningCore } from './channels/slack-auto.js';
import { readSlackJob } from '../src/community-portal/slack-job.js';

/**
 * The wizard's browser handoffs to the community portal. An enrolled machine
 * names its account (switching signs in afresh), makes sure it has its device
 * key and is registered, then starts the stage, opens its link and waits for
 * the browser. A machine without an account gets one browser visit for
 * everything: the registry's device flow (WorkOS, RFC 8628) is started here
 * but its page is not opened; the flow starts anonymously at the portal
 * carrying the user code, the single portal link is printed and opened, and
 * once the sign-in lands the machine registers, claims the flow and waits as
 * usual. Sign-in writes account.json through the sign-in driver's own persist
 * step; nothing here saves credentials.
 */
export type PortalStage = 'echo' | 'slack';
export const portalEnabled = () => true;
const REGISTRY_STEP = 'pnpm exec tsx setup/index.ts --step registry';

async function portalIdentity(): Promise<{ identity: InstallIdentity; deviceKey: DeviceKey }> {
  const identity = await readInstallIdentity();
  if (!identity)
    throw new Error(`The NanoClaw sign-in record is incomplete. Run \`${REGISTRY_STEP}\` to sign in again.`);
  return { identity, deviceKey: ensureDeviceKey() };
}

function portalClient(options: { identity?: InstallIdentity; deviceKey?: DeviceKey } = {}): SetupClient {
  return new SetupClient({
    origin: process.env.NANOCLAW_PORTAL_ORIGIN || 'https://portal.nanoclaw.dev',
    file: path.join(process.cwd(), 'data/community-portal.json'),
    label: `${os.hostname()} · ${path.basename(process.cwd())}`,
    exclusive: true,
    waitForLockMs: 30_000,
    autoContinue: true,
    ...options,
  });
}

/**
 * Register (or re-affirm) this machine at the portal. Idempotent; the device
 * id is cached in the journal. False, after saying why, when the portal
 * refuses: a sign-in it no longer accepts, a device pinned to another key, or
 * the account's device limit. Anything else is an ordinary failure.
 */
async function registerDevice(client: SetupClient): Promise<boolean> {
  try {
    await client.register();
    return true;
  } catch (error) {
    const status = errorStatus(error);
    if (status === 401 || status === 403) {
      p.log.warn(
        `Your NanoClaw sign-in is no longer valid here. Run \`${REGISTRY_STEP}\` to sign in again, then retry this step.`,
      );
      return false;
    }
    if (status === 409) {
      p.log.warn(
        errorCode(error) === 'device_limit'
          ? 'This account already has its maximum number of devices. Forget one in the portal, then retry this step.'
          : 'This machine is registered under a different device key. Forget the device in the portal, then retry this step.',
      );
      return false;
    }
    throw error;
  }
}

/**
 * Why a stage handed back no client. `skipped` is an answer: a no, or a perk
 * this machine is not offered. `unfinished` is a sign-in or registration that
 * failed or ran out; it answers nothing, so the question stays open (#4426).
 */
export type PortalSkip = 'skipped' | 'unfinished';

/**
 * A sign-in that did not happen is a skipped stage, worded as the sign-in
 * driver words it. Only a decline in the browser is an answer; `declinedHint`
 * replaces the driver's "re-run" hint where a re-run would not ask again.
 */
function skippedSignIn(error: unknown, declinedHint?: string): PortalSkip {
  if (!(error instanceof LoginError)) throw error;
  const hint = (error.declined && declinedHint) || error.hint;
  p.log.warn([error.message, hint, 'Skipping this step for now.'].filter(Boolean).join(' '));
  return error.declined ? 'skipped' : 'unfinished';
}

/**
 * The not-enrolled path: start the device flow without opening its page,
 * start the stage anonymously with the user code, print the single portal link
 * and the code, open the link, wait for the sign-in, persist it, then register
 * and claim.
 * Declined, expired or failed → why; the stage is skipped and nothing else
 * happens.
 */
async function signInThroughPortal(
  client: SetupClient,
  stage: PortalStage,
  name: string,
  declinedHint?: string,
): Promise<true | PortalSkip> {
  let flow: DeviceFlow;
  try {
    flow = await startDeviceFlow();
  } catch (error) {
    return skippedSignIn(error, declinedHint);
  }
  const verificationUri = flow.device.verificationUriComplete ?? flow.device.verificationUri;
  const setup = await client.start(stage, name, { verification: { userCode: flow.device.userCode, verificationUri } });
  p.log.info(
    'Open the link below to sign in, approve this terminal, and choose your perk. Setup continues automatically once you decide.',
  );
  // Keep the URL unwrapped so it stays clickable and copyable. It is the only
  // link: the portal page opens the sign-in itself, from any device, and a bare
  // sign-in link would leave the perk undecided.
  process.stdout.write(`\n${setup.url}\n\n`);
  // The code lets the user check that the sign-in page belongs to this terminal.
  const minutes = Math.max(1, Math.round(flow.device.expiresInS / 60));
  process.stdout.write(
    `Code: ${flow.device.userCode} — approve only if the sign-in page shows this code. ` +
      `It expires in about ${minutes} minute${minutes === 1 ? '' : 's'}.\n\n`,
  );
  openUrl(setup.url);
  let credential;
  try {
    credential = await finishDeviceFlow(flow);
  } catch (error) {
    return skippedSignIn(error, declinedHint);
  }
  const { identity, deviceKey } = await portalIdentity();
  client.identity = identity;
  client.deviceKey = deviceKey;
  if (!(await registerDevice(client))) return 'unfinished';
  await client.claim();
  p.log.info(`Signed in as ${credential.email ?? credential.account_id}. Choose your perk in the browser.`);
  return true;
}

/** The echo and Slack stages of one run share a sign-in: once kept or switched, the question is not asked again. */
let accountChosen = false;

/**
 * A machine already signed in names the account before opening the browser:
 * a browser signed in to another account is refused while setup waits.
 * Cancel skips the stage, as the perk question does.
 */
async function chooseAccount(account: RegistryAccount): Promise<'keep' | 'switch' | 'skip'> {
  if (accountChosen) return 'keep';
  const who = account.email ?? account.account_id;
  const choice = await brightSelect<'keep' | 'switch'>({
    message: `This machine is signed in to NanoClaw as ${who}.`,
    options: [
      { value: 'keep', label: `Continue as ${who}` },
      { value: 'switch', label: 'Use a different account' },
    ],
    initialValue: 'keep',
  });
  if (p.isCancel(choice)) return 'skip';
  // A switch counts only once its sign-in lands; until then the old account is still on disk.
  if (choice === 'keep') accountChosen = true;
  return choice;
}

/** One later offer per perk per checkout. Explicit setup commands still work. */
export async function offerPortalReminder(stage: 'echo' | 'slack', enable: () => Promise<void>): Promise<boolean> {
  const identity = await readInstallIdentity();
  const client = await portalClient({ identity: identity ?? undefined }).initialize();
  let consent = false;
  try {
    if (client.local.reminders?.[stage]) return false;
    // A pending, completed, or failed install already has a recovery path. A
    // reminder must never create another app or replace an existing channel.
    if (stage === 'slack' && ((await readSlackJob()) || client.local.slackSetup)) return false;
    const resuming = client.local.reminderPending?.[stage] === true;
    try {
      if (!(await client.available(stage))) return false;
      if (client.token && !resuming) {
        try {
          const state = (await client.request('GET', '/api/v1/device/state')) as {
            activations?: Record<string, { enabled?: boolean } | undefined>;
          };
          if (state.activations?.[stage]?.enabled) return false;
        } catch (error: any) {
          // Not signed in here, or not registered yet: the offer still stands.
          if (![401, 403].includes(error.status)) throw error;
        }
      }
    } catch {
      p.log.warn('Could not check optional perks right now. You can enable them from the portal setup step later.');
      return false;
    }
    const answer =
      resuming ||
      (await p.confirm({
        message:
          stage === 'echo'
            ? 'Before starting NanoClaw, enable Echo’s hardened image? Open the perks dashboard?'
            : 'Before you finish, enable Slack for your agent too? Open the perks dashboard?',
        initialValue: false,
      }));
    consent = answer === true;
    if (!consent) {
      client.local.reminders = { ...client.local.reminders, [stage]: true };
    } else {
      // Keep the accepted choice through a failed download/installation so a
      // retry finishes it even though the account perk is already activated.
      client.local.reminderPending = { ...client.local.reminderPending, [stage]: true };
    }
    await client.save();
  } finally {
    await client.stop();
  }
  if (!consent) return false;
  // The regular flow takes its own journal lock. Browser consent applies to
  // this one handoff only; the normal name/role and activation choices remain.
  await enable();
  const latest = await portalClient().initialize();
  try {
    latest.local.reminders = { ...latest.local.reminders, [stage]: true };
    if (latest.local.reminderPending) delete latest.local.reminderPending[stage];
    await latest.save();
  } finally {
    await latest.stop();
  }
  return true;
}

export async function beginPortal(
  stage: PortalStage,
  name = 'Nano',
  { browserConsent = false, declinedHint }: { browserConsent?: boolean; declinedHint?: string } = {},
): Promise<SetupClient | PortalSkip> {
  const account = readRegistryAccount();
  const choice = account ? await chooseAccount(account) : 'keep';
  if (choice === 'skip') {
    p.log.info('Skipped for now. You can enable it later.');
    return 'skipped';
  }
  const enrolled = Boolean(account) && choice === 'keep';
  const client = await portalClient(enrolled ? await portalIdentity() : {}).initialize();
  const skip = async (why: PortalSkip = 'skipped'): Promise<PortalSkip> => {
    await client.stop();
    return why;
  };
  try {
    if (enrolled && !(await registerDevice(client))) return await skip('unfinished');
    if (stage === 'slack') {
      const job = await readSlackJob();
      if (job?.status === 'complete' && job.app.appId === client.local.slackSetup?.app?.appId) {
        client.local.slackSetup.status = 'complete';
        client.local.slackSetup.app = job.app;
        await client.save();
      }
    }
    if (!(await client.available(stage))) return await skip();
    if (
      enrolled &&
      (stage !== 'slack' || client.local.slackSetup?.status === 'complete') &&
      (await client.resumeEnabled(stage, name))
    ) {
      p.log.info(`${stage[0].toUpperCase() + stage.slice(1)} already enabled. Continuing setup.`);
      return client;
    }
    const labels = { echo: 'Echo’s hardened agent image', slack: 'Slack for your agent' };
    const consent =
      browserConsent ||
      (await p.confirm({
        message: `Enable ${labels[stage]}? Open the perks dashboard in your browser?`,
        initialValue: true,
      }));
    if (p.isCancel(consent) || !consent) {
      p.log.info('Skipped for now. You can enable it later.');
      return await skip();
    }
    if (!enrolled) {
      const signedIn = await signInThroughPortal(client, stage, name, declinedHint);
      if (signedIn !== true) return await skip(signedIn);
      accountChosen = true;
      return client;
    }
    const flow = await client.start(stage, name);
    p.log.info('Activate your perk in the dashboard. Setup continues automatically as soon as it is enabled.');
    // Keep the URL unwrapped so headless users can copy it into another browser.
    process.stdout.write(`\n${flow.url}\n\n`);
    openUrl(flow.url);
    return client;
  } catch (error) {
    await client.stop();
    throw error;
  }
}

export async function runImagePortal(
  options: { browserConsent?: boolean; apply?: () => Promise<void> } = {},
): Promise<void> {
  // "Saved" includes "not decided yet": a failed late download must put
  // the question back, not answer it — the wizard's reminder is only for a
  // run whose question is still open, and the retry has to reach it.
  const saved = savedImageSetting();
  const restore = (): void => restoreImageSetting(saved);
  let client: SetupClient | PortalSkip;
  try {
    client = await beginPortal('echo', 'Nano', {
      browserConsent: options.browserConsent,
      // Without `apply` a decline is saved below, so a re-run no longer asks.
      declinedHint: options.apply
        ? undefined
        : `To change that, remove ${HARDENED_IMAGE_ENV_KEY} from .env and re-run setup.`,
    });
  } catch (error) {
    restore();
    throw error;
  }
  // A sign-in that failed or ran out answers nothing (#4426). Saving the
  // credential also saved "pull", so a registration that fails after it
  // must put the setting back: the next run asks again.
  if (client === 'unfinished') {
    restore();
    return;
  }
  if (client === 'skipped') {
    if (!options.apply) writeImageSource('local');
    return;
  }
  try {
    let result: SetupState;
    try {
      result = await client.wait();
      await client.reconcile();
    } catch (error) {
      // Cancelled, failed or timed out in the browser says "restart this
      // step", so the question has to be open again.
      restore();
      throw error;
    }
    if (result.status === 'skipped' && options.apply) return;
    writeImageSource(result.choice.imageSource || 'local');
    if (result.status !== 'skipped') {
      try {
        await options.apply?.();
      } catch (error) {
        restore();
        await client.complete('failed').catch(() => {});
        throw error;
      }
      await client.complete();
    }
    p.log.success('Image choice saved. Continuing setup.');
  } finally {
    await client.stop();
  }
}

export async function runSlackPortal(
  core: ProvisioningCore,
  name: string,
  clientVersion?: string,
  options: { browserConsent?: boolean } = {},
): Promise<Record<string, string>> {
  const client = await beginPortal('slack', name, options);
  if (typeof client === 'string') return { __portal_skip: 'slack' };
  try {
    const setup = await client.wait(),
      choice = setup.choice;
    await client.reconcile();
    if (setup.status === 'skipped') return { __portal_skip: 'slack' };
    const token = client.token;
    if (!token) throw new Error('Sign in to NanoClaw before setting up Slack.');
    const workspace = (await core.brokerListWorkspaces(token)).find(
      (w) => w.team_id === choice.workspaceId && w.status === 'active',
    );
    if (!workspace) throw new Error('The selected workspace is no longer connected. Reconnect it in the portal.');
    let saved = client.local.slackSetup;
    if (
      saved?.status === 'complete' &&
      saved.workspaceId === choice.workspaceId &&
      saved.name === choice.name &&
      saved.app?.botToken &&
      saved.app?.appToken
    ) {
      if (!core.brokerAppStatus) throw new Error('Update the Slack channel to verify the existing agent.');
      const current = await core.brokerAppStatus(token, saved.app.appId);
      if (current.status === 'installed') saved.setupId = setup.id;
    }
    // Slack create has no idempotency contract. Persist before calling it; a
    // restart must never silently create a second app after an ambiguous result.
    if (saved?.status === 'creating')
      throw new Error(
        'A previous Slack create may have finished. Review the agent list in the portal before recovering this setup.',
      );
    if (
      saved?.setupId !== setup.id &&
      !(saved?.status === 'received' && saved.workspaceId === choice.workspaceId && saved.name === choice.name)
    ) {
      saved = client.local.slackSetup = {
        setupId: setup.id,
        workspaceId: choice.workspaceId,
        name: choice.name,
        status: 'creating',
        serviceBase: core.readServiceBase?.() || 'https://slack.nanoclaw.dev',
      };
      await client.save();
      try {
        saved.app = await core.brokerProvision(token, {
          team_id: choice.workspaceId,
          name: choice.name,
          ...(workspace.connected_as ? { requested_by: workspace.connected_as } : {}),
          ...(clientVersion ? { client_version: clientVersion } : {}),
        });
        saved.status = 'received';
        await client.save();
      } catch (error) {
        await client.complete('failed').catch(() => {});
        throw error;
      }
    }
    const app = saved.app;
    if (!app) throw new Error('The saved Slack setup has no app. Review the agent list in the portal.');
    if (!app.botToken) {
      await client.complete('awaiting_approval', { appId: app.appId });
      p.log.info(
        'Continue with the workspace installation in the portal. Slack approval will finish in the background.',
      );
    }

    const inputs: Record<string, string> = {
      connection: 'provisioned',
      ...(app.botToken ? { bot_token: app.botToken } : {}),
      __portal_pending: 'slack',
      app_token: app.appToken,
    };
    if (workspace.connected_as && /^[UW][A-Z0-9]{8,}$/.test(workspace.connected_as))
      inputs.owner_handle = workspace.connected_as;
    await client.save();
    return inputs;
  } finally {
    await client.stop();
  }
}

export async function run(args: string[]): Promise<void> {
  const i = args.indexOf('--stage'),
    stage = i >= 0 ? args[i + 1] : undefined;
  if (stage === 'echo') return runImagePortal();
  if (stage === 'slack') {
    const { runChannelSkillWithPreStep } = await import('./channels/run-channel-skill.js');
    process.env.NANOCLAW_PORTAL_ORIGIN ||= 'https://portal.nanoclaw.dev';
    await runChannelSkillWithPreStep('slack', process.env.NANOCLAW_DISPLAY_NAME || os.userInfo().username);
    return;
  }
  throw new Error('Choose --stage echo or slack.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : 'Browser setup failed.');
    process.exitCode = 1;
  });
}
