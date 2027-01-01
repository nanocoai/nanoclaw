# Agent Templates

A **template** is a reusable directory you stamp into a working agent group: it
carries the agent's standing instructions, its MCP tool servers, its skills,
its hooks, and optional recurring tasks, but **no secrets and no provider**. Point `ncl`
or the setup wizard at one and you get a configured agent in seconds; you
choose the runtime/provider separately.

Templates use the vendor-neutral
[Agent Plugins](https://agent-plugins.org) directory format, version 1.0.0 or
1.1.0. The portable surface (skills, `mcp.json`, `hooks.json`) follows the spec;
everything NanoClaw-specific (persona, extra context, tasks, display name)
rides in the spec's extension mechanism under the `ai.nanoco.nanoclaw`
namespace. Two consequences:

- **A NanoClaw template is a conformant plugin.** Dropped into another
  spec-compatible client (Codex, Cursor, VS Code, ...), its skills and MCP
  servers load; the NanoClaw extras are ignored by rule.
- **A conformant third-party plugin is a stampable template.** Only
  `plugin.json` is required, so a persona-less native plugin stamps as a new
  agent group with its skills and MCP servers; the NanoClaw-only slots stay
  empty and the group is named after the folder.

Templates are purely additive and require no DB migration. **Templates
are stamped only from a local directory**: `templates/` at the
project root by default (only its README is committed; everything else there
is gitignored), or whatever
`NANOCLAW_TEMPLATES_DIR` points at (a local path only). The public registry
([`nanocoai/nanoclaw-templates`](https://github.com/nanocoai/nanoclaw-templates))
is a copy source: setup and an agent's `create_agent` can fetch a chosen
template into that local directory, or you can populate it yourself.

> **Migrating from the pre-plugin layout?** The old format (a bare
> `context/instructions.md` marker, `.mcp.json`) is no longer read; stamping
> one fails with a migration error. Re-fetch the template from the registry,
> or convert it: add `plugin.json`, rename `.mcp.json` to `mcp.json` (spec
> `$schema` + a declared `type` per server), and move `context/` and `tasks/`
> under `ai.nanoco.nanoclaw/`.

## Using a template

**During installation or later:** run `bash nanoclaw.sh`. Before the sandbox
build, setup offers a fresh agent, the public template library, or templates
already in your local `templates/` directory. On an existing install, the first
option becomes **No template changes**. A library choice is copied locally
first, then setup stamps through the same `ncl groups create --template`
command used below.

When the chosen template is already in use, setup offers **Update** for each
matching agent, **Connect** for each agent that has no channel wiring, **Create
another agent**, and **Cancel**. Each option shows the agent's unique
`groups/<folder>` path. Choosing **Create another agent** then asks for a new,
unique display name; update and connect never ask for a new name.

A new agent is created even when channel setup is skipped. Its id is not saved
as an implicit target for a future setup run: wire it manually with `ncl`, or
select the template later and explicitly choose **Connect**. If it was already
wired manually, setup reads that wiring from `ncl` and no longer offers it as
unconnected. Restamping keeps the existing agent's provider, memory, chats,
and wiring, and does not enter channel setup.

For an in-place update, setup shows the dry-run plan — how many plugin-owned
surfaces reset, and how many carry local edits that would be lost — and asks
before applying. **Yes** updates and restarts that agent. **No** leaves it
untouched and continues setup without a template operation.

Advanced setup can preset a local ref with **Agent template**. The same setting
is available as `--template-path sales/sdr` or
`NANOCLAW_TEMPLATE_PATH=sales/sdr`.

**Anytime, via the CLI:**

```bash
ncl groups create --template sales/sdr --name "SDR Agent"
```

This stamps the group but does **not** wire it to a channel. Run
`/manage-channels` (or `ncl wirings create`) afterward, exactly as for a
hand-built group.

If the plugin has hooks, the create response lists them under `templateHooks`,
one line per hook: they are scripts that will run by themselves in the agent's
container (see [Hooks](#hooks)).

If the reader skipped or ignored anything (a non-conforming skill, an
unsupported MCP transport, an unknown manifest field), the create response
carries a `templateReport` listing each item by name — components are never
silently stripped.

**From chat:** ask an agent for one ("I need an SDR agent"). The agent lists
what exists with `ncl templates list` (this machine, no network) or
`ncl templates list --registry` (the public library's index), offers a match,
and once you pick it calls `create_agent({ name, template: "sales/sdr" })`.

- A template not yet on this machine is fetched into the templates directory
  first; a local copy always wins and is never overwritten.
- `create_agent` keeps its usual approval rule: a trusted (`cli_scope: global`)
  agent creates directly, any other agent's request waits for an admin. The
  approval card names the template and whether approving downloads it, and the
  approval covers only that template.
- Nothing is downloaded before approval, and a failed download creates nothing.
- The new agent runs on its creator's provider and is wired to it like any
  agent made with `create_agent`. In Slack it also gets its own bot, as usual.

### The template ref

`--template <ref>` is a path **relative to the local templates directory**
(`templates/` by default, or `NANOCLAW_TEMPLATES_DIR`). Refs are multi-segment,
e.g. `sales/sdr` → `templates/sales/sdr`. The plugin root is the leaf folder;
its manifest `name` is just `sdr`.

For safety the ref must stay inside the templates directory: absolute paths, a
leading `~`, and `../` escapes are rejected. There is no `--source` and no git
URL, and `ncl groups create --template` never fetches. Populate `templates/`
first by hand or with setup's library picker, then stamp.

`NANOCLAW_TEMPLATES_DIR` may point the library at another **local** directory; it
is never a URL and never changes at runtime.

## What's in a template

The full authoring reference lives in the
[templates repo README](https://github.com/nanocoai/nanoclaw-templates#anatomy-of-a-template).
The short version: only `plugin.json` is required; everything else is optional
and defaults sensibly:

```
<template>/
├── plugin.json                  # REQUIRED: Agent Plugins manifest ($schema + name; the discovery marker)
├── mcp.json                     # optional: stdio or streamable-http MCP servers, NO secrets
├── hooks.json                   # optional: scripts that run when a message arrives, around tool calls, ...
├── skills/<name>/               # optional: one folder per skill (SKILL.md + any references/), copied whole
├── ai.nanoco.nanoclaw/          # optional: the NanoClaw extension dir (spec §8.2)
│   ├── context/
│   │   ├── instructions.md      # the agent's standing persona
│   │   └── additional_context/  # extra .md files, referenced from instructions.md by relative path
│   │       └── *.md
│   └── tasks/*.md               # recurring tasks, created paused
└── README.md                    # recommended: per-template docs
```

| Path                                                  | Loaded as                                                                                                    | Required |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------- |
| `plugin.json`                                          | Plugin identity: exact 1.0.0 or 1.1.0 `$schema`, spec-valid `name`, optional metadata and `extensions`      | **Yes**  |
| `skills/<name>/`                                       | A skill, auto-triggered by its `description` (SKILL.md frontmatter needs `name` + `description`)            | No       |
| `mcp.json` → `mcpServers`                              | MCP tool servers (validated, then written to container config)                                               | No       |
| `hooks.json` (1.1.0)                                   | Scripts run at five moments of the agent's work (see [Hooks](#hooks))                                       | No       |
| `ai.nanoco.nanoclaw/context/instructions.md`           | The agent's persona, prepended to its `CLAUDE.md`/`AGENTS.md` every spawn (system-prompt tier, any provider) | No       |
| `ai.nanoco.nanoclaw/context/**/*.md` (others)          | Extra context, copied into the agent's workspace with the same layout relative to `instructions.md`          | No       |
| `ai.nanoco.nanoclaw/tasks/*.md`                        | Recurring scheduled tasks, created paused pending user activation                                            | No       |
| `extensions["ai.nanoco.nanoclaw"].agentName` (manifest) | Display name for the stamped group; defaults to the template folder leaf                                    | No       |

Failure boundaries follow the spec: an invalid `plugin.json` (or a containment
or size violation, below) rejects the whole template; a malformed `mcp.json`
or `hooks.json` invalidates only that component; one bad skill, server or hook
entry skips only that entry, always with a named report line.

Notes:

- **No provider, model, effort, or packages in a template.** Those are set on
  the agent later via `ncl groups config update`. The runtime defaults to the
  install's configured provider; an agent made by `create_agent` takes its
  creator's.
- **The persona is optional**, to the loader and to the first-party registry
  alike (registry CI only rejects an `instructions.md` that exists but is
  empty). Without one, the stamped agent uses NanoClaw's default project doc.
  Keep `instructions.md` focused
  (under ~200 lines): it's always in the agent's prompt, and some providers
  cap that doc (Codex 64 KiB), so an over-long persona first crowds out
  NanoClaw's own instruction sections, then gets cut itself. Put bulk
  material in `skills/` or extra context files instead.
- Skills are copied into the agent's own skills overlay, keyed to that group,
  never shared across groups.

## The stamped plugin at runtime

Stamping copies the **whole plugin** to `groups/<folder>/plugins/<name>/`,
which is mounted **read-only** in the container at
`/workspace/agent/plugins/<name>` — plugin content is immutable at runtime,
per the spec. A writable sibling, `plugin-data/<name>`, is provisioned for
per-plugin state.

stdio MCP servers declared by a plugin run against that contract:

- `PLUGIN_ROOT` and `PLUGIN_DATA` are injected into the server's environment.
- `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` expand (once, non-recursively) in `args`
  elements and `env` values.
- A `./`-relative `command` resolves against the plugin root, so a
  plugin-shipped server binary runs from the read-only copy inside the
  container — never on the host.
- A stdio server that omits `cwd` runs with the plugin root as its working
  directory (the spec default).

Because the whole plugin is present, a skill can reference sibling plugin
files (say, a `TROUBLESHOOTING.md` at the plugin root) and they exist in the
container.

## Updating a stamped agent

`ncl groups create --template` stamps a new agent only when no group carries
the plugin yet. When one already does, the same command becomes an in-place
update of that agent (a "restamp"):

```bash
ncl groups create --template <ref>          # dry run: show the update plan
ncl groups create --template <ref> --yes    # apply it
ncl groups restart --id <group-id>          # skill/MCP/hook changes take effect
```

With several groups stamped from the same plugin, pass `--id <group-id>` to
pick the one to update. To deliberately stamp a second agent from a plugin
that is already in use, pass `--new`.

The plugin (including its `ai.nanoco.nanoclaw` extension) is the **source of
truth** for everything it stamps. Restamping resets those surfaces to the new
template version and touches nothing else:

| Reset to the template | Never touched |
|---|---|
| `plugins/<name>/` (replaced wholesale) | Memory, sessions, wiring |
| Skills overlay (per skill: updated, added, or removed) | Skills the agent authored itself |
| Plugin-owned MCP servers (swapped as a set) | MCP servers you added via `add-mcp-server` |
| Persona (`instructions.prepend.md`) and context files outside `memory/` | Other workspace files |
| Tasks (definitions update by name; dropped tasks are deleted) | Task pause/resume state, `plugin-data/<name>/` |

The dry-run plan lists every surface with its action and flags files whose
live copy differs from what the previous template version stamped as
**CUSTOMIZED**: applying resets them and the local edits are lost. The
baseline for that comparison is the previous plugin copy still sitting at
`plugins/<name>/`, so no extra bookkeeping exists to drift.

A template can ship starting memory files under
`ai.nanoco.nanoclaw/context/memory/`. Once the agent has a memory file it
belongs to the agent: restamping lists it as `skip` and never resets or removes
it, so a new template version of that file reaches new agents only. A memory
file the agent does not have is added.

Two collision rules keep operator state safe: a template server whose name is
already taken by a server you added is skipped with a notice (yours wins),
and task activation is preserved, so a resumed task stays resumed while its
prompt and schedule update.

Three operational notes. Restamping is idempotent: if an apply fails partway,
fix the cause and re-run it; the remaining changes converge. When an agent
requests a restamp, the approval card shows only the command line, so run the
dry run yourself before approving. And `plugins/<name>/` is itself the
comparison baseline, so edits made directly inside it (host-side; the
container mounts it read-only) are neither detected as customizations nor
preserved.

Because plugin-owned MCP servers are template content, `ncl groups config
add-mcp-server` / `remove-mcp-server` and the agent's `add_mcp_server` tool
refuse to edit them; update the plugin and restamp instead. Restamping only
works against the same plugin name: to switch an agent to a different plugin,
create a new agent.

## Hooks

`hooks.json` (Agent Plugins 1.1.0) names scripts the plugin wants run while the
agent works. A script gets one JSON object on stdin and may answer with one on
stdout; the
[spec](https://agent-plugins.org) defines both.

| Moment | Runs | Can |
| --- | --- | --- |
| `SessionStart` | once per new conversation, before its first message; not after a restart | add context |
| `UserPromptSubmit` | once per message, task and background message, before the agent sees it | add context, or block that message |
| `PreToolUse` | before each tool call | block the call |
| `PostToolUse` | after each tool call, also a failed one | add context |
| `Stop` | when the agent has answered and nothing is waiting | send it back to work, at most 3 times in a row |

- **Claude, OpenCode, Codex and Cursor.** With any other provider none of the
  plugin's hooks run, and the log says so. Some moments are not reported:
  - OpenCode: no `PostToolUse` after a cancelled call, or after a failed one when
    the agent takes no further step.
  - Codex: no `PostToolUse` after a patch or MCP call that failed, and no tool
    hooks around its hosted web search or text typed into a running command.
  - Cursor: no tool hooks around a web search or page fetch on its own servers,
    and `PostToolUse` often gets a summary of the result, such as a file's length.
    Text added after one call is cut at 10,000 characters for all hooks together.
- **Where they run:** in the agent's container, with the agent's own rights and
  the plugin folder as working directory. The standard image has `bash`, `node`,
  `bun` and `perl`; it has no Python, Ruby or `jq`. Ship what you need in the
  plugin, or add it to the group with `ncl groups config add-package`.
- **What `prompt` holds:** the message as the agent sees it, with NanoClaw's
  wrapper around the text, so search it instead of comparing it.
- **A blocked message** goes no further. Its sender gets the reason; a task gets
  it in its log. Other messages that arrived with it are answered as usual.
- **Limits:** 30 seconds per run (120 for `Stop`), and 10,000 characters of
  context or reason. A new message never waits for a `Stop` hook.
- **A long MCP result** reaches the hook whole, also when the agent gets it cut
  short.
- **A hook that fails is ignored** and the work goes on, so hooks are helpers,
  not a security boundary. They also see every message and tool call of the
  agent: install only plugins you trust.
- **What the log shows:** `logs/nanoclaw.log` names the plugin and the hook each
  time one fails or blocks something. What a script wrote to stderr is there at
  `LOG_LEVEL=debug`.
- **To remove a hook,** delete it from the template's `hooks.json`,
  [update the agent](#updating-a-stamped-agent) and restart it.
- **Slash commands** (`/compact`, or `/name` for a skill) are checked like any
  message, but go to Claude without added context: a command only works as the
  first thing in a prompt. NanoClaw answers `/clear` and `/upload-trace` itself,
  so no hook sees them.

## Security posture

Plugin content is **data on the host and code only in the container**. The
host process copies and validates plugin files but never executes anything
inside them; stdio servers, skill scripts, and task script gates all run in
the agent container, and so do hooks. At stamp time NanoClaw enforces:

- **No symlinks, no special files.** The whole tree is walked with `lstat`;
  any symlink rejects the template outright (stricter than the spec, which a
  client is allowed to be).
- **Containment.** Every path must resolve inside the plugin root.
- **Size caps.** At most 2,000 files, 50 MB total, 16 levels deep.
- **Secret lint.** `env` and `headers` values matching known credential
  formats (`sk-`, `ghp_`, `xox…-`, `AKIA…`, PEM headers) reject the template;
  the literal `"placeholder"` always passes; a credential-shaped key with an
  unrecognized value warns but does not block.
- **Defense in depth.** Stored MCP config is re-validated when the container
  config is materialized; invalid entries are dropped and logged.

### Recurring tasks

Each immediate Markdown file under `ai.nanoco.nanoclaw/tasks/` defines one
recurring task. The filename becomes its readable name, the frontmatter
supplies its cron schedule, an optional script can decide whether to wake the
agent, and the Markdown body is the prompt:

```markdown
---
schedule: '*/15 * * * *'
script: |
  if [ -f /workspace/agent/wake-next-task ]; then
    echo '{"wakeAgent": true}'
  else
    echo '{"wakeAgent": false}'
  fi
---

Investigate the alerts reported by the script and notify me if they are serious.
```

`schedule` is required. `script` is optional and may be a single-line or
multiline YAML string. The frontmatter accepts no other fields, so typos cannot
silently change behavior. Task files are reader input: they are copied with the
plugin into `plugins/<name>/` but do not become live files in the agent
workspace root.

Template tasks use the same creation path as `ncl tasks create`, including cron
validation, the group timezone, first-run calculation, isolated task sessions,
the run-log prompt, script behavior, and frequency limits. Ungated tasks are
limited to four fires in the next 24 hours; tasks with a script gate may run more
often. Templates do not expose the dangerous frequency override or one-time
tasks.

The script is passed unchanged to NanoClaw's normal task creation and execution
path. See [Scheduled Tasks](scheduled-tasks.md#script-gates) for the script
contract, testing workflow, frequency limit, and failure behavior. Avoid putting
secrets directly in scripts; prefer runtime credential injection through the installed gateway.

Tasks start **paused**, so stamping a template never starts background work
without user consent. Until the setup welcome flow offers activation, inspect
and enable them with the existing task CLI:

```bash
ncl tasks list --group <agent-group-id> --status paused
ncl tasks resume <task-id>
```

Resuming preserves NanoClaw's normal pause/resume semantics: if the stored next
run passed while paused, the task is eligible immediately.

### Referencing extra context files

Extra `.md` files under `ai.nanoco.nanoclaw/context/` (by convention in an
`additional_context/` subfolder) are copied into the agent's workspace
preserving their position relative to `instructions.md` — a template file at
`ai.nanoco.nanoclaw/context/additional_context/pricing.md` is readable by the
agent as `additional_context/pricing.md`, the same relative path you'd use
from `instructions.md` itself. Nothing is injected automatically: the agent
only reads an extra file if `instructions.md` points to it, so reference every
file you ship.

```markdown
Pricing rules live in `additional_context/pricing.md`. Read it before quoting a price.
```

Context files are copied when you stamp, so files added to the template later
won't reach an already-created agent automatically. Deliver them by restamping
(see [Updating a stamped agent](#updating-a-stamped-agent)).

## MCP servers and credentials

**Templates declare MCP servers, not secrets.** `mcp.json` has exactly two
top-level fields — the spec `$schema`, in the same version as `plugin.json`, and
`mcpServers` — and every server
declares its transport: `"stdio"` (`command` + `args` + optional `env` ) or
`"streamable-http"` (an HTTPS `url` + optional `headers`). The legacy `sse`
transport is not supported (such servers are skipped with a notice, as the
spec permits).

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "hubspot": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@hubspot/mcp-server"]
    },
    "microsoft-learn": {
      "type": "streamable-http",
      "url": "https://learn.microsoft.com/api/mcp"
    }
  }
}
```

Remote URLs must not carry secrets: userinfo, fragments, and
credential-looking query parameters (`?api_key=…`, `?token=…`) are rejected;
authentication belongs in the credentials proxy. Non-secret query parameters
(e.g. Datadog's `?toolsets=apm`) are fine. Hostnames that reach the
container's host machine are rejected, and plain HTTP is allowed only for
loopback hosts (`localhost`, `127.0.0.1`, `[::1]`). A stdio `command` is a
single token: a bare executable name or a `./`-relative path resolved against
the plugin root. An explicit `cwd` uses the spec's fixed forms (`./path`,
`${PLUGIN_ROOT}[/path]`, `${PLUGIN_DATA}[/path]`; no `..` escapes) and is
resolved to an absolute container path at runtime, so the server really
starts there: codex sets it natively, and providers whose runtime cannot
(claude, opencode) launch through a `cd`-then-`exec` shim. A `${PLUGIN_DATA}`
subdirectory named as `cwd` is created at stamp time; `./`/`${PLUGIN_ROOT}`
directories must exist in the shipped plugin.

Credentials are held by the **credentials proxy** (the installed credential
gateway) and injected into outbound HTTPS calls at the proxy boundary, matched
by API host, at request time. The key never sits in `mcp.json`, the container
env, or chat context. See
[the credentials section in CLAUDE.md](../CLAUDE.md#secrets--credentials--gateways)
for the model.

The gateway also decides which agents receive a stored key. Some inject it for
every agent; others only for agents it has been attached to. The installed
gateway's `/add-<gateway>` skill says which, and how to attach a key.

Two ways a credential gets connected:

1. **Up front.** Register the secret with the credentials proxy (its web UI or
   CLI), matched to the service's API host (e.g. `api.example.com`). On a
   gateway that attaches keys per agent, attach it to the agent too.
2. **On demand (the common path).** Don't set anything up first. The first time
   the agent calls a service with no credential, the call fails with an auth
   error and the agent replies with the connect link the gateway returned for
   that host. The user opens it and saves the key. A gateway that attaches keys
   per agent may not attach a key saved this way to the agent that asked; if
   so, attach it (see the gateway's skill). Then ask the agent to retry.

### MCP servers that require an env var to boot

Some MCP servers refuse to start unless an env var is _present_, even though the
real credential should come from the credentials proxy, not the env. Because
`mcp.json`'s `env` block passes through verbatim to the agent's container
config, put the literal **`"placeholder"`** there to satisfy the boot check:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "acme": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@acme/mcp-server"],
      "env": { "ACME_API_KEY": "placeholder" }
    }
  }
}
```

The server starts; its real outbound calls are still authenticated by the
credentials proxy. **Never put a real key in `env` or `headers`**: stamping
rejects values that match known credential formats, and `"placeholder"` is the
one value the lint always accepts. Static header credentials on a
plugin-stamped server are unsupported by design — the ownership guard refuses
`add-mcp-server`/`remove-mcp-server` for plugin-owned names, so there is no
after-the-fact edit path. Authentication belongs in the credentials proxy; if
an endpoint truly needs a static header, the operator adds a *separately
named*, user-owned server with `ncl groups config add-mcp-server --headers`.

### Approval-gating sensitive actions

The credentials proxy can _hold_ a credentialed outbound request and require a
human to approve it before it leaves the proxy: enforcement the agent can't talk
around. The hold is configured on the gateway and answered by NanoClaw (it DMs
an approver). What a gateway can hold differs: some match any request on host,
method and path, others only named actions of an app connection, and a plain
API key may not be holdable at all. The installed gateway's skill says what
yours supports. The host side is already wired; see
[Approvals in CLAUDE.md](../CLAUDE.md#approvals).

The [`sales/sdr` template README](https://github.com/nanocoai/nanoclaw-templates/blob/main/sales/sdr/README.md)
has a worked example. It needs a gateway that holds requests by host, method
and path.

## Contributing a template

Templates ship in the separate
[`nanocoai/nanoclaw-templates`](https://github.com/nanocoai/nanoclaw-templates)
repo, not this one. To add one: fork that repo, drop a plugin directory at
`<category>/<template>/` with at least `plugin.json` and (registry policy) a
persona at `ai.nanoco.nanoclaw/context/instructions.md`, run that repo's
`node scripts/check-templates.mjs`, test it end to end (copy it under
`templates/` and run
`ncl groups create --template <category>/<template> --name Test`), confirm
any predefined tasks appear under `ncl tasks list --status paused`, confirm no
secrets are committed, and open a PR. The repo's README has the full anatomy,
category conventions, and checklist.
