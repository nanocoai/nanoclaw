---
name: onecli-gateway
description: >-
  OneCLI Gateway: transparent HTTPS proxy that injects stored credentials
  into outbound calls. You MUST use this skill when the user asks you to
  read emails, check calendar, access GitHub repos, create issues, check
  Stripe payments, or interact with ANY external service or API. Do NOT
  use browser extensions or OAuth CLI tools. Make HTTP requests directly;
  the gateway injects credentials automatically.
compatibility: Requires HTTPS_PROXY set in environment (automatic when launched via `onecli run`)
metadata:
  author: onecli
  version: "0.5.0"
---

# OneCLI Gateway

Your outbound HTTPS traffic is transparently proxied through the OneCLI
gateway, which injects stored credentials at the proxy boundary. You never
see or handle credential values directly.

## How to Access External Services

You have direct HTTP access to external APIs. OAuth apps (Gmail, GitHub,
Google Calendar, Google Drive, etc.) and API key services are all available
through the gateway. Just make the request directly; the gateway injects
credentials if the service is in this agent group's session. If not,
it returns an error that says what is missing (see below).

## Making Requests

Call the real API URL. The gateway intercepts the request and injects
credentials automatically.

```bash
curl -s "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=5"
curl -s "https://api.github.com/user/repos?per_page=10"
curl -s "https://api.stripe.com/v1/charges?limit=5"
```

Standard HTTP clients (curl, fetch, requests, axios, Go net/http, git) all
honor the `HTTPS_PROXY` environment variable automatically. You do not need
to set any auth headers.

## Credential Stubs for MCP Servers

Some MCP servers need local credential files to start. Stubs for connected
apps are pre-written automatically. Files containing `"onecli-managed"`
values are managed by OneCLI — do NOT modify or delete them.

If an MCP server won't start due to missing credentials, create stubs
**before** starting it. Use `"onecli-managed"` as the placeholder for all
secret values, with file permissions `0600`. See the guide at:
https://www.onecli.sh/docs/guides/credential-stubs/general-app

## When a Request Fails

Check the `error` code in the response before the status. The gateway keeps
the service's status, which can be 400, 401 or 403.

**`no_service`: nothing in this vault matches this request.** Usually none
is stored yet. Show the user the link from the
response: `connect_url` for an app, `secret_url` for an API key (the response
says how to finish the link). If the user says a key is already saved, its
host or path pattern may not cover this URL: ask them to check it in the
OneCLI dashboard instead of saving another.

> To connect [service], open this link:
> [link from the error response]

If the response has no link, tell the user to open the OneCLI dashboard and
connect the service there.

**`not_in_session`: the vault has this service, but this agent group's
session was not given it.** Show the user the response's `manage_url`: a
person adds the service to this session there. Saving a key or connecting an
app through a link does not give it to you. Until then, every retry gets the
same error.

**`permission_not_set` or `permission_never`: your session has the service,
but the vault gives agents nothing from it.** Show the user the response's
`manage_url`: only a person changes what agents may do with it.

**`service_needs_reconnect` or `credential_unavailable`: the stored sign-in
or key stopped working.** Show the user `connect_url` or `manage_url` to
reconnect it.

**`manual_approval_denied`: a person declined the call, or it waited too
long.** Do not send it again on your own: tell the user.

**`session_over` or `session_paused`: this agent group's session ended or
is paused.** Tell the user; NanoClaw starts a new session on your next run.

**Retry once the user confirms.** After a connect link, tell the user up
front that the first retry may return `not_in_session` until the
service is added to this session. A `401` with none of these codes comes from the
service itself and usually means the stored key is wrong or expired. Do not
retry in a loop.

## Rules

- **Never** say "I don't have access to X" without first making the HTTP
  request through the proxy.
- **Never** use browser extensions, gcloud, or manual auth flows. The
  gateway handles credentials for you.
- **Never** ask the user for API keys or tokens directly. Direct them to
  connect the service in the OneCLI dashboard.
- **Never** suggest the user open Gmail/Calendar/GitHub in their browser
  when they ask you to read or interact with those services. You have API
  access. Use it.
- If the gateway returns a policy error (403 with a JSON body), respect
  the block. Do not retry or circumvent it.
