# OpenCode provider execution and setup

The provider targets NanoClaw's host contract seam version 1 and pins the native
OpenCode CLI and SDK together at 1.19.6. The skill owns its runtime, host, setup,
and authentication adapters. The core supplies provider contracts, delivery
wording, the memory renderer, resolved MCP configuration, and container policy.

## Turn completion

OpenCode events describe activity and can include stale idle events or recoverable
errors during compaction. HTTP disconnects can also leave native execution alive.
Using event order as completion authority caused missed replies and unsafe replay.

Each shared runtime therefore serializes prompts and continuously reads its event
stream before starting a turn. The synchronous native prompt response determines
completion. A client-assigned user message ID and durable session history identify
the turn's assistant messages, including native compaction continuation. All
deliverable text parts are retained; internal summaries are excluded. Missing
history or uncertain execution fails visibly without submitting the prompt again.
An abort must settle the original native prompt within a bounded cleanup window;
otherwise the provider stops its owned server before permitting another turn.

Completed native errors retain earlier verified text and return one failed
result, so the core completes the exchange once. Native OpenCode owns retry
counts; each history page has its own bounded request.
Raw API diagnostics stay in the error event for logs and never enter result
text, where response-body markup could be mistaken for a deliverable. The core
sends a fixed failure notice, including after a partial reply.

This uses the existing SDK and persistence. A new retry queue, parallel native
prompts, and idle-event completion would add ambiguous execution ownership.

## Memory and native continuation

Before each external turn, the runner renders memory through the registered
shared hook and atomically writes it with current core instructions and delivery
wording to one file under writable XDG data. The write happens under the existing
turn lock. The file is listed in native `instructions` next to the group's
`CLAUDE.md` and `CLAUDE.local.md`.

OpenCode 1.19.6 rereads those files on each model step, including native
continuation after compaction. Task children use the same global configuration
and inherit the current turn's file. No plugin, native memory hooks, parent walk,
or per-session snapshot store is needed.

Memory rendering runs once per external turn, including a resumed session.
A compaction in the middle of a turn uses that turn's starting memory snapshot;
the next external turn refreshes it. This freshness tradeoff is intentional.
A renderer failure logs the problem and keeps current core instructions and
routing, without retaining a previous turn's stale memory.

## Offline startup

The container supplies generated configuration and disables `.opencode` project
configuration with `OPENCODE_DISABLE_PROJECT_CONFIG`. It declares no plugin,
except [our own file](#plugin-tool-hooks) when an agent has tool hooks, and
uses normal native config locations; there is no managed config tree,
managed `XDG_CONFIG_HOME` override, or config symlink. The host still supplies
per-session `XDG_DATA_HOME` for persisted native state and the rendered memory
file. Host-native configuration remains separate.

Pinned OpenCode may try to install its own plugin package in the global config
folder, `<config home>/opencode`. The install blocks OpenCode's event loop for
about a minute in a new container; one install that reaches the registry
through a TLS-intercepting gateway measured 6 to 7 minutes. Turns that run
during that time stall, and the runner's 60 s silence watchdog can kill the
first one. With a plugin declared, OpenCode also waits for the install before it
answers at all. It skips the install when it cannot write to that folder. Before
it starts the server, the provider tries to create a missing folder read-only,
and leaves a folder another process created first alone. This
only suppresses the install in the default folder, and only when the folder was
created and the write check fails. A writable existing folder, a process with
`CAP_DAC_OVERRIDE`, or a writable `OPENCODE_CONFIG_DIR` can still trigger the
install. The standard container runs unprivileged. The skip is a rule inside
pinned OpenCode, not a documented option: after any change to the OpenCode pin,
send a first prompt to a new container and check that the turn completes with
no registry request for `@opencode-ai/plugin`. Offline native tests
establish that model turns, compaction and Task children work without a
package-registry response. Existing containers must be recreated after refresh
to discard config symlinks from the earlier payload.

## Plugin tool hooks

`SessionStart`, `UserPromptSubmit` and `Stop` run in the poll loop, as for every
provider. `PreToolUse` and `PostToolUse` need to be around the tool call, inside
the OpenCode server, so for an agent that has them the generated configuration
names `opencode-plugin-hooks.ts` as an OpenCode plugin. It asks the runner over
the shared socket (`plugin-hooks/tool-hooks.ts`), and the runner runs the hooks.
It is named by path, which needs no package install. OpenCode does not read a
plugin's `hooks.json` itself, so no hook runs twice.

- Tools of Task children are covered.
- OpenCode does not tell plugins about a call that failed. Its `PostToolUse` runs
  just before the model's next step, when the plugin sees the error in the
  conversation. A call that ends the turn, or that was cancelled, gets none.
- Context added to a failed call is kept in memory: after a server restart the
  model sees the plain error again.
- `tool_profile` is left out where OpenCode does not report enough: the result of
  a command that was stopped (no exit code), of `webfetch` (no status code) and of
  `websearch` (one text), a failed MCP call, images and PDFs, and an MCP tool name
  that two servers could own. An MCP tool whose name has characters outside
  `[a-zA-Z0-9_-]` is reported with `_` in their place, as OpenCode renames it.

## MCP timing

MCP calls allow 330 seconds, covering the core's five-minute human question
window plus transport overhead. Cancelling a turn cancels its active tool wait;
a question already posted to chat remains visible.

## Credentials and installation

OpenCode owns login, model selection, endpoint names, and API header schemes.
Every credential goes through `getCredentialStore().connection(target)`: the
provider describes the destination, the header scheme, its runtime placeholder,
and for ChatGPT the named `chatgpt` OAuth profile with OpenCode's public client;
the selected gateway owns native storage, ids, grants, refresh, and endpoint
constraints. The provider contains no gateway client, no gateway-name dispatch,
and no fallback when the selected gateway fails. `scripts/opencode-gateway.test.ts`
drives the real setup flow through a fixture gateway that exists nowhere else.

The gateway reports whether a stored credential exists and whether it can be
kept; OpenCode never sees a native id. A blank key keeps a reusable entry;
a non-reusable one (for example an expired login, or a key the gateway cannot
move to a new host) demands a value.
Moving a key to another exact host requires explicit confirmation inside the
gateway's lookup; whether a blank answer keeps the stored value across the move
is the gateway's decision (see its skill). Ambiguous or incompatible entries fail without exposing their values.

How a gateway stores the ChatGPT profile, its IDs and grants, and how it retries
a partial save is the gateway's own business; OpenCode relies only on the seam. The native login
file is removed before network waits and on failure; agents receive only fixed
placeholders.

Gateway endpoint validation happens before key prompts or catalog requests.
The selected gateway may constrain endpoints; its skill says which endpoints it
accepts.
The gateway permits the model destination only after prompts complete. Native
model domains and an operator-configured HTTPS model host are declared by the
OpenCode host contract on startup; explicit gateway policy holds remain in force.
Restart the host after changing backend settings. Defaults are saved only after
credentials and routing succeed. Exported setting conflicts are checked before
credential prompts or keyed discovery. Keeping a key never extracts it to list
models; the operator can enter a model ID manually.

Fresh setup applies the skill, verifies contracts, builds the local image, and
then authenticates through a lazily loaded setup adapter. Normal re-authentication
of an installed provider leaves its files and image alone. Explicit `--refresh`
replaces skill-owned payloads and pins before verification/build/auth; local
payload edits must be backed up first.
An exact seam-version predicate guards all skill mutations during installation
and refresh. The install flow skips build, test, and external skill effects because
its caller owns those steps. Missing or mismatched host Bun uses the container's
pinned version through pnpm. Removal derives copied-file destinations from the
skill declarations and reverses every registration and dependency change.

The lightweight authentication check uses the skill planner to detect missing
copy, append, dependency, or CLI declarations. Since install mode deliberately
preserves existing files and packages, it separately compares exact dependency
pins and CLI fields against the same parsed skill declarations. It does not
maintain another payload inventory or run subprocesses. Existing install/refresh
contract verification imports and tests the real barrels; the build step owns
image freshness. Model selection does not repeat installation checks. Declaration
completeness is not proof that edited source, an image, or an account works.

## Verification boundaries

Unit and socket tests cover event lifetime, failure reconciliation, cancellation,
memory inheritance, vault metadata, credential rotation, setup failure ordering,
unsupported-core refusal, installation refresh, and declaration checks. The optional native test in
`payload/container/agent-runner/src/providers/opencode.native.test.ts` exercises the
actual pinned executable and SDK against a local model and MCP server, including
a 65-second tool call. These fixtures prove adapter behavior without establishing
live account entitlement, OAuth refresh reliability, or external model quality.
