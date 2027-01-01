/**
 * Non-interactive setup driver — the step sequencer for `pnpm run setup:auto`.
 *
 * Responsibility: orchestrate the sequence of steps end-to-end and route
 * between them. The runner, spawning, status parsing, spinner, abort, and
 * prompt primitives live in `setup/lib/runner.ts`; theming in
 * `setup/lib/theme.ts`; channel flows in each channel skill's SKILL.md, run by
 * `setup/channels/run-channel-skill.ts`.
 *
 * Config via env:
 *   NANOCLAW_DISPLAY_NAME  how the agents address the operator — skips the
 *                          prompt. Defaults to $USER.
 *   NANOCLAW_AGENT_NAME    messaging-channel agent name (consumed by the
 *                          channel flow). The CLI scratch agent is always
 *                          "Terminal Agent".
 *   NANOCLAW_AGENT_PROVIDER preselect the setup provider and skip the picker
 *                          (for packaged flows). Example: claude.
 *   NANOCLAW_SKIP          comma-separated step names to skip
 *                          (environment|container|gateway|auth|mounts|
 *                           service|cli-agent|timezone|channel|
 *                           verify|first-chat)
 *
 * Timezone is auto-detected after the CLI agent step. UTC resolves are
 * confirmed with the user, and free-text replies fall through to a
 * headless `claude -p` call for IANA-zone resolution.
 */
import { spawn, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import * as os from 'os';
import path from 'path';

import * as p from '@clack/prompts';
import k from 'kleur';

import { BACK_TO_CHANNEL_SELECTION } from './lib/back-nav.js';
import {
  withSetupLock,
  launchSlackJob,
  readSlackJob,
  slackJobFailure,
  slackJobStatus,
} from '../src/community-portal/slack-job.js';
// The pre-step-aware entry point consults each channel's registered wizard
// extensions (setup/channels/companions.ts) before running its install skill
// — the wizard itself stays free of channel-specific imports.
import { runChannelSkillWithPreStep } from './channels/run-channel-skill.js';
import {
  channelDmLabel,
  initialChannelOptions,
  runInitialChannel,
  type ChannelChoice,
} from './channels/initial-setup.js';
import { runInheritScript } from './lib/inherit-script.js';
import { offerPortalReminder, portalEnabled, runImagePortal } from './portal.js';
import {
  firstChatEventProps,
  logFirstChat,
  pingFailureCopy,
  PING_AGENT_FOLDER,
  startCliPing,
  type FirstChatWait,
  type PingOutcome,
} from './lib/agent-ping.js';
import { EXTRA_WAIT_MS, MAX_WAIT_MS, waitForFirstReply, type WaitChoice } from './lib/first-chat-wait.js';
import {
  createStageProbe,
  fill,
  FIRST_CHAT_COPY,
  keepWaitingQuestion,
  skippedWaitCopy,
  StageDisplay,
  type FirstChatStage,
} from './lib/first-chat-progress.js';
import { inspectAgentSession } from './central-db-inspection.js';
import { getSetupProvider, listSetupProviders } from './providers/registry.js';
import { applyProviderSkill, loadHostContractModules } from './providers/install.js';
import {
  getInstallableProviderDescriptor,
  listInstallableProviderDescriptors,
  providerImagePolicy,
} from './providers/skill-descriptor.js';
// Provider payloads self-register their picker entry + auth on import.
import './providers/index.js';
import { brightSelect } from './lib/bright-select.js';
import { buildContainerImageWindowed } from './lib/container-build.js';
import { offerClaudeOnFailure } from './lib/claude-handoff.js';
import { setPickedProvider } from './lib/picked-provider.js';
import {
  AGENT_IMAGE_PIN,
  AGENT_IMAGE_REF_ENV_KEY,
  REGISTRY_LOGIN_SCRIPT,
  imageSourceDecided,
  readAgentImagePin,
  loginScriptAvailable,
  readImageSource,
  writeImageSource,
  type ImageSource,
} from './lib/registry-state.js';
import { upsertEnvVar } from './set-env.js';
import { CHANNELS, writeChannelSetting } from '../scripts/update/channel.js';
import { applyToEnv, parseFlags, printHelp, readFromEnv, startupErrors } from './lib/setup-config-parse.js';
import { runAdvancedScreen } from './lib/setup-config-screen.js';
import { runWindowedStep } from './lib/windowed-runner.js';
import { dockerSudoReason, sudoUpFront, type DockerSudoReason } from './lib/sudo-preflight.js';
import { isWSL } from './platform.js';
import { runUninstallFlow } from './uninstall/flow.js';
import { detectExistingInstall } from './uninstall/scan.js';
import { detectRegisteredGroups, detectExistingDisplayName, readEnvKey } from './environment.js';
import { installGateway, runGatewayAuth } from './gateways/install.js';
import { loadGatewayCatalog } from './gateways/catalog.js';
import { configuredGatewayKind, detectInstalledGateway } from './gateways/selection.js';
import { getLaunchdLabel, getSystemdUnit } from '../src/install-slug.js';
import type { AgentGroup } from '../src/types.js';
import { claudeCliAvailable, resolveTimezoneViaClaude } from './lib/tz-from-claude.js';
import { dockerAccessHint } from './lib/docker-access-hint.js';
import * as setupLog from './logs.js';
import { ensureAnswer, fail, runQuietChild, runQuietStep, spawnQuiet } from './lib/runner.js';
import { emit as phEmit } from './lib/diagnostics.js';
import { accentGreen, brandBody, brandBold, brandChip, dimWrap, note, wrapForGutter } from './lib/theme.js';
import { isValidTimezone } from '../src/timezone.js';
import { DEFAULT_AGENT_PROVIDER, TEMPLATES_DIR } from '../src/config.js';
import { SocketTransport } from '../src/cli/socket-client.js';
import { heartbeatPath } from '../src/session-manager.js';
import {
  cloneRegistry,
  ensureTemplateLocal,
  listTemplatesFromDir,
  readTemplateIndex,
  type ClonedRegistry,
  type LibraryTemplate,
  type TemplateEntry,
} from '../src/templates/library.js';
import {
  applyTemplatePick,
  clearTemplatePick,
  installTemplateAgent,
  listTemplateAgents,
  validateNewTemplateAgentName,
  type SetupTemplateAgent,
  type TemplateOperation,
} from './templates.js';

const CLI_AGENT_NAME = 'Terminal Agent';
const RUN_START = Date.now();

/** How an operator reaches the registry step again once setup has finished. */
const REGISTRY_STEP = 'pnpm exec tsx setup/index.ts --step registry';

/** `setup/registry-login.sh`'s "nothing was signed in, and that is fine" code. */
const LOGIN_EXIT_SKIPPED = 2;

/** What the container step needs sudo for, and how to do it without setup. */
const DOCKER_SUDO_COPY: Record<DockerSudoReason, { task: string; diy: string }> = {
  install: { task: 'install Docker', diy: 'install Docker yourself first' },
  start: { task: 'start Docker', diy: 'start Docker yourself first' },
  group: {
    task: 'add you to the docker group',
    diy: 'add yourself to the docker group and run setup from a `newgrp docker` shell',
  },
};

async function main(): Promise<void> {
  // Make sure ~/.local/bin is on PATH for every child process we spawn.
  // Installable gateways and agent providers may place binaries there.
  ensureLocalBinOnPath();

  // Parse CLI flags first — `--help` short-circuits before we render anything,
  // and flag values get folded into process.env so existing step code reading
  // NANOCLAW_* sees them unchanged.
  const flagResult = parseFlags(process.argv.slice(2));
  if (flagResult.help) {
    printHelp();
    process.exit(0);
  }
  const setupErrors = startupErrors(flagResult);
  if (setupErrors.length > 0) {
    for (const err of setupErrors) console.error(`error: ${err}`);
    console.error('');
    console.error('Run with --help for the full list of supported flags.');
    process.exit(1);
  }
  let configValues = { ...readFromEnv(), ...flagResult.values };
  applyToEnv(configValues);

  // --uninstall routes to the uninstall flow before any setup side effects —
  // in particular before initProgressionLog(), so an uninstall never resets
  // logs/setup.log on its way to (possibly) deleting logs/ entirely.
  if (configValues.uninstall === true) {
    await runUninstallFlow({
      dryRun: configValues.dryRun === true,
      yes: configValues.yes === true,
      invokedFrom: 'flag',
    });
  }

  printIntro();
  initProgressionLog();
  phEmit('auto_started');

  // Welcome menu — default path or open advanced overrides before any setup
  // work begins. Default lands on standard so Enter is the happy path.
  // On sg re-exec, the user already chose — skip straight to standard.
  let startChoice: 'default' | 'advanced' = 'default';
  if (process.env.NANOCLAW_REEXEC_SG !== '1') {
    startChoice = ensureAnswer(
      await brightSelect<'default' | 'advanced'>({
        message: 'How would you like to begin?',
        options: [
          { value: 'default', label: 'Standard setup' },
          { value: 'advanced', label: 'Advanced', hint: 'override defaults' },
        ],
        initialValue: 'default',
      }),
    ) as 'default' | 'advanced';
    setupLog.userInput('start_choice', startChoice);
  }
  if (startChoice === 'advanced') {
    const gatewayCatalog = loadGatewayCatalog();
    configValues.gatewayProvider ??=
      configuredGatewayKind(process.cwd()) || detectInstalledGateway(process.cwd()) || gatewayCatalog.default;
    const savedChannel = readEnvKey('NANOCLAW_UPDATE_CHANNEL')?.trim().toLowerCase();
    if (savedChannel && (CHANNELS as readonly string[]).includes(savedChannel)) {
      configValues.updateChannel ??= savedChannel;
    }
    configValues = await runAdvancedScreen(configValues, {
      gatewayProvider: gatewayCatalog.gateways.map(({ kind, label, description }) => ({
        value: kind,
        label,
        hint: description,
      })),
    });
    applyToEnv(configValues);
  }

  const skip = new Set(
    (process.env.NANOCLAW_SKIP ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

  // Offer removal when setup lands on an existing install. Skipped on every
  // resume path — both the fail() retry and the sg-docker re-exec pass
  // NANOCLAW_SKIP (and the latter sets NANOCLAW_REEXEC_SG) — so the prompt
  // appears at most once per fresh run.
  const isResume = process.env.NANOCLAW_REEXEC_SG === '1' || skip.size > 0;
  if (!isResume && detectExistingInstall(process.cwd())) {
    const action = ensureAnswer(
      await brightSelect<'keep' | 'uninstall'>({
        message: 'NanoClaw is already installed in this folder. What would you like to do?',
        options: [
          {
            value: 'keep',
            label: 'Keep it & continue setup',
            hint: 'recommended — re-running setup is safe',
          },
          {
            value: 'uninstall',
            label: 'Uninstall NanoClaw & exit',
            hint: 'removes service, data, and agent files — asks before each step',
          },
        ],
        initialValue: 'keep',
      }),
    ) as 'keep' | 'uninstall';
    setupLog.userInput('existing_install', action);
    phEmit('existing_install_detected', { action });
    if (action === 'uninstall') {
      await runUninstallFlow({ dryRun: false, yes: false, invokedFrom: 'setup-detection' });
    }
  }

  // Saved before any step runs, so a setup that stops midway keeps the choice.
  if (typeof configValues.updateChannel === 'string') {
    writeChannelSetting(process.cwd(), configValues.updateChannel, upsertEnvVar);
    setupLog.userInput('update_channel', configValues.updateChannel);
  }

  if (!skip.has('environment')) {
    const res = await runQuietStep('environment', {
      running: 'Checking your system…',
      done: 'Your system looks good.',
    });
    if (!res.ok) {
      await fail(
        'environment',
        "Your system doesn't look quite right.",
        'See logs/setup-steps/ for details, then retry.',
      );
    }
  }

  // Nothing loads .env into the wizard process — bridge the persisted pick so
  // it survives not just self re-execs (`sg docker`, fail-retry) but full
  // process restarts. Without this, a run that aborted after the pick silently
  // loses that choice on a full rerun.
  let savedPickBridged = false;
  if (!process.env.NANOCLAW_TEMPLATE_PATH?.trim()) {
    const savedPick = readEnvKey('NANOCLAW_TEMPLATE_PATH')?.trim();
    if (savedPick) {
      process.env.NANOCLAW_TEMPLATE_PATH = savedPick;
      savedPickBridged = true;
    }
  }
  if (!isResume) {
    await runTemplateSetup(savedPickBridged, await detectRegisteredGroups(process.cwd()));
  }

  if (!skip.has('container')) {
    p.log.message(
      brandBody(dimWrap('Your assistant lives in its own sandbox. It can only see what you explicitly share.', 4)),
    );
    // Asked before the step runs, because the step is what acts on the answer.
    // The answer lives in `.env` (imageSourceDecided); the perk reminder below
    // reads it from there, so it survives a resume and a plain re-run alike.
    await chooseImageSource();
    // Installing or starting Docker runs sudo inside the windowed step, where
    // its prompt is hidden, so ask here. A timestamp still cached from
    // nanoclaw.sh's Node pre-flight skips the prompt.
    const dockerSudo = dockerSudoReason();
    if (dockerSudo) {
      const { task, diy } = DOCKER_SUDO_COPY[dockerSudo];
      const sudo = await sudoUpFront(() =>
        p.log.message(brandBody(dimWrap(`Setup needs to ${task}, so it will ask for your Linux password (sudo).`, 4))),
      );
      if (sudo === 'refused') {
        await fail(
          'container',
          `Couldn't get sudo access to ${task}.`,
          `Run setup again and enter your Linux password, or ${diy}.`,
        );
      }
    }
    p.log.message(
      brandBody(
        dimWrap(
          readImageSource() === 'hardened'
            ? 'Fetching the hardened image now. It is a large download, so this step takes a few minutes.'
            : 'The first build pulls a base image and installs a few tools. On a fresh machine this usually takes 3–10 minutes.',
          4,
        ),
      ),
    );
    const res = await runWindowedStep('container', {
      running: "Preparing your assistant's sandbox…",
      done: 'Sandbox ready.',
      failed: "Couldn't prepare the sandbox.",
    });
    if (!res.ok) {
      const err = res.terminal?.fields.ERROR;
      if (err === 'runtime_not_available') {
        await fail(
          'container',
          "Docker isn't available.",
          'Install Docker Desktop (or start it if already installed), then retry.',
        );
      }
      if (err === 'docker_group_not_active') {
        // Closing a WSL terminal doesn't log the user out, so the new group
        // only shows up once WSL itself restarts.
        const distro = process.env.WSL_DISTRO_NAME?.trim() || 'Ubuntu';
        await fail(
          'container',
          "Docker was just installed but your shell doesn't know yet.",
          isWSL()
            ? `Close ${distro}, run \`wsl --shutdown\` in PowerShell, then reopen ${distro}, go back to the NanoClaw folder and run \`bash nanoclaw.sh\`.`
            : 'Log out and back in (or run `newgrp docker` in a new shell), then retry.',
        );
      }
      // The pull path fails for reasons a build never has, and "prune the build
      // cache" is useless advice for both of them.
      if (err === 'image_ref_not_configured') {
        await fail(
          'container',
          'This install is set to fetch a pre-built sandbox image, but nothing says which one.',
          `Set ${AGENT_IMAGE_REF_ENV_KEY} in .env (or add an "${AGENT_IMAGE_PIN}" pin to versions.json), or run \`${REGISTRY_STEP} -- --opt-out\` to build it here instead.`,
        );
      }
      if (err === 'image_pull_failed') {
        await fail(
          'container',
          "Couldn't fetch the sandbox image.",
          `Check your connection and that authentication finished, then retry — or run \`${REGISTRY_STEP} -- --opt-out\` to build it here instead.`,
        );
      }
      await fail(
        'container',
        "Couldn't build the sandbox.",
        'If Docker has a stale cache, try: `docker builder prune -f`, then retry.',
      );
    }
    maybeReexecUnderSg();
  }

  let gatewayKind = process.env.NANOCLAW_GATEWAY_PROVIDER?.trim().toLowerCase();
  if (!skip.has('gateway')) {
    p.log.message(
      brandBody(
        dimWrap(
          'Your assistant never receives real credentials. The selected gateway adds them only at the network boundary.',
          4,
        ),
      ),
    );
    try {
      const gateway = await installGateway(gatewayKind);
      gatewayKind = gateway.kind;
      p.log.success(`${gateway.label} gateway ready.`);
    } catch (error) {
      await fail(
        'gateway',
        "Couldn't install the selected gateway.",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  let agentProvider: string | undefined;
  if (!skip.has('auth')) {
    // Agent runtime pick. Claude is the default and a no-op — choosing it
    // runs the existing Claude auth flow unchanged. A branch provider walks
    // its own auth (e.g. Codex: ChatGPT subscription or API key, vault-only)
    // and verifies its payload is wired. The pick installs and authenticates
    // the runtime; it is NOT an install-wide default — and it is NOT a
    // creation flag. Provider is a DB property of a group: the creation flows
    // create provider-agnostic groups, and setup sets the picked provider on
    // each via `ncl groups config update --provider` right after creating it
    // (the creation scripts inherit it and apply at create — see picked-provider). Existing groups switch the
    // same way (docs/provider-migration.md).
    agentProvider = await askAgentProviderChoice();
    setPickedProvider(agentProvider);

    // A pulled image bakes /app/node_modules and the CLI manifest, and every
    // non-claude runtime changes one of them — so it needs an image this
    // machine builds. Settle it here: buildContainerImageWindowed() below refuses on a
    // pinned install, and reaching that refusal aborts setup with no way out
    // short of re-running it.
    const providerDescriptor = getInstallableProviderDescriptor(agentProvider);
    if (providerImagePolicy(agentProvider) === 'local-required' && readImageSource() === 'hardened') {
      const leave = ensureAnswer(
        await p.confirm({
          message: `${agentProvider} needs a sandbox image built on this machine. Stop using the pre-built one?`,
          initialValue: true,
        }),
      );
      if (!leave) {
        await fail(
          'auth',
          `${agentProvider} can't run on the pre-built sandbox image.`,
          'Re-run setup and choose Claude to keep the pre-built image.',
        );
      }
      writeImageSource('local');
      setupLog.userInput('image_source', 'local');
      p.log.info(brandBody('Switched back to a locally built sandbox image.'));
    }

    let providerEntry = getSetupProvider(agentProvider);
    if (!providerEntry) {
      // A non-claude provider picked from the hard-wired list isn't wired in
      // this install yet — install it by applying its `/add-<name>` SKILL.md
      // in-process via the directive engine (channel style, idempotent:
      // self-skips if already installed), rebuild the image (the container step
      // already ran, the CLI manifest just changed), then load the payload's
      // setup module so it self-registers.
      if (!providerDescriptor) throw new Error(`No install descriptor for provider '${agentProvider}'`);
      const skillDir = providerDescriptor.skillDir;
      const s = p.spinner();
      s.start(`Installing ${agentProvider}…`);
      let blockers: string[];
      let hostContractModules: string[];
      try {
        ({ blockers, hostContractModules } = await applyProviderSkill(skillDir, process.cwd()));
      } catch (err) {
        s.stop(`Couldn't install ${agentProvider}.`, 1);
        const message = err instanceof Error ? err.message : String(err);
        await fail(`add-${agentProvider}`, `Couldn't install ${agentProvider}.`, message);
        return; // unreachable — fail() exits — but narrows blockers for TS
      }
      if (blockers.length) {
        s.stop(`Couldn't install ${agentProvider}.`, 1);
        await fail(`add-${agentProvider}`, `Couldn't install ${agentProvider}.`, blockers.join('; '));
      }
      s.stop(`${agentProvider} installed.`);
      // The rebuild is not optional here: the provider's CLI manifest is baked
      // into the image, so continuing past a failed build would authenticate a
      // runtime the container cannot actually start.
      const rebuild = await buildContainerImageWindowed({
        running: `Rebuilding the sandbox with ${agentProvider}…`,
        done: `Sandbox rebuilt with ${agentProvider}.`,
        failed: `Couldn't rebuild the sandbox with ${agentProvider}.`,
      });
      if (!rebuild.ok) {
        await fail(
          `add-${agentProvider}`,
          `Couldn't rebuild the container image for ${agentProvider}. ${rebuild.message}`,
          rebuild.hint,
          rebuild.rawLog,
        );
      }
      // This process imported src/provider-contracts/index.ts at startup, and
      // ESM caches the barrel, so a line appended to it now never evaluates
      // here; load the contract module directly before the auth step asks the
      // gateway store for model endpoints.
      await loadHostContractModules(hostContractModules);
      await import(`./providers/${agentProvider}.js`);
      providerEntry = getSetupProvider(agentProvider);
    }
    if (providerEntry?.runAuth) {
      try {
        await providerEntry.runAuth();
        await providerEntry.runInstallCheck?.();
      } catch (err) {
        await fail(
          'auth',
          `Couldn't authenticate or verify ${agentProvider}.`,
          err instanceof Error ? err.message : String(err),
        );
      }
    } else {
      if (!gatewayKind) throw new Error('No gateway is selected for agent authentication');
      runGatewayAuth(gatewayKind, agentProvider);
    }
    // Persist the pick as the instance-wide default so every future group
    // (channel-approved, ncl-created) is created on this provider. Read from
    // .env at host start; per-group `ncl groups config update --provider` wins.
    // Only after install + auth succeeded — a failed setup must not leave new
    // groups defaulting to an unauthenticated runtime.
    upsertEnvVar('DEFAULT_AGENT_PROVIDER', agentProvider);
  }

  if (!skip.has('mounts')) {
    const res = await runQuietStep(
      'mounts',
      {
        running: "Setting your assistant's access rules…",
        done: 'Access rules set.',
        skipped: 'Access rules already set.',
      },
      ['--empty'],
    );
    if (!res.ok) {
      await fail('mounts', "Couldn't write access rules.");
    }
  }

  // Only while the sandbox-image question is open: never reached, or its
  // sign-in failed or ran out. Any answer to it — a browser choice, a
  // declined handoff or sign-in — is written to `.env`, and that is the one
  // store every kind of re-entry (fail()'s retry, the sg-docker re-exec, a
  // plain re-run) still sees. An in-memory skip entry would not survive the
  // first two, and an answered question is not asked again on any of them.
  if (
    portalEnabled() &&
    !skip.has('echo-reminder') &&
    !imageSourceDecided() &&
    readAgentImagePin() &&
    (process.env.NANOCLAW_AGENT_PROVIDER || readEnvKey('DEFAULT_AGENT_PROVIDER') || DEFAULT_AGENT_PROVIDER || 'claude')
      .trim()
      .toLowerCase() === 'claude'
  ) {
    try {
      await offerPortalReminder('echo', () =>
        runImagePortal({
          browserConsent: true,
          apply: async () => {
            const res = await runWindowedStep('container', {
              running: 'Fetching Echo’s hardened image…',
              done: 'Hardened sandbox ready.',
              failed: 'Could not fetch the hardened image.',
            });
            if (!res.ok)
              throw new Error('The hardened image could not be prepared. Your previous image choice has been kept.');
          },
        }),
      );
    } catch (error) {
      await fail(
        'container',
        'Could not finish Echo setup.',
        error instanceof Error ? error.message : 'Retry the image setup step.',
      );
    }
  }

  if (!skip.has('service')) {
    const res = await runQuietStep('service', {
      running: 'Starting NanoClaw in the background…',
      done: 'NanoClaw is running.',
    });
    if (!res.ok) {
      await fail('service', "Couldn't start NanoClaw.", 'See logs/nanoclaw.error.log for details.');
    }
    if (res.terminal?.fields.PROXY === 'ignored_by_node') {
      p.log.warn(
        brandBody(
          `Node ${res.terminal.fields.PROXY_NODE_VERSION} ignores the outbound proxy, so NanoClaw will connect directly. ` +
            'Upgrade to Node 22.21+ or 24.5+ to use it.',
        ),
      );
    }
    const dockerFix = dockerAccessHint(res.terminal?.fields ?? {}, getSystemdUnit());
    if (dockerFix) {
      p.log.warn(brandBody(dockerFix.title));
      p.log.message(brandBody(dockerFix.commands.map((c) => `  ${c}`).join('\n')));
      p.log.message(brandBody(dockerFix.note));
    }
  }

  let displayName: string | undefined;
  async function resolveDisplayName(): Promise<string> {
    if (displayName) return displayName;
    const preset = process.env.NANOCLAW_DISPLAY_NAME?.trim();
    const existing = await detectExistingDisplayName(process.cwd());
    const fallback = process.env.USER?.trim() || 'Operator';
    displayName = preset || existing || (await askDisplayName(fallback));
    return displayName;
  }

  if (!skip.has('cli-agent') && (await detectRegisteredGroups(process.cwd()))) {
    skip.add('cli-agent');
    skip.add('first-chat');
  }

  if (!skip.has('cli-agent')) {
    await resolveDisplayName();
    const res = await runQuietStep(
      'cli-agent',
      {
        running: 'Bringing your assistant online…',
        done: 'Assistant wired up.',
      },
      ['--display-name', displayName!, '--agent-name', CLI_AGENT_NAME, '--folder', PING_AGENT_FOLDER],
    );
    if (!res.ok) {
      await fail(
        'cli-agent',
        "Couldn't bring your assistant online.",
        `You can retry later with \`pnpm exec tsx scripts/init-cli-agent.ts --display-name "${displayName!}" --agent-name "${CLI_AGENT_NAME}"\`.`,
      );
    }
    if (!skip.has('first-chat')) {
      p.log.message(brandBody(dimWrap(FIRST_CHAT_COPY.intro, 4)));
      const pingStart = Date.now();
      const { outcome, wait } = await confirmAssistantResponds();
      const waitedMs = Date.now() - pingStart;
      logFirstChat(outcome, waitedMs, wait);
      const ping = outcome.result;
      if (ping === 'ok') {
        phEmit('first_chat_ready', firstChatEventProps(outcome, wait));
        const cleanupRawLog = setupLog.stepRawLog('cleanup-cli-agent');
        const cleanupStart = Date.now();
        const cleanup = await spawnQuiet(
          'pnpm',
          ['exec', 'tsx', 'scripts/delete-cli-agent.ts', '--folder', PING_AGENT_FOLDER],
          cleanupRawLog,
        );
        setupLog.step(
          'cleanup-cli-agent',
          cleanup.ok ? 'success' : 'failed',
          Date.now() - cleanupStart,
          { exit_code: cleanup.exitCode },
          cleanupRawLog,
        );
        if (!cleanup.ok) {
          p.log.warn(
            brandBody(
              `Couldn't clean up the test agent — it may still appear in your agent list. See ${cleanupRawLog} for details.`,
            ),
          );
        }
        const next = ensureAnswer(
          await brightSelect<'continue' | 'chat'>({
            message: 'What next?',
            options: [
              {
                value: 'continue',
                label: 'Continue with setup',
                hint: 'recommended',
              },
              {
                value: 'chat',
                label: 'Pause here and chat with your agent from the terminal',
              },
            ],
          }),
        ) as 'continue' | 'chat';
        setupLog.userInput('first_chat_choice', next);
        if (next === 'chat') {
          const terminalAgentName = `${displayName!}'s Terminal`;
          const createRes = await runQuietChild(
            'create-terminal-agent',
            'pnpm',
            [
              'exec',
              'tsx',
              'scripts/init-cli-agent.ts',
              '--display-name',
              displayName!,
              '--agent-name',
              terminalAgentName,
            ],
            { running: `Creating ${terminalAgentName}…`, done: `${terminalAgentName} is ready.` },
          );
          if (!createRes.ok) {
            await fail(
              'create-terminal-agent',
              `Couldn't create ${terminalAgentName}.`,
              'You can retry later with `pnpm exec tsx scripts/init-cli-agent.ts`.',
            );
          }
          await runFirstChat();
        }
      } else if (wait.skipped) {
        phEmit('first_chat_failed', firstChatEventProps(outcome, wait));
        note(skippedWaitCopy(wait.stage).note, FIRST_CHAT_COPY.skippedTitle);
      } else {
        phEmit('first_chat_failed', firstChatEventProps(outcome, wait));
        const copy = pingFailureCopy(outcome, waitedMs);
        note(copy.note, FIRST_CHAT_COPY.skippedTitle);
        await offerClaudeOnFailure({ stepName: 'cli-agent', msg: copy.assistMsg, hint: copy.assistHint });
      }
    }
  }

  if (!skip.has('timezone')) {
    await runTimezoneStep();
  }

  const templateAgentOutcome = await installSelectedTemplateAgent(agentProvider);

  // v1 → v2 migration is handled by `bash migrate-v2.sh`, not the setup flow.
  // Users migrating from v1 run that script before (or instead of) setup.

  let channelChoice: ChannelChoice = 'skip';

  if (!skip.has('channel') && templateAgentOutcome !== 'restamped') {
    // Loop so a channel sub-flow can return BACK_TO_CHANNEL_SELECTION on
    // its first prompt and bounce the user back to the chooser without
    // restarting setup. Channels not yet wired with the back option just
    // return void and the loop exits after one pass.
    let backed = true;
    while (backed) {
      backed = false;
      channelChoice = await askChannelChoice();
      if (channelChoice !== 'skip' && channelChoice !== 'other') {
        await resolveDisplayName();
      }
      let result: void | typeof BACK_TO_CHANNEL_SELECTION;
      if (channelChoice === 'other') {
        result = await askOtherChannelName();
      } else if (channelChoice === 'skip') {
        p.log.info(
          brandBody(
            wrapForGutter(
              'No messaging app for now. You can add one later (like Telegram, Discord, WhatsApp, Teams, Slack, or iMessage).',
              4,
            ),
          ),
        );
      } else {
        // Every installable choice runs through the SKILL.md-driven flow. The
        // mapping is executable and unit-tested in channels/initial-setup.ts.
        result = await runInitialChannel(channelChoice, displayName!, runChannelSkillWithPreStep);
      }
      if (result === BACK_TO_CHANNEL_SELECTION) backed = true;
    }
    // Any answer to the chooser is a decision. The perk reminder for this
    // question is only for runs that never reached the chooser.
    skip.add('slack-reminder');
  }
  // Deferred wire (Teams): verify passes with zero groups because the
  // platform id only exists after the first DM. Tracked here so the ENDING
  // changes too — the last box must be the one remaining action, not a
  // premature "your assistant is saying hi" (no welcome DM exists yet).
  let wiringPending = false;
  // Verify passed without a Slack job: none, or one a later good Slack run replaced.
  let verifyClearedSlackJob = false;

  if (
    portalEnabled() &&
    !skip.has('slack-reminder') &&
    !(process.env.SLACK_BOT_TOKEN || readEnvKey('SLACK_BOT_TOKEN'))?.trim()
  ) {
    await offerPortalReminder('slack', async () => {
      const result = await runChannelSkillWithPreStep('slack', await resolveDisplayName(), { browserConsent: true });
      if (result !== BACK_TO_CHANNEL_SELECTION) channelChoice = 'slack';
    });
    skip.add('slack-reminder');
  }
  // Keep the chosen agent through the later Slack offer as well. A later run
  // derives connect choices from current wirings instead of inheriting this id.
  delete process.env.NANOCLAW_TEMPLATE_AGENT_ID;
  if (!skip.has('verify')) {
    const res = await runQuietStep('verify', {
      running: 'Making sure everything works together…',
      done: 'NanoClaw is running.',
      failed: 'A few things still need your attention.',
    });
    if (!res.ok) {
      const notes: string[] = [];
      if (res.terminal?.fields.CREDENTIALS !== 'configured') {
        notes.push("• Your Claude account isn't connected. Re-run setup and try again.");
      }
      const service = res.terminal?.fields.SERVICE;
      if (service === 'running_other_checkout') {
        const label = getLaunchdLabel();
        notes.push(
          wrapForGutter(
            [
              '• Your NanoClaw service is running from a different folder on this machine.',
              '  Point it at this checkout with:',
              `    launchctl bootout gui/$(id -u)/${label}`,
              `    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${label}.plist`,
            ].join('\n'),
            6,
          ),
        );
      }
      const slackInstall = res.terminal?.fields.SLACK_INSTALL;
      const slackReason = res.terminal?.fields.SLACK_INSTALL_REASON;
      if (slackInstall === 'failed') {
        notes.push(
          `• Slack installation needs attention${slackReason ? ` (${slackReason})` : ''}. Check its progress in the portal, then resume with \`pnpm exec tsx setup/portal.ts --stage slack\`.`,
        );
      } else if (slackInstall === 'expired') {
        notes.push('• Slack approval expired. Review the existing app in the portal before restarting Slack setup.');
      } else if (
        !res.terminal?.fields.CONFIGURED_CHANNELS &&
        !['awaiting_approval', 'installing'].includes(slackInstall ?? '')
      ) {
        notes.push(
          '• Want to chat from your phone? Add a messaging app with `/add-telegram`, `/add-slack`, or `/add-discord`.',
        );
      }
      if (notes.length > 0) {
        note(notes.join('\n'), "What's left");
      }
      // "What's left" is a soft failure — we don't abort like fail(), but the
      // user is still stuck and a fix is exactly what claude-assist is for.
      const summary = notes
        .map((n) => n.replace(/^•\s*/, '').split('\n')[0].trim())
        .filter(Boolean)
        .join(' · ');
      phEmit('setup_incomplete', {
        unresolved_count: notes.length,
        service_running: res.terminal?.fields.SERVICE === 'running',
        has_credentials: res.terminal?.fields.CREDENTIALS === 'configured',
      });
      await offerClaudeOnFailure({
        stepName: 'verify',
        msg: summary || 'Verification completed with unresolved issues.',
        hint: `Terminal block: ${JSON.stringify(res.terminal?.fields ?? {})}`,
        rawLogPath: res.rawLog,
      });
      p.outro(k.yellow('Almost there. A few things still need your attention.'));
      return;
    }
    wiringPending = res.terminal?.fields.WIRING === 'pending_first_dm';
    verifyClearedSlackJob = !res.terminal?.fields.SLACK_INSTALL;
  }

  if (!readEnvKey('NANOCLAW_UPDATE_CHANNEL')) {
    p.log.message(
      brandBody(
        dimWrap(
          'Updates follow releases. To follow main instead: pnpm exec tsx scripts/update-nanoclaw.ts set-channel --channel edge',
          4,
        ),
      ),
    );
  }

  const rows: [string, string][] = [
    ['Chat in the terminal:', 'pnpm run chat hi'],
    ["See what's happening:", 'tail -f logs/nanoclaw.log'],
    ['Open Claude Code:', 'claude'],
  ];
  const labelWidth = Math.max(...rows.map(([l]) => l.length));
  const nextSteps = rows.map(([l, c]) => `${k.cyan(l.padEnd(labelWidth))}  ${c}`).join('\n');
  note(nextSteps, 'Try these');

  // Always-on warning goes before the "check your DMs" directive so the
  // caveat doesn't land after the user's already looked away at their phone.
  note(
    wrapForGutter(
      "NanoClaw runs on this machine. It's only reachable while this computer is on and connected to the internet. For always-on availability, run it on a cloud VM — or keep this machine awake.",
      6,
    ),
    'Heads up',
  );

  const slackJob = await readSlackJob();
  const slackStatus = verifyClearedSlackJob ? undefined : slackJobStatus(slackJob);
  if (slackStatus === 'failed' || slackStatus === 'expired') {
    const reason = slackJobFailure(slackJob);
    note(
      slackStatus === 'expired'
        ? 'Slack approval expired. Review the existing app in the portal before restarting Slack setup.'
        : `Slack installation needs attention${reason ? ` (${reason})` : ''}. Check its progress in the portal, then resume with \`pnpm exec tsx setup/portal.ts --stage slack\`.`,
      'Slack setup',
    );
    p.outro(k.yellow('NanoClaw is running. Slack needs attention.'));
    return;
  }

  setupLog.complete(Date.now() - RUN_START);
  phEmit('setup_completed', { duration_ms: Date.now() - RUN_START });

  const dmTarget = channelDmLabel(channelChoice);
  if (slackStatus === 'awaiting_approval' || slackStatus === 'installing') {
    note(
      'Slack is finishing in the background. Once approval and installation finish, your agent will DM you in Slack. Keep this machine online; no return to the terminal is needed while the background job is running. Follow progress in the portal.',
      'Slack setup',
    );
    p.outro(k.green('NanoClaw is ready. Slack will connect when installation finishes.'));
  } else if (wiringPending) {
    // No welcome DM exists yet — the one remaining action is the last thing
    // on screen, in the same bright framed style as the "go say hi" banner.
    note(
      `${brandBold('→')} ${k.bold(`Have the person you want wired DM the bot once in ${dmTarget ?? 'your chat app'} ("hi" works).`)}\nNanoClaw registers their identity and chat from that first message; then run /init-first-agent with your coding agent and pick them.`,
      "What's left",
    );
    p.outro(k.green("You're set — one DM to go."));
  } else if (dmTarget) {
    // Bright framed banner (not dim) — the whole point of the feedback was
    // that the welcome-message signal was too easy to miss. Use p.note so it
    // renders with a visible box, cyan-bold the directive line, and put it
    // as the last thing before outro.
    note(`${brandBold('→')} ${k.bold(`Check your ${dmTarget} — your assistant is saying hi.`)}`, 'Go say hi');
    p.outro(k.green("You're set."));
  } else {
    p.outro(k.green("You're ready! Chat with `pnpm run chat hi`."));
  }
}

// ─── first-chat step ───────────────────────────────────────────────────

/**
 * Round-trip ping against the CLI socket before we ask the user to chat.
 * A first reply waits on the sandbox, the agent runtime and the model, which
 * can take minutes with a local model, so each stage gets its own line and
 * timer, and a long wait asks whether to keep going instead of failing.
 * Returns the outcome so the caller can branch between the chat loop (ok)
 * and a diagnostic note (anything else).
 */
async function confirmAssistantResponds(): Promise<{ outcome: PingOutcome; wait: FirstChatWait }> {
  const start = Date.now();
  const ping = startCliPing(MAX_WAIT_MS);
  const probe = createStageProbe({
    since: start,
    readSession: () => inspectAgentSession(process.cwd(), PING_AGENT_FOLDER),
    heartbeatFile: heartbeatPath,
  });
  const display = new StageDisplay(probe, {}, start);
  display.start();
  void display.tick();
  const tick = setInterval(() => void display.tick(), 1000);

  const { outcome, keptWaiting, skipped } = await waitForFirstReply({
    ping,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ask: async (waitedMs, signal) => {
      display.pause();
      const choice = await askKeepWaiting(display.seenStage, waitedMs, signal);
      // Otherwise the wait is over; the closing lines print without a spinner.
      if (choice === 'wait') display.resume();
      return choice;
    },
  });

  clearInterval(tick);
  await display.idle();
  if (outcome.result === 'ok') display.succeed(FIRST_CHAT_COPY.ready);
  else display.fail(skipped ? skippedWaitCopy(display.seenStage).spinner : pingFailureCopy(outcome).spinner);
  return { outcome, wait: { keptWaiting, skipped, stage: display.seenStage } };
}

async function askKeepWaiting(
  stage: FirstChatStage | undefined,
  waitedMs: number,
  signal: AbortSignal,
): Promise<WaitChoice | undefined> {
  const answer = await brightSelect<WaitChoice>({
    message: keepWaitingQuestion(stage, waitedMs),
    options: [
      {
        value: 'wait',
        label: FIRST_CHAT_COPY.keepWaiting,
        hint: fill(FIRST_CHAT_COPY.keepWaitingHint, { minutes: EXTRA_WAIT_MS / 60_000 }),
      },
      { value: 'skip', label: FIRST_CHAT_COPY.skip, hint: FIRST_CHAT_COPY.skipHint },
    ],
    signal,
    abortedLabel: (outcome) =>
      (outcome as PingOutcome | undefined)?.result === 'ok' ? FIRST_CHAT_COPY.replied : FIRST_CHAT_COPY.waitEnded,
  });
  if (signal.aborted) return undefined;
  const choice = ensureAnswer(answer) as WaitChoice;
  setupLog.userInput('first_chat_wait', choice);
  return choice;
}

/**
 * Chat loop. Each message is piped through `pnpm run chat`, which uses
 * the same Unix-socket path the ping just exercised, so output streams
 * back inline as the agent replies. An empty input ends the loop.
 *
 * The intro note teaches the sandbox mental model — users reported being
 * confused about what the terminal chat *is* (vs the phone channel they'd
 * set up next) and what happens to the agent when they walk away. We
 * explain once, then offer "message or Enter to continue" so the chat is
 * clearly optional.
 */
async function runFirstChat(): Promise<void> {
  note(
    wrapForGutter(
      [
        'Your assistant runs in a sandbox on this machine.',
        'It wakes up when you send a message and goes back to sleep when',
        "you're not talking — so it isn't burning resources in the background.",
        'Its memory and environment persist between conversations.',
      ].join(' '),
      6,
    ),
    'How this works',
  );
  let first = true;
  while (true) {
    const answer = ensureAnswer(
      await p.text({
        message: first
          ? 'Try a quick hello — or press Enter to continue setup'
          : 'Another message? Press Enter to continue setup',
        placeholder: first ? 'e.g. "hi, what can you do?"' : 'press Enter to continue',
      }),
    );
    first = false;
    const text = ((answer as string | undefined) ?? '').trim();
    if (!text) return;
    await sendChatMessage(text);
  }
}

function sendChatMessage(message: string): Promise<void> {
  return new Promise((resolve) => {
    // `pnpm --silent` suppresses the `> nanoclaw@… chat` preamble so the
    // agent's reply reads as a clean block under the prompt. Splitting on
    // whitespace mirrors `pnpm run chat hello world` — chat.ts joins argv
    // with spaces on the far side.
    const child = spawn('pnpm', ['--silent', 'run', 'chat', ...message.split(/\s+/)], {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.on('close', () => resolve());
    child.on('error', () => resolve());
  });
}

// ─── auth step (select → branch) ────────────────────────────────────────

// `pickSavedByPreviousRun`: the .env bridge promoted a pick persisted by a
// PREVIOUS run. That pick is a default to confirm, not a decision to replay:
// the operator may be rerunning precisely to change it. In-process presets
// (--template-path, the Advanced screen, self re-execs, an exported env var)
// keep the silent skip.
async function runTemplateSetup(pickSavedByPreviousRun: boolean, hasRegisteredAgents: boolean): Promise<void> {
  const preset = process.env.NANOCLAW_TEMPLATE_PATH?.trim();
  if (preset) {
    if (listLocalTemplates().some((template) => template.ref === preset)) {
      if (!pickSavedByPreviousRun) {
        applyTemplatePick(preset);
        p.log.success(`Using template "${preset}".`);
        return;
      }
      const resume = ensureAnswer(
        await p.confirm({
          message: `Continue with template "${preset}" from the previous run?`,
          initialValue: true,
        }),
      );
      setupLog.userInput('template_resume', String(resume));
      if (resume) {
        applyTemplatePick(preset);
        p.log.success(`Using template "${preset}".`);
        return;
      }
      clearTemplatePick();
      p.log.info(
        `If that run already stamped an agent from "${preset}", it is kept — pick it again anytime, or wire it later with /init-first-agent.`,
      );
    } else {
      clearTemplatePick();
      p.log.warn(`Template "${preset}" not found under ${TEMPLATES_DIR} — pick one below.`);
      p.log.info(
        `If a previous run already stamped an agent from "${preset}", it is kept — wire it later with /init-first-agent.`,
      );
    }
  }

  for (;;) {
    const source = ensureAnswer(
      await brightSelect<'none' | 'library' | 'local'>({
        message: hasRegisteredAgents
          ? 'Would you like to add or update an agent from a template?'
          : 'How should we create your first agent?',
        options: [
          hasRegisteredAgents
            ? { value: 'none', label: 'No template changes', hint: 'recommended' }
            : { value: 'none', label: 'Fresh agent', hint: 'recommended — shape it by chatting' },
          { value: 'library', label: 'From the NanoClaw template library', hint: 'prebuilt agents' },
          { value: 'local', label: 'From local templates', hint: 'templates/ in this install' },
        ],
        initialValue: 'none',
      }),
    ) as 'none' | 'library' | 'local';
    setupLog.userInput('template_source', source);
    if (source === 'none') return;

    const ref = source === 'library' ? await pickLibraryTemplate() : await pickLocalTemplate();
    if (!ref) continue;
    applyTemplatePick(ref);
    setupLog.userInput('template_ref', ref);
    p.log.success(`Template "${ref}" selected.`);
    return;
  }
}

// listTemplatesFromDir throws the migration error for a pre-plugin layout.
// A stale local templates/ must not abort an otherwise-working install:
// surface the message as a warning and treat the dir as empty.
function listLocalTemplates(): TemplateEntry[] {
  try {
    return listTemplatesFromDir(TEMPLATES_DIR);
  } catch (err) {
    p.log.warn(err instanceof Error ? err.message : String(err));
    return [];
  }
}

// One git clone (git honors HTTPS_PROXY; setup's own fetch does not): the list
// comes from the clone's index.json, and the pick is copied out of the same clone.
async function pickLibraryTemplate(): Promise<string | undefined> {
  const spinner = p.spinner();
  spinner.start('Fetching the template library…');
  let registry: ClonedRegistry | undefined;
  let templates: LibraryTemplate[];
  try {
    registry = await cloneRegistry();
    templates = readTemplateIndex(registry.dir);
  } catch (err) {
    registry?.cleanup();
    spinner.stop('Could not load the template library.');
    const message = err instanceof Error ? err.message : String(err);
    setupLog.step('template-source', 'interactive', 0, { source: 'library', error: message });
    p.log.warn(message);
    return undefined;
  }

  const clone = registry;
  try {
    if (templates.length === 0) {
      spinner.stop('The template library is empty.');
      return undefined;
    }
    spinner.stop(`Found ${templates.length} template${templates.length === 1 ? '' : 's'}.`);
    const ref = await chooseTemplate(templates);
    if (!ref) return undefined;

    if (fs.existsSync(path.join(TEMPLATES_DIR, ref))) {
      if (!listLocalTemplates().some((template) => template.ref === ref)) {
        p.log.warn(`Can't install "${ref}": that path already exists but isn't a valid template.`);
        return undefined;
      }
      p.log.info(`Keeping your existing local copy of "${ref}".`);
      return ref;
    }
    try {
      await ensureTemplateLocal(ref, { clone: async () => ({ ...clone, cleanup: () => {} }) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setupLog.step('template-copy', 'interactive', 0, { ref, error: message });
      p.log.warn(`Couldn't copy "${ref}" into templates/: ${message}`);
      return undefined;
    }
    return ref;
  } finally {
    clone.cleanup();
  }
}

async function pickLocalTemplate(): Promise<string | undefined> {
  const templates = listLocalTemplates().filter((template) => template.ref !== '.');
  if (templates.length === 0) {
    p.log.info(`No local templates in ${TEMPLATES_DIR}.`);
    return undefined;
  }
  return chooseTemplate(templates);
}

const BACK_TO_TEMPLATE_SOURCE = '\0back';

async function chooseTemplate(templates: Array<TemplateEntry & { description?: string }>): Promise<string | undefined> {
  const ref = ensureAnswer(
    await p.autocomplete<string>({
      message: 'Choose a template',
      options: [
        ...templates.map((template) => ({
          value: template.ref,
          label: template.name,
          hint: template.description || (template.ref.includes('/') ? template.ref : undefined),
        })),
        { value: BACK_TO_TEMPLATE_SOURCE, label: '← Back' },
      ],
      maxItems: 5,
      placeholder: 'type to search',
    }),
  ) as string;
  return ref === BACK_TO_TEMPLATE_SOURCE ? undefined : ref;
}

type TemplateAgentOutcome = 'none' | 'channel-target' | 'restamped';
type TemplateSetupOperation = TemplateOperation | { kind: 'connect'; agentGroupId: string };

async function installSelectedTemplateAgent(provider?: string): Promise<TemplateAgentOutcome> {
  const ref = process.env.NANOCLAW_TEMPLATE_PATH?.trim();
  if (!ref) return 'none';
  if (process.env.NANOCLAW_TEMPLATE_AGENT_ID?.trim()) return 'channel-target';

  // Only an explicit operator name overrides the template: the CLI's own
  // fallback chain (--name → the manifest's agentName → the folder leaf) must
  // stay reachable through the wizard, or a template's agentName is dead.
  const presetName = process.env.NANOCLAW_AGENT_NAME?.trim() || undefined;
  const transport = new SocketTransport();
  const runNcl = async (command: string, args: Record<string, unknown>): Promise<unknown> => {
    const response = await transport.sendFrame({ id: randomUUID(), command, args });
    if (!response.ok) throw new Error(response.error.message);
    return response.data;
  };

  const start = Date.now();
  phEmit('step_started', { step: 'template-agent' });
  try {
    const agents = await listTemplateAgents(ref, runNcl);
    const operation = await chooseTemplateOperation(ref, agents);
    if (!operation) {
      clearTemplatePick();
      setupLog.step('template-agent', 'success', Date.now() - start, { ref, cancelled: true });
      phEmit('step_completed', { step: 'template-agent', status: 'success' });
      p.log.info('No template changes made.');
      return 'none';
    }

    if (operation.kind === 'connect') {
      const group = agents.find((agent) => agent.id === operation.agentGroupId);
      if (!group) throw new Error('Selected template agent no longer exists');
      clearTemplatePick();
      process.env.NANOCLAW_TEMPLATE_AGENT_ID = group.id;
      process.env.NANOCLAW_AGENT_NAME = group.name;
      setupLog.step('template-agent', 'success', Date.now() - start, {
        ref,
        agent_group_id: group.id,
        operation: 'connect',
      });
      phEmit('step_completed', { step: 'template-agent', status: 'success' });
      p.log.success(`Ready to connect agent "${group.name}".`);
      return 'channel-target';
    }

    const name =
      operation.kind === 'create' && agents.length > 0 ? await askNewTemplateAgentName(agents, presetName) : presetName;

    p.log.step(
      brandBody(
        operation.kind === 'create' ? `Installing the "${ref}" template…` : `Preparing the "${ref}" template update…`,
      ),
    );
    const result = await installTemplateAgent({
      ref,
      operation,
      name,
      timezone: readEnvKey('TZ') ?? undefined,
      provider,
      runNcl,
      confirmReplace: async (plan) => {
        const resets = plan.changes.filter((c) => c.action !== 'unchanged' && c.action !== 'skip');
        const customized = resets.filter((c) => c.customized).length;
        const hooks = resets.filter((c) => c.surface === 'hook');
        if (hooks.length > 0) {
          const list = hooks.map((c) => `  ${c.action}  ${c.name}`);
          p.log.info(['Hooks, which run by themselves inside the agent:', ...list].join('\n'));
        }
        const replace = ensureAnswer(
          await p.confirm({
            message:
              `Agent "${plan.group.name}" is already stamped from this template. Update it in place? ` +
              `${resets.length} plugin-owned surface${resets.length === 1 ? '' : 's'} will be reset` +
              (customized > 0 ? ` (${customized} with local edits that will be lost)` : '') +
              '. Provider, memory, chats, and wiring are kept.',
            initialValue: customized === 0,
          }),
        );
        setupLog.userInput('template_replace', String(replace));
        return replace;
      },
    });

    if (result.status === 'cancelled') {
      clearTemplatePick();
      setupLog.step('template-agent', 'success', Date.now() - start, {
        ref,
        cancelled: true,
      });
      phEmit('step_completed', { step: 'template-agent', status: 'success' });
      p.log.info('Template update cancelled. The agent was left unchanged.');
      return 'none';
    }

    setupLog.step('template-agent', 'success', Date.now() - start, {
      ref,
      agent_group_id: result.group.id,
    });
    phEmit('step_completed', { step: 'template-agent', status: 'success' });
    if (result.status === 'updated') {
      // Restamping preserves wiring, so it has no deferred channel work and
      // must not make the channel step consume this existing agent as "new".
      clearTemplatePick();
      p.log.success(`Template agent "${result.group.name}" updated in place.`);
      return 'restamped';
    }

    // The id is intentionally one-run-only. A later setup derives unwired
    // agents from ncl and offers an explicit Connect action instead of silently
    // targeting whatever id a previous run left behind.
    clearTemplatePick();
    process.env.NANOCLAW_TEMPLATE_AGENT_ID = result.group.id;
    process.env.NANOCLAW_AGENT_NAME = result.group.name;
    p.log.success(`Template agent "${result.group.name}" created.`);
    if (result.hooks.length > 0) {
      const list = result.hooks.map((hook) => `  ${hook}`);
      p.log.info(['Its hooks run by themselves inside the agent:', ...list].join('\n'));
    }
    for (const notice of result.notices) p.log.warn(notice);
    return 'channel-target';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setupLog.step('template-agent', 'failed', Date.now() - start, { ref, error: message });
    phEmit('step_completed', { step: 'template-agent', status: 'failed' });
    // Warn-and-continue (the ping-skip pattern): a template failure must not
    // abort an otherwise-working install. The pick stays in .env so a rerun
    // retries this template.
    p.log.warn(`Couldn't install the "${ref}" template: ${message}`);
    note(
      [
        wrapForGutter('Setup continues without it; you still get a fresh default agent. To retry the template:', 6),
        '',
        "  1. If the service isn't running:",
        `     macOS:  launchctl kickstart -k gui/$(id -u)/${getLaunchdLabel()}`,
        `     Linux:  systemctl --user restart ${getSystemdUnit()}`,
        '  2. Rerun: bash nanoclaw.sh',
      ].join('\n'),
      'Skipping the template',
    );
    return 'none';
  }
}

async function chooseTemplateOperation(
  ref: string,
  agents: readonly SetupTemplateAgent[],
): Promise<TemplateSetupOperation | undefined> {
  if (agents.length === 0) return { kind: 'create' };

  const options = agents.flatMap((agent) => [
    ...(agent.isWired
      ? []
      : [
          {
            value: { kind: 'connect', agentGroupId: agent.id } as const,
            label: `Connect "${agent.name}" to a channel`,
            hint: `groups/${agent.folder} · not connected`,
          },
        ]),
    {
      value: { kind: 'restamp', agentGroupId: agent.id } as const,
      label: `Update "${agent.name}" in place`,
      hint: `groups/${agent.folder} · keeps provider, memory, chats, and wiring`,
    },
  ]);
  const choice = ensureAnswer(
    await brightSelect<TemplateSetupOperation | { kind: 'cancel' }>({
      message: `The "${ref}" template is already in use. What would you like to do?`,
      options: [
        ...options,
        { value: { kind: 'create' }, label: 'Create another agent' },
        { value: { kind: 'cancel' }, label: 'Cancel' },
      ],
      initialValue: options[0].value,
    }),
  ) as TemplateSetupOperation | { kind: 'cancel' };
  setupLog.userInput(
    'template_operation',
    'agentGroupId' in choice ? `${choice.kind}:${choice.agentGroupId}` : choice.kind,
  );
  return choice.kind === 'cancel' ? undefined : choice;
}

async function askNewTemplateAgentName(agents: readonly AgentGroup[], initialValue?: string): Promise<string> {
  const answer = ensureAnswer(
    await p.text({
      message: 'Name the new agent',
      placeholder: 'e.g. EMEA Sales',
      ...(initialValue ? { initialValue } : {}),
      validate: (value) => validateNewTemplateAgentName(value, agents),
    }),
  );
  const name = (answer as string).trim();
  setupLog.userInput('template_agent_name', name);
  return name;
}

/**
 * Where the sandbox image comes from — build it here, or pull a pre-built one.
 *
 * Asked once, ahead of the container step, and persisted to `.env` *before* the
 * sign-in runs. Both resume paths (fail()'s retry re-exec and
 * maybeReexecUnderSg) rebuild NANOCLAW_SKIP from the steps that completed, and
 * the sign-in is deliberately not a step — so an answer that lived only in this
 * process would be gone by the time the resumed run reached here, and the
 * operator would be asked again after already signing in.
 *
 * Returns having done nothing when the question is already settled, which also
 * covers `NANOCLAW_HARDENED_IMAGE=true` passed in by a packaged flow. A
 * sign-in that fails or runs out settles nothing, so a plain re-run and
 * fail()'s retry of the container step ask again; the sg-docker re-exec comes
 * after the container step and skips this.
 */
/** Resolves to the operator's pick when the question was asked, else undefined. */
async function chooseImageSource(): Promise<ImageSource | undefined> {
  if (imageSourceDecided()) return;

  // The runtime pick happens later (the auth step), so this is the best signal
  // available: an explicit preset, else the persisted install-wide default.
  // Getting it wrong in the permissive direction is caught at that pick.
  const plannedProvider = (
    process.env.NANOCLAW_AGENT_PROVIDER?.trim() ||
    DEFAULT_AGENT_PROVIDER ||
    'claude'
  ).toLowerCase();
  if (providerImagePolicy(plannedProvider) === 'local-required') {
    p.log.info(
      brandBody(
        `Building the sandbox here — the pre-built image is Claude-only, and ${plannedProvider} needs an image of its own.`,
      ),
    );
    return;
  }

  // Nothing to fetch unless this copy ships a pinned image reference. Offering
  // the choice anyway would take an account, a sign-in and a token from someone
  // whose install then has no image to pull — so don't ask a question whose
  // good answer cannot be honoured.
  if (!readAgentImagePin()) return;
  if (portalEnabled()) {
    await runImagePortal();
    return;
  }

  p.log.message(
    brandBody(
      dimWrap(
        "Your assistant's sandbox contains a browser and a language runtime — Chromium, Node, Bun and a handful of tools. Isolation keeps a misbehaving agent away from your machine, but it does nothing about known vulnerabilities in that software itself.",
        4,
      ),
    ),
  );
  p.log.message(
    brandBody(
      dimWrap(
        'Our partner Echo (echo.ai) rebuilds those components from scratch with only the essentials and patches what remains, which takes the known-vulnerability count from thousands to near zero. Building here instead gives you the same software, straight from its public base image.',
        4,
      ),
    ),
  );
  p.log.message(
    brandBody(
      dimWrap(
        'Fetching it means authenticating with NanoClaw: we record your email address and that you fetched an image, nothing else. Building sends nothing at all.',
        4,
      ),
    ),
  );

  const choice = ensureAnswer(
    await brightSelect<ImageSource>({
      message: "Where should your assistant's sandbox image come from?",
      options: [
        {
          value: 'hardened',
          label: 'Fetch the hardened image, built by Echo',
          hint: 'recommended — patched components; needs authentication',
        },
        {
          value: 'local',
          label: 'Build it here',
          hint: 'no account, nothing recorded; takes 3-10 min',
        },
      ],
      initialValue: 'hardened',
    }),
  ) as ImageSource;
  setupLog.userInput('image_source', choice);
  phEmit('image_source_chosen', { source: choice });

  writeImageSource(choice);
  if (choice === 'local') return choice;

  if (!loginScriptAvailable()) {
    p.log.warn(brandBody(`This copy of NanoClaw has no ${REGISTRY_LOGIN_SCRIPT} — building the sandbox here instead.`));
    writeImageSource('local');
    return;
  }

  p.log.step(brandBody('Authenticating with NanoClaw…'));
  console.log(k.dim('   (a code appears below; finish in your browser)'));
  console.log();
  const start = Date.now();
  const code = await runInheritScript('bash', [REGISTRY_LOGIN_SCRIPT]);
  const durationMs = Date.now() - start;
  console.log();

  if (code !== 0) {
    // Falling back rather than aborting: a local build is a complete, supported
    // install, and stranding someone at the first step because a device flow
    // timed out would be a worse trade than the patch currency they lose.
    // The script exits 2 for a deliberate skip, which is not a failure and
    // should not read as one in the log.
    const skipped = code === LOGIN_EXIT_SKIPPED;
    setupLog.step('registry-login', skipped ? 'skipped' : 'failed', durationMs, { EXIT_CODE: code });
    phEmit('registry_login_declined', { exit_code: code, skipped });
    writeImageSource('local');
    p.log.warn(
      brandBody(
        skipped
          ? 'Not authenticated — building the sandbox here instead.'
          : "Authentication didn't finish — building the sandbox here instead.",
      ),
    );
    p.log.message(k.dim(`Re-run setup to try again, or check with \`${REGISTRY_STEP} -- --status\`.`));
    return;
  }

  setupLog.step('registry-login', 'interactive', durationMs, {});
  p.log.success(brandBody("Authenticated. Your assistant's sandbox will be fetched, not built."));
}

async function askAgentProviderChoice(): Promise<string> {
  const installed = listSetupProviders();
  const installedNames = new Set(installed.map((entry) => entry.value));
  const available = listInstallableProviderDescriptors().filter((prov) => !installedNames.has(prov.value));
  // On a pinned install every non-Claude runtime forces a local rebuild — the
  // image bakes /app/node_modules and the CLI manifest, and each changes one.
  // Say so on the option rather than only at the confirm two steps later, so
  // the cost is visible while the choice is still being made. Shown only when
  // this install pulls; on a local-build install it is not a trade-off.
  const pinned = readImageSource() === 'hardened';
  const note = (value: string, hint: string): string =>
    pinned && providerImagePolicy(value) === 'local-required'
      ? `${hint} — ⚠ not in the pre-built image; needs a local build`
      : hint;

  const options = [
    ...installed.map(({ value, label, hint }) => ({ value, label, hint: note(value, hint) })),
    ...available.map((prov) => ({
      value: prov.value,
      label: prov.label,
      hint: note(prov.value, `${prov.hint} — installs now`),
    })),
  ];
  // Only an explicit preset skips the picker (packaged flows). Every
  // interactive install — fresh or re-run — is asked, so a non-Claude runtime
  // is discoverable rather than something only a re-run with env vars reaches.
  const preset = process.env.NANOCLAW_AGENT_PROVIDER?.trim().toLowerCase();
  if (preset) {
    if (!options.some((option) => option.value === preset)) {
      throw new Error(`NANOCLAW_AGENT_PROVIDER=${preset} is not available in this NanoClaw install`);
    }
    setupLog.userInput('agent_provider', preset);
    phEmit('agent_provider_chosen', { provider: preset, preset: true });
    return preset;
  }
  // The pick is persisted as the instance default (DEFAULT_AGENT_PROVIDER), so
  // pre-select the current default — a re-run Enter-through then preserves it
  // instead of silently resetting it to claude. Fall back to claude if the
  // persisted default isn't an offered option (e.g. its provider was removed).
  const currentDefault = options.some((o) => o.value === DEFAULT_AGENT_PROVIDER) ? DEFAULT_AGENT_PROVIDER : 'claude';
  const choice = ensureAnswer(
    await brightSelect<string>({
      message: 'Which agent runtime should power your assistant?',
      options,
      initialValue: currentDefault,
    }),
  ) as string;
  setupLog.userInput('agent_provider', choice);
  phEmit('agent_provider_chosen', { provider: choice });
  return choice;
}

// ─── timezone step ─────────────────────────────────────────────────────

/**
 * Auto-detect TZ, confirm with the user when it comes back as UTC (a
 * common sign we're on a VPS that wasn't localised), and persist through
 * the usual `--step timezone -- --tz <zone>` path. Free-text answers get
 * a headless `claude -p` pass to resolve them to a real IANA zone.
 */
async function runTimezoneStep(): Promise<void> {
  const res = await runQuietStep('timezone', {
    running: 'Checking your timezone…',
    done: 'Timezone set.',
  });
  if (!res.ok && res.terminal?.fields.NEEDS_USER_INPUT !== 'true') {
    await fail('timezone', "Couldn't determine your timezone.");
  }

  const fields = res.terminal?.fields ?? {};
  const resolvedTz = fields.RESOLVED_TZ;
  const needsInput = fields.NEEDS_USER_INPUT === 'true';
  const isUtc = resolvedTz === 'UTC' || resolvedTz === 'Etc/UTC' || resolvedTz === 'Universal';

  // Three branches:
  //   - no TZ detected: ask where they are (or leave as UTC)
  //   - detected UTC: confirm (likely VPS, but worth checking)
  //   - detected specific zone: confirm explicitly rather than silently
  //     persisting — users shouldn't be surprised the agent "already knew"
  //     their timezone from system settings they didn't think about.
  if (!needsInput && !isUtc && resolvedTz && resolvedTz !== 'none') {
    const confirmed = ensureAnswer(
      await p.confirm({
        message: `I detected ${resolvedTz} from your computer settings. Is that right?`,
        initialValue: true,
      }),
    );
    setupLog.userInput('timezone_confirm_detected', String(confirmed));
    if (confirmed) return;
  }

  const message = needsInput
    ? "Your system didn't expose a timezone. Which one are you in?"
    : !isUtc
      ? 'Where are you, then?'
      : 'Your system reports UTC as the timezone. Is that right, or are you somewhere else?';

  // For the non-UTC "detected-but-wrong" branch we skip the select and jump
  // straight to the free-text prompt — the user already said "not that".
  let choice: 'keep' | 'answer' = 'answer';
  if (needsInput || isUtc) {
    choice = ensureAnswer(
      await brightSelect({
        message,
        options: needsInput
          ? [
              { value: 'answer', label: "I'll tell you where I am" },
              { value: 'keep', label: 'Leave it as UTC' },
            ]
          : [
              { value: 'keep', label: 'Keep UTC', hint: 'remote server / happy with UTC' },
              { value: 'answer', label: "I'm somewhere else" },
            ],
      }),
    ) as 'keep' | 'answer';
    setupLog.userInput('timezone_choice', choice);
  }

  if (choice === 'keep') return;

  const answer = ensureAnswer(
    await p.text({
      message: 'Where are you? (city, region, or IANA zone)',
      placeholder: 'e.g. New York, London, Asia/Tokyo',
      validate: (v) => (v && v.trim() ? undefined : 'Required'),
    }),
  );
  const raw = (answer as string).trim();
  setupLog.userInput('timezone_input', raw);

  let tz: string | null = isValidTimezone(raw) ? raw : null;
  if (!tz) {
    if (claudeCliAvailable()) {
      tz = await resolveTimezoneViaClaude(raw);
    } else {
      p.log.warn(
        brandBody(
          wrapForGutter(
            "That's not a standard IANA zone and I can't call Claude to interpret it here — try again with a zone like `America/New_York` or `Europe/London`.",
            4,
          ),
        ),
      );
    }
  }

  if (!tz) {
    // One retry with a direct-IANA ask; if that fails too, leave the
    // previously-detected value in .env and move on rather than looping.
    const retryAnswer = ensureAnswer(
      await p.text({
        message: 'Enter an IANA timezone string',
        placeholder: 'e.g. America/New_York',
        validate: (v) => {
          const s = (v ?? '').trim();
          if (!s) return 'Required';
          if (!isValidTimezone(s)) return 'Not a valid IANA zone';
          return undefined;
        },
      }),
    );
    tz = (retryAnswer as string).trim();
    setupLog.userInput('timezone_retry', tz);
  }

  const persist = await runQuietStep(
    'timezone',
    {
      running: `Saving timezone ${tz}…`,
      done: `Timezone set to ${tz}.`,
    },
    ['--tz', tz],
  );
  if (!persist.ok) {
    await fail('timezone', `Couldn't save timezone ${tz}.`);
  }
}

// ─── prompts owned by the sequencer ────────────────────────────────────

async function askDisplayName(fallback: string): Promise<string> {
  const answer = ensureAnswer(
    await p.text({
      message: `What should your assistant call ${accentGreen('you')}?`,
      placeholder: fallback,
      defaultValue: fallback,
    }),
  );
  const value = (answer as string).trim() || fallback;
  setupLog.userInput('display_name', value);
  return value;
}

async function askChannelChoice(): Promise<ChannelChoice> {
  const choice = ensureAnswer(
    await brightSelect<ChannelChoice>({
      message: 'Want to chat with your assistant from your phone?',
      options: initialChannelOptions(),
    }),
  );
  setupLog.userInput('channel_choice', String(choice));
  phEmit('channel_chosen', { channel: String(choice) });
  return choice;
}

async function askOtherChannelName(): Promise<void | typeof BACK_TO_CHANNEL_SELECTION> {
  const action = ensureAnswer(
    await brightSelect<'type' | 'back'>({
      message: 'Which channel would you like to install?',
      options: [
        {
          value: 'type',
          label: 'Type the channel name',
          hint: 'e.g. matrix, github, linear, webex',
        },
        { value: 'back', label: '← Back to channel selection' },
      ],
      initialValue: 'type',
    }),
  );
  if (action === 'back') return BACK_TO_CHANNEL_SELECTION;

  const answer = ensureAnswer(
    await p.text({
      message: 'Channel name',
      placeholder: 'e.g. matrix, github, linear, webex',
    }),
  );
  const name = (answer as string)
    .trim()
    .toLowerCase()
    .replace(/^\/?(add-)?/, '');
  setupLog.userInput('other_channel', name);
  phEmit('channel_other_named', { channel: name });
  p.log.info(
    brandBody(
      wrapForGutter(
        `No bash installer for ${k.bold(name)} — open Claude Code after setup and run ${k.bold(`/add-${name}`)} to install it.`,
        4,
      ),
    ),
  );
}

// ─── interactive / env helpers ─────────────────────────────────────────

function ensureLocalBinOnPath(): void {
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const current = process.env.PATH ?? '';
  const segments = current.split(path.delimiter).filter(Boolean);
  if (segments.includes(localBin)) return;
  process.env.PATH = current ? `${localBin}${path.delimiter}${current}` : localBin;
}

function maybeReexecUnderSg(): void {
  if (process.env.NANOCLAW_REEXEC_SG === '1') return;
  if (process.platform !== 'linux') return;
  const info = spawnSync('docker', ['info'], { encoding: 'utf-8' });
  if (info.status === 0) return;
  const err = `${info.stderr ?? ''}\n${info.stdout ?? ''}`;
  if (!/permission denied/i.test(err)) return;
  if (spawnSync('which', ['sg'], { stdio: 'ignore' }).status !== 0) return;

  p.log.warn(brandBody('Docker socket not accessible in current group. Re-executing under `sg docker`.'));
  const existingSkip = (process.env.NANOCLAW_SKIP ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const skipList = [...new Set([...existingSkip, ...setupLog.completedStepNames()])].join(',');
  const res = spawnSync('sg', ['docker', '-c', 'pnpm run setup:auto'], {
    stdio: 'inherit',
    env: { ...process.env, NANOCLAW_REEXEC_SG: '1', ...(skipList ? { NANOCLAW_SKIP: skipList } : {}) },
  });
  process.exit(res.status ?? 1);
}

// ─── intro + progression-log init ──────────────────────────────────────

function printIntro(): void {
  const isReexec = process.env.NANOCLAW_REEXEC_SG === '1';
  const wordmark = `${k.bold('Nano')}${brandBold('Claw')}`;

  if (isReexec) {
    p.intro(`${brandChip(' Welcome ')}  ${wordmark}  ${k.dim('· picking up where we left off')}`);
    return;
  }

  // bash already printed the wordmark above us; the clack intro carries the
  // welcome framing alone so the two don't double up. Standalone runs of
  // setup:auto still see this as the first line — fine without the wordmark
  // since the line itself signals the start of the flow.
  p.intro("Let's get you set up.");
}

/**
 * Bootstrap (nanoclaw.sh) normally initializes logs/setup.log and writes
 * the bootstrap entry before we even boot. If someone runs `pnpm run
 * setup:auto` directly, start a fresh progression log here so we don't
 * append to a stale one from a previous run.
 */
function initProgressionLog(): void {
  if (process.env.NANOCLAW_BOOTSTRAPPED === '1') return;
  let commit = '';
  try {
    commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf-8',
    }).stdout.trim();
  } catch {
    // git not available or not a repo — skip
  }
  let branch = '';
  try {
    branch = spawnSync('git', ['branch', '--show-current'], {
      encoding: 'utf-8',
    }).stdout.trim();
  } catch {
    // skip
  }
  setupLog.reset({
    invocation: 'setup:auto (standalone)',
    user: process.env.USER ?? 'unknown',
    cwd: process.cwd(),
    branch: branch || 'unknown',
    commit: commit || 'unknown',
  });
}

withSetupLock(async () => {
  await launchSlackJob();
  await main();
}).catch((err) => {
  p.log.error(err instanceof Error ? err.message : String(err));
  p.cancel('Setup aborted.');
  process.exit(1);
});
