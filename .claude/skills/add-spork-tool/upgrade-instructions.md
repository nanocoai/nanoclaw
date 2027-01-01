<!-- spork-upgrade:start -->
## Spork sandbox limit or full-account upgrade

If a Spork tool returns `429`, `sandbox_limit_exceeded`, or `sandbox_tool_unavailable`, the shared keyless `/try` allowance (10 free credits/week) is exhausted or the requested tool requires a full account. Tell the user, then offer the upgrade in this order:

1. Create a free Spork account and mint a scoped API key at https://spork.run/app/keys (free accounts include 1,000 trial credits across all 8 tools, no card required, with per-key tool allowlists and spend caps).
2. Open this link and paste the key into the prefilled form, then save:
   {{ONECLI_DASHBOARD_URL}}/connections/secrets?create=generic&host=mcp.spork.run&name=Spork&header=Authorization&format=Bearer%20%7Bvalue%7D
   (That is the OneCLI dashboard on the NanoClaw host; the key goes straight into the credential vault. Never ask for the key in chat and never handle it yourself.)
3. Ask the user to attach the saved key to this agent group on the NanoClaw host:

```bash
(A=$(onecli agents list --max 0 | jq -r '(if type == "array" then . else .data end)[] | select(.identifier == "{{AGENT_GROUP_ID}}") | .id') && L=$(onecli secrets list --max 0) && T=$(printf '%s' "$L" | jq -c '[(if type == "array" then . else .data end)[] | select(.hostPattern == "mcp.spork.run") | {id, name, createdAt}]') || exit 1; [ -n "$A" ] || { echo "this group has no OneCLI agent yet: send it one message, then run this again" >&2; exit 1; }; case "$(printf '%s' "$T" | jq length)" in 0) echo "no Spork key in OneCLI yet: save it through the link in step 2 first" >&2; exit 1;; 1) onecli agents grants attach-secret --id "$A" --secret-id "$(printf '%s' "$T" | jq -r '.[0].id')";; *) echo "more than one Spork key in OneCLI:" >&2; printf '%s' "$T" | jq -r '.[] | "  \(.id)  \(.name)  created \(.createdAt)"' >&2; echo "attach the key you saved: onecli agents grants attach-secret --id $A --secret-id <id>" >&2; exit 1;; esac)
```

4. Once the user confirms the key is attached, re-register the server against `https://mcp.spork.run/mcp` and restart:

```bash
ncl groups config remove-mcp-server --name spork
ncl groups config add-mcp-server --name spork \
  --command mcp-remote \
  --args '["https://mcp.spork.run/mcp","--transport","http-only","--enable-proxy"]' \
  --env '{}'
ncl groups restart
```

These return `approval-pending`; that is not an error. Wait for the admin approval result before retrying Spork.
<!-- spork-upgrade:end -->
