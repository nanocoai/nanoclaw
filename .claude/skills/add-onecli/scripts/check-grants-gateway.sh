#!/bin/sh
# Run by tool skills before they ask for or save a key: they save it in this
# install's OneCLI vault and give it to the agent groups the user picks
# (scripts/grant.ts). That needs OneCLI set up by /add-onecli: its API,
# managing key and vault in .env, and the pinned onecli CLI. Prints the OneCLI
# version and exits 0 when all are in place; exits 1 otherwise. Reads only.
# Usage: check-grants-gateway.sh /<skill>
set -u
skill="${1:-this skill}"
no() {
  case "${2:-}" in
    cli) need="the pinned onecli CLI: run /add-onecli again (its setup installs it)" ;;
    setup) need="OneCLI set up for this install: run /add-onecli" ;;
    reach) need="a running OneCLI at that address: start it with \`docker compose -p onecli -f ~/.onecli/docker-compose.yml up -d\`" ;;
    jq) need="jq" ;;
    *) need="the pinned OneCLI gateway: see docs/onecli-upgrades.md" ;;
  esac
  echo "$1. Nothing was written to OneCLI. $skill needs $need." >&2; exit 1
}
val() { sed -n "s/^$1=//p" .env 2>/dev/null | tail -1 | tr -d "\"'"; }
command -v jq >/dev/null 2>&1 || no "jq is not installed" jq
U=$(val ONECLI_URL)
[ -n "$U" ] || no ".env has no ONECLI_URL" setup
[ -n "$(val ONECLI_API_KEY)" ] || no ".env has no ONECLI_API_KEY" setup
[ -n "$(val ONECLI_VAULT_ID)" ] || no ".env has no ONECLI_VAULT_ID" setup
H=$(curl -fsS --max-time 10 "$U/v1/health" 2>/dev/null) || no "could not reach OneCLI at $U" reach
V=$(printf '%s' "$H" | jq -er '.version' 2>/dev/null) || V=
case "$V" in
  3.*[!0-9.]* | 3.) no "OneCLI at $U is $V, not a 3.x release" ;;
  3.*) ;;
  0.* | 1.* | 2.*) no "OneCLI at $U is $V, older than 3.0" ;;
  *) no "OneCLI at $U reports version '${V:-unreadable}', so it cannot be checked" ;;
esac
CV=$(PATH="$HOME/.local/bin:$PATH" onecli version 2>/dev/null | jq -r '.version // empty' 2>/dev/null) || CV=
case "$CV" in
  [3-9].*) ;;
  *) no "the onecli CLI is ${CV:-not installed}" cli ;;
esac
echo "$V"
