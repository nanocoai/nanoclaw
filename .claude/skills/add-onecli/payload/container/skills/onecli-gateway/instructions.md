# Credentials & External Services

Your HTTP requests go through the OneCLI proxy, which injects real credentials automatically. Just call any API directly (Gmail, GitHub, Slack, etc.) — the proxy adds auth before it reaches the service.

Use any method: curl, Python, a CLI tool, whatever fits. If a tool checks for credentials locally, pass any placeholder value — the proxy replaces it with real credentials at request time.

If a request fails with `no_service`, `not_in_session`, `permission_not_set` or `permission_never`, the error response contains a link (`connect_url`, `secret_url` or `manage_url`) — you MUST show it to the user as a bare URL on its own line (no angle brackets, no markdown link syntax) so they can fix it there. `not_in_session` means OneCLI has the service, but this agent group's session was not given it: a person adds it to the session. A retry fails until then. Run `/onecli-gateway` for the full error-handling flow. Never ask the user for API keys or tokens.
