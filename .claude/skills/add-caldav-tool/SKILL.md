---
name: add-caldav-tool
description: Add a CalDAV calendar (Nextcloud, Fastmail, iCloud, Radicale and others) as an MCP tool for selected NanoClaw agent groups — list calendars; list, create, update and delete events, with recurrence. OneCLI injects the password, so it never reaches the container.
---

# Add CalDAV Tool

This skill installs [`caldav-mcp`](https://github.com/dominik1001/caldav-mcp) in the agent image and
registers it for the agent groups you choose. The server gets a placeholder password; the OneCLI
gateway replaces the `Authorization` header with the real one on requests to the calendar's host.

Tools, surfaced as `mcp__caldav__<name>`:

- `list-calendars`
- `list-events`: events of one calendar between two times
- `create-event`, `update-event`, `delete-event`: with recurrence rules

There is no search or free/busy tool. The agent can list a wider range and filter it.

## Phase 1: Pre-flight

Attaching the password needs OneCLI agent grants. Check the gateway and CLI (this only reads):

```bash
sh .claude/skills/add-onecli/scripts/check-grants-gateway.sh /add-caldav-tool
```

If it fails, show the user the message and stop.

Ask the user which provider they use, their CalDAV username, and which groups should have the calendar
(`ncl groups list`). Most providers need an app password instead of the account password:

| Provider | Where to create the app password | Base URL |
|----------|----------------------------------|----------|
| Nextcloud | Settings → Security → Devices & sessions | `https://<host>` |
| Fastmail | Settings → Privacy & Security → App passwords (Calendars) | `https://caldav.fastmail.com` |
| iCloud | account.apple.com → App-Specific Passwords | `https://caldav.icloud.com` |
| Radicale | the server's `htpasswd` file | `https://<host>` |

The username must have the form the provider expects: the full Apple ID for iCloud, and for some
Nextcloud servers the full email address. Google Calendar does not accept passwords over CalDAV, so it
does not work with this skill.

The base URL must be HTTPS and reachable from the agent containers.

## Phase 2: Store the password in OneCLI

Give the user this block to run in their own terminal, in the NanoClaw folder, with the first two lines
filled in. It asks for the password without showing it, and keeps it out of the chat, the shell history
and the process list. The host is the bare hostname, without `https://` or a path.

```bash
CALDAV_HOST=nextcloud.example.com
CALDAV_USER=alice
printf 'CalDAV app password: '; read -rs CALDAV_PASS; echo
F=$(mktemp) && printf '%s:%s' "$CALDAV_USER" "$CALDAV_PASS" | base64 | tr -d '\n' > "$F"
onecli secrets create --name "CalDAV $CALDAV_HOST" --type generic --file "$F" \
  --host-pattern "$CALDAV_HOST" --header-name Authorization --value-format 'Basic {value}'
rm -f "$F"; unset CALDAV_PASS
```

## Phase 3: Install the MCP server

Add this object to the array in `container/cli-tools.json`, unless it has a `caldav-mcp` entry already:

```json
{
  "name": "caldav-mcp",
  "version": "0.8.0"
}
```

Copy the dependency guard, rebuild the image and run the guard:

```bash
cp .claude/skills/add-caldav-tool/caldav-manifest.test.ts src/caldav-manifest.test.ts
./container/build.sh
pnpm exec vitest run src/caldav-manifest.test.ts
```

The manifest entry is the only change to source files. Registration is per-group runtime state stored
through `ncl`; it has no source line for a registration test to guard.

## Phase 4: Give the chosen groups access

Do these steps for each `<group-id>`.

1. Attach the secret to the group's OneCLI agent. In `onecli agents list`, find the entry whose
   `identifier` is the group id; the commands take its `id`. A group that has never run has no entry
   yet: send it one message first.

   ```bash
   onecli secrets list --fields id,name
   onecli agents list
   onecli agents grants attach-secret --id <onecli-agent-id> --secret-id <secret-id>
   onecli agents grants list --id <onecli-agent-id>
   ```

2. Register the server and restart the group. `onecli-managed` is the literal placeholder. From inside
   a container these two commands return `approval-pending`; wait for the approval before going on.

   ```bash
   ncl groups config add-mcp-server \
     --id <group-id> \
     --name caldav \
     --command caldav-mcp \
     --args '[]' \
     --env '{"CALDAV_BASE_URL":"https://nextcloud.example.com","CALDAV_USERNAME":"alice","CALDAV_PASSWORD":"onecli-managed"}'
   ncl groups restart --id <group-id>
   ```

Then ask the agent to "list my calendars".

## Troubleshooting

- **`command not found: caldav-mcp`**: rebuild the image with `./container/build.sh`, then restart the group.
- **`401 Unauthorized`**: the secret is not attached to this agent (`onecli agents grants list --id
  <onecli-agent-id>`), its host pattern is not exactly the hostname in `CALDAV_BASE_URL`, or the username
  or app password is wrong. To replace a wrong password, delete the secret, repeat Phase 2 and attach
  the new one.
- **`502`, a timeout or `ENOTFOUND`**: the gateway cannot reach the calendar server. Check the URL, and
  that the NanoClaw host can open it.
- **Calendars are not discovered**: use the full DAV address as `CALDAV_BASE_URL`, such as
  `https://nextcloud.example.com/remote.php/dav`.
- **The agent has no calendar tools**: `caldav-mcp` connects when it starts and exits if that fails, so
  the causes above can also show up this way. If the server is reachable, check that `ncl groups config
  get --id <group-id>` shows `caldav`, then restart the group.

## Removal

See [REMOVE.md](REMOVE.md).
