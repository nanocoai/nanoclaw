# Remove Google Contacts Tool

Every step is safe to re-run.

## 1. Unregister the server

For each group whose `ncl groups config get --id <group-id>` shows `google_contacts`:

```bash
ncl groups config remove-mcp-server --id <group-id> --name google_contacts
ncl groups restart --id <group-id>
```

## 2. Delete the copied files

```bash
rm -f container/agent-runner/src/google-contacts-mcp-stdio.ts \
      container/agent-runner/src/google-contacts-mcp-stdio.test.ts
```

## 3. Detach the connection

For each of those groups' OneCLI agents:

```bash
onecli agents grants detach-connection --id <onecli-agent-id> --connection-id <connection-id>
```

If nothing else uses it, the user can also disconnect Google Contacts in the OneCLI dashboard.
