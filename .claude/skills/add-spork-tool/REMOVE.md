# Remove Spork Tool

Every step is idempotent. Apply it only to groups where `/add-spork-tool` was installed.

## 1. Unregister Spork

List the groups and inspect their configurations:

```bash
ncl groups list
ncl groups config get --id <group-id>
```

For every group with a `spork` MCP entry:

```bash
ncl groups config remove-mcp-server --id <group-id> --name spork
```

## 2. Remove the dependency guard

```bash
rm -f src/spork-manifest.test.ts
```

## 3. Remove the upgrade instructions

For every group whose `instructions.prepend.md` contains the `spork-upgrade` block:

```bash
perl -0pi -e 's/\n?<!-- spork-upgrade:start -->.*?<!-- spork-upgrade:end -->\n?//s' groups/<group-folder>/instructions.prepend.md
```

No-op when the block is absent.

## 4. Remove the MCP bridge

If `/add-spork-tool` added `mcp-remote` and no other configured MCP server uses that command, remove its complete object from `container/cli-tools.json`. Keep the top-level array valid. Leave a pre-existing or shared entry in place.

Rebuild the image when the manifest changed:

```bash
./container/build.sh
```

## 5. Restart and verify

Restart every affected group:

```bash
ncl groups restart --id <group-id>
```

Confirm the server is absent:

```bash
ncl groups config get --id <group-id>
test ! -e src/spork-manifest.test.ts
```
