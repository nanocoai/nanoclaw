---
name: add-google-contacts-tool
description: Add Google Contacts as an MCP tool for selected NanoClaw agent groups — list, search, get, create, update and delete contacts, plus "other contacts". Uses a small bundled server and OneCLI-managed OAuth, so no raw credentials reach the container.
---

# Add Google Contacts Tool

This skill installs a small stdio MCP server, `google-contacts-mcp-stdio.ts`, and registers it for the
agent groups you choose. The server calls the [Google People API](https://developers.google.com/people)
with a placeholder bearer; the OneCLI gateway replaces it with the real OAuth token.

The server is bundled because the Workspace MCP packages on npm expect to hold the OAuth credentials
themselves and expose many tools beyond contacts.

Tools, surfaced as `mcp__google_contacts__<name>`:

- `list_contacts`, `search_contacts`, `get_contact`
- `search_other_contacts`: people the user has emailed but not saved
- `create_contact`, `update_contact`, `delete_contact`

## Phase 1: Pre-flight

Attaching the connection needs OneCLI agent grants. Check the gateway and CLI (this only reads):

```bash
sh .claude/skills/add-onecli/scripts/check-grants-gateway.sh /add-google-contacts-tool
```

If it fails, show the user the message and stop.

Then check that Google Contacts is connected:

```bash
onecli apps get --provider google-contacts
```

Expect a `connection` whose `status` is `connected`. If there is none, ask the user to open the OneCLI
dashboard, go to Apps → Google Contacts, click Connect, and sign in with the account the agent should
use. Scopes: `contacts.readonly` to read, `contacts` to also write, and `contacts.other.readonly` for
`search_other_contacts`.

List the groups and ask which ones should have access to the user's contacts:

```bash
ncl groups list
```

## Phase 2: Install the server

Copy the server and its test into the agent-runner tree. Re-running this is safe.

```bash
cp .claude/skills/add-google-contacts-tool/google-contacts-mcp-stdio.ts \
   .claude/skills/add-google-contacts-tool/google-contacts-mcp-stdio.test.ts \
   container/agent-runner/src/
```

The host mounts this directory into every agent container at `/app/src`, and the server uses packages
the agent-runner already has, so the image stays as it is. Validate:

```bash
(cd container/agent-runner && bun install --frozen-lockfile && bun run typecheck && bun test src/google-contacts-mcp-stdio.test.ts)
```

The test starts the server over stdio against a fake People API, so it fails if the server or one of
its dependencies is missing or incompatible. Registration is per-group runtime state stored through
`ncl`; it has no source line for a registration test to guard.

## Phase 3: Give the chosen groups access

Do these steps for each `<group-id>`.

1. Attach the connection to the group's OneCLI agent. In `onecli agents list`, find the entry whose
   `identifier` is the group id; the commands take its `id`. A group that has never run has no entry
   yet: send it one message first.

   ```bash
   onecli agents list
   onecli agents grants attach-connection --id <onecli-agent-id> --connection-id <connection-id>
   onecli agents grants list --id <onecli-agent-id>
   ```

   `<connection-id>` is `connection.id` from Phase 1. To limit the agent to some of the operations, see
   `--allow` and `--ask` in `onecli agents grants attach-connection --help`.

2. Register the server and restart the group. From inside a container these two commands return
   `approval-pending`; wait for the approval before going on.

   ```bash
   ncl groups config add-mcp-server \
     --id <group-id> \
     --name google_contacts \
     --command bun \
     --args '["run","/app/src/google-contacts-mcp-stdio.ts"]' \
     --env '{}'
   ncl groups restart --id <group-id>
   ```

Then ask the agent to "list my contacts".

## Troubleshooting

- **`401` or `403` from the People API**: the token is not injected, or it lacks a scope. Check the
  connection and its scopes with `onecli apps get --provider google-contacts`, and that it is attached
  with `onecli agents grants list --id <onecli-agent-id>`.
- **The agent has no contact tools**: check that `ncl groups config get --id <group-id>` shows
  `google_contacts`, then restart the group.
- **`search_contacts` finds nothing on the first call**: Google is still filling its search cache. Try
  again after a few seconds.

## Removal

See [REMOVE.md](REMOVE.md).
