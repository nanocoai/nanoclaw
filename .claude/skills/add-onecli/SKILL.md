---
name: add-onecli
description: Install or refresh OneCLI as NanoClaw's gateway provider. Use when setup selects OneCLI, an existing OneCLI-backed install is migrated to the gateway seam, or its runtime, approval bridge, setup, and agent guidance must be restored from the in-tree package.
---

# Add OneCLI gateway

This skill owns the full OneCLI integration. NanoClaw core supplies the generic gateway seam and existing skill engine.

## Install the provider payload

Copy the package's native adapter, tests, and agent guidance into their normal NanoClaw paths. NanoClaw core owns the approval workflow.

```nc:copy
payload/src/gateway-providers/onecli-files.ts -> src/gateway-providers/onecli-files.ts
payload/src/gateway-providers/onecli-files.test.ts -> src/gateway-providers/onecli-files.test.ts
payload/src/gateway-providers/onecli-chatgpt-stub.ts -> src/gateway-providers/onecli-chatgpt-stub.ts
payload/src/gateway-providers/onecli-chatgpt-stub.test.ts -> src/gateway-providers/onecli-chatgpt-stub.test.ts
payload/src/gateway-providers/onecli.ts -> src/gateway-providers/onecli.ts
payload/src/gateway-providers/onecli-provider-credentials.ts -> src/gateway-providers/onecli-provider-credentials.ts
payload/src/gateway-providers/onecli-provider-credentials.test.ts -> src/gateway-providers/onecli-provider-credentials.test.ts
payload/src/gateway-providers/onecli-sessions.ts -> src/gateway-providers/onecli-sessions.ts
payload/src/gateway-providers/onecli-sessions.test.ts -> src/gateway-providers/onecli-sessions.test.ts
payload/src/gateway-providers/onecli.test.ts -> src/gateway-providers/onecli.test.ts
payload/src/gateway-providers/onecli-install.test.ts -> src/gateway-providers/onecli-install.test.ts
payload/container/skills/onecli-gateway/SKILL.md -> container/skills/onecli-gateway/SKILL.md
payload/container/skills/onecli-gateway/instructions.md -> container/skills/onecli-gateway/instructions.md
payload/docs/onecli-upgrades.md -> docs/onecli-upgrades.md
```

## Register once

The provider file makes the only product registration call. It translates OneCLI sessions and native approval events into the generic contract.

```nc:append to:src/gateway-providers/installed.ts
import './onecli.js';
```

## Install the pinned SDK

```nc:dep manager:pnpm
@onecli-sh/sdk@4.6.0
```

## Configure the gateway

The setup script safely reuses a healthy existing installation, installs the pinned local gateway when absent, or uses `NANOCLAW_ONECLI_API_HOST` and `NANOCLAW_ONECLI_API_TOKEN` for a remote gateway.

This integration supports the gateway version pinned in `.claude/skills/add-onecli/versions.json` (`onecli-gateway`, today 3.3.1; not the `versions.json` at the project root) and later 3.x releases. It uses agent sessions and vaults, which OneCLI added in 3.0; setup stops on OneCLI 1.x or 2.x with `gateway_upgrade_required`: follow [Upgrading the OneCLI gateway](payload/docs/onecli-upgrades.md) to move it to the pin. The CLI (`onecli-cli`) and SDK (`onecli-sdk`) have their own pins.

Setup gives this install its own OneCLI key (Manage and Approve) and vault, and writes `ONECLI_URL` (the API, port 10256), `ONECLI_API_KEY`, `ONECLI_VAULT_ID` and `ONECLI_CONSOLE_URL` to `.env`. On a OneCLI with nobody in it, it makes the dashboard's owner account and keeps its sign-in in `data/onecli/console-login.json` (0600): show the user `CONSOLE_LOGIN_HINT`. On a OneCLI that already has an owner, it stops with `onecli_owner_exists`: the user makes a key with Manage and Approve in the dashboard, and setup runs again with `NANOCLAW_ONECLI_API_TOKEN=<key>`.

```nc:run effect:external
pnpm exec tsx .claude/skills/add-onecli/scripts/setup.ts
```

## Provider credentials

Provider skills such as `/add-opencode` store model credentials here through the
gateway seam. An agent group's OneCLI agent session holds only the services granted to it.
NanoClaw records the id of each model credential its provider setup saves (setup's
Claude key, `/add-codex`, `/add-opencode`, `/add-cursor`) in `data/onecli/provider-credentials.json`,
by provider. On every spawn it grants the recorded credentials for the provider
the group runs, if the group's session does not hold them yet; this also covers a new group,
a group that switched provider, and a login saved after the group existed. For
an install that saved credentials before ids were recorded, the first spawn per
provider also adopts, once, the secrets NanoClaw's setup saves, by name
(`Anthropic`, `Codex`, `OpenCode …`, `Cursor`). After that only recorded ids count: a
re-run of the provider's login records a credential it finds or saves.

Every other secret and every app connection is opt-in: the skill that adds it
grants it to the groups you choose, and new groups do not get it. To grant one
by hand: `pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts add <service-id-or-name> --group <agent-group-id>`
(`grant.ts list` shows the groups, their sessions and what each holds). Granting adds
one service and leaves the group's other grants alone; `remove` takes it away, and
`set` gives it to exactly the groups named. NanoClaw keeps the grants in
`data/onecli/sessions.json`, so a group's next session starts with them again.
Do not put a key in `.env`, command arguments, or the container environment.

- Only a selected OneCLI adapter uses `ONECLI_URL`, `ONECLI_API_KEY` and `ONECLI_VAULT_ID`.
- The gateway refuses private, loopback and link-local destinations (a model
  server on this host, for example) unless `GATEWAY_ALLOW_PRIVATE_DESTINATIONS`
  in `~/.onecli/.env` lists them.
- Moving an API key to another exact host keeps its stored value, so a blank
  answer at the key prompt completes the move after confirmation.
- Existing OneCLI credential names and formats remain compatible.
- Unattended ChatGPT token refresh is not yet verified on the pinned gateway;
  see [ChatGPT OAuth refresh](references/chatgpt-oauth-refresh.md) for the
  manual reauthentication path.

## Approvals and access

What agents may do with a service is set on the service, in the vault, for every
session that holds it: Allow, Ask (the gateway holds each call, and NanoClaw
sends the approval card to the group's chat) or Never. An app's tools each have
their own level. A key NanoClaw saves starts at Allow. Set levels on the
service's page in the OneCLI dashboard, or with:

```bash
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts level <service>             # read, with the app's tools
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts level <service> ask
pnpm exec tsx .claude/skills/add-onecli/scripts/grant.ts level <service> allow --tool <tool>=ask
```

NanoClaw answers held calls from its own groups' sessions only; a held call of
any other session is answered in the dashboard. A key or app saved through the
link an agent shows after `no_service` is in the vault but in no group's
session: the retry fails with `not_in_session` until you grant it.

## Validate

```nc:run effect:build
pnpm run build
```

```nc:run effect:test
pnpm exec vitest run src/gateway-providers/onecli-files.test.ts src/gateway-providers/onecli-chatgpt-stub.test.ts src/gateway-providers/onecli-install.test.ts src/gateway-providers/onecli-provider-credentials.test.ts src/gateway-providers/onecli-sessions.test.ts src/gateway-providers/onecli.test.ts src/gateway-providers/gateway-provider-registry.test.ts src/gateway-approval-coordinator.test.ts
```

The setup consumer writes `NANOCLAW_GATEWAY_PROVIDER=onecli` only after every directive above succeeds. Claude authentication is then completed through `scripts/auth.ts`; credentials never enter an agent container.

During an atomic NanoClaw upgrade, `scripts/detect.ts` identifies an older implicit OneCLI installation so the generic updater can preserve that choice before the service restarts.
