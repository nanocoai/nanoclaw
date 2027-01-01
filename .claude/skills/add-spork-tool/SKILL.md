---
name: add-spork-tool
description: Add Spork web and media utility tools (screenshots, URL to Markdown/JSON, HTML to PDF, background removal, image transforms, Whisper audio transcription, and FLUX.2 image generation) as keyless remote MCP tools for selected NanoClaw agent groups, with a OneCLI vault upgrade path for full accounts.
---

# Add Spork Tool

More tools than you can shake a fork or spoon at.

Install the pinned `mcp-remote` bridge in the agent image and register Spork's keyless remote MCP sandbox (`https://mcp.spork.run/try`, 10 free credits/week) for each selected agent group. The MCP server supplies its tool descriptions and input schemas at runtime.

The registered server exposes:

- `mcp__spork__get_balance` (0 credits)
- `mcp__spork__estimate_cost` (0 credits)
- `mcp__spork__screenshot_website`
- `mcp__spork__url_to_markdown`
- `mcp__spork__html_to_pdf`
- `mcp__spork__remove_background`
- `mcp__spork__image_transform`
- `mcp__spork__transcribe_audio`
- `mcp__spork__generate_image`

Upgrading to a full Spork account (`https://mcp.spork.run/mcp`, 1,000 free trial credits, no card required) via OneCLI also unlocks `mcp__spork__url_to_json`, higher file limits, and custom per-agent spend caps.

## Phase 1: Pre-flight

Check whether the bridge is already in the image manifest, then list the groups:

```bash
grep -n '"mcp-remote"' container/cli-tools.json || true
ncl groups list
```

Ask which agent groups should receive Spork. If `mcp-remote` is already present at a pinned version, reuse the existing entry instead of adding a second one.

## Phase 2: Install the MCP bridge

Add this object to the top-level array in `container/cli-tools.json` when an entry named `mcp-remote` is not already present:

```json
{
  "name": "mcp-remote",
  "version": "0.1.38"
}
```

Keep the JSON valid and limit the entry to the two fields shown; this package does not require a native build-script opt-in.

Copy the dependency guard into the host test tree:

```bash
cp .claude/skills/add-spork-tool/spork-manifest.test.ts src/spork-manifest.test.ts
```

Build the image and run the guard:

```bash
./container/build.sh
pnpm exec vitest run src/spork-manifest.test.ts
```

## Phase 3: Register Spork

`config add-mcp-server` and `groups restart` are approval-gated. Run from inside a container they return `approval-pending` immediately; that is not an error. Wait for the admin's approval and the follow-up system message before moving on to Phase 4.

For each selected `<group-id>`, register one server named `spork` pointing at the zero-account sandbox:

```bash
ncl groups config add-mcp-server \
  --id <group-id> \
  --name spork \
  --command mcp-remote \
  --args '["https://mcp.spork.run/try","--transport","http-only","--enable-proxy"]' \
  --env '{}'
```

Restart each selected group:

```bash
ncl groups restart \
  --id <group-id> \
  --message "Spork MCP tools are installed. Call get_balance (0 credits) and report whether it succeeds."
```

## Phase 4: Verify

Confirm the stored configuration contains one `spork` server:

```bash
ncl groups config get --id <group-id>
```

Confirm the selected agent's test response called `mcp__spork__get_balance` (0 credits) successfully.

## Phase 5: Install the OneCLI upgrade path

The keyless `/try` sandbox grants 10 free credits/week per IP. Install standing instructions so the agent offers a clean OneCLI vault upgrade to `https://mcp.spork.run/mcp` (1,000 free trial credits, no card required) when the sandbox limit is reached or when `url_to_json` / larger file sizes are needed.

Check the gateway and CLI first:

```bash
sh .claude/skills/add-onecli/scripts/check-grants-gateway.sh /add-spork-tool
```

If it fails, show the operator the message, skip this phase, and keep the keyless `/try` setup. Otherwise, for each selected group:

1. Resolve the reachable OneCLI dashboard URL (`APP_URL` on the `onecli` container; default `http://127.0.0.1:10254`).
2. Substitute `{{ONECLI_DASHBOARD_URL}}` and `{{AGENT_GROUP_ID}}` in [upgrade-instructions.md](upgrade-instructions.md) and write the block into `groups/<group-folder>/instructions.prepend.md` (replace any existing `<!-- spork-upgrade:start -->` to `<!-- spork-upgrade:end -->` block in place, or append).
3. Restart each selected group: `ncl groups restart --id <group-id>`.

## Removal

See [REMOVE.md](REMOVE.md) for the idempotent removal procedure.

## References

- [Spork NanoClaw Guide](https://spork.run/agents/nanoclaw)
- [Spork MCP Documentation](https://spork.run/docs/mcp)
- [Official MCP Registry (`run.spork/mcp`)](https://registry.modelcontextprotocol.io/v0/servers?search=run.spork)
- [`mcp-remote`](https://github.com/geelen/mcp-remote)
