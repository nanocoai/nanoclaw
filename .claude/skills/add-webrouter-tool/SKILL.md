---
name: add-webrouter-tool
description: Add keyless web search and public URL extraction to selected NanoClaw agent groups. Use when installing WebRouter as a local MCP tool.
---

# Add WebRouter Tool

Register `mcp__webrouter__search` and `mcp__webrouter__extract` for selected
groups. Search returns up to five links with titles and snippets. Extract
returns up to 12,000 characters of Markdown from one public HTTP(S) URL and
reports whether it truncated the page. Both tools identify the backend that
answered.

## Pre-flight

Run from the NanoClaw checkout on the Docker host. Use the same Docker context
and environment as the running NanoClaw host. Other runtime drivers are
outside this skill's scope.

List groups, ask which should receive WebRouter, and inspect each selection:

```bash
ncl groups list
ncl groups config get --id <group-id>
```

Use groups with the default image and no `webrouter` MCP entry, or groups
already configured by this skill. Skip a group with a different image pin or
an unrelated MCP entry named `webrouter`.

WebRouter sends each query or URL to a provider that can serve it anonymously.
Search can fall back from Nimble to Tavily, You.com, Exa, Parallel and Keenable.
Extract can fall back from Nimble to Tavily, Jina Reader, Firecrawl and
Keenable. A failed or empty attempt may send the same input to the next
provider. Use public inputs and keep account links, tokens and private
information out of queries and URLs.

The launcher preserves the gateway's HTTPS proxy and CA when the runtime
supplies them. Check that the selected group's egress policy permits the
providers you intend to use. If the gateway can inject credentials for a
provider domain, choose groups without those grants for keyless operation.
Keep egress lockdown and required gateway approvals in force.

## Build and verify the image

Layer the released WebRouter package and the two-tool stdio server onto the
installation's current agent image. The commands leave the base image intact
and use the installation-scoped `webrouter` tag. If your NanoClaw service
overrides `CONTAINER_IMAGE`, use that same base reference here.

```bash
PROJECT_ROOT="$PWD"
source setup/lib/install-slug.sh
image_base="$(container_image_base)"
base_image="${CONTAINER_IMAGE:-${image_base}:latest}"
image="${image_base}:webrouter"
skill_dir="$PWD/.claude/skills/add-webrouter-tool"

docker image inspect "$base_image" >/dev/null &&
docker build --build-arg BASE_IMAGE="$base_image" --tag "$image" "$skill_dir" &&
docker run --rm --network none \
  --mount "type=bind,source=$skill_dir/test_server.py,target=/tmp/test_server.py,readonly" \
  --entrypoint /usr/bin/env "$image" -i HOME=/opt/webrouter/home PATH=/usr/bin:/bin \
  /opt/webrouter/venv/bin/python -I /tmp/test_server.py
```

Stop if the build or offline tests fail. They check the installed MCP and
WebRouter packages, the tool schemas, synthetic credentials at the HTTP
boundary, output limits, and rejection of a non-public URL. Group registration
lives in runtime config through `ncl`, so it has no source registration to guard.

## Enable for each selected group

Use the `$image` from the build step. From a container, approval-gated
`ncl` commands return `approval-pending`. Wait for the admin's decision and
follow-up before continuing.

```bash
ncl groups config update --id <group-id> --image-tag "$image"
ncl groups config add-mcp-server --id <group-id> --name webrouter \
  --command /opt/webrouter/venv/bin/python \
  --args '["-I","/opt/webrouter/launch.py"]' --env '{}'
ncl groups restart --id <group-id>
ncl groups config get --id <group-id>
```

Confirm the image pin and a single `webrouter` registration for the group.
On the group's next turn, ask it to use WebRouter to find IANA's example
domains documentation and to extract `https://example.org/`. Check which MCP
tools the agent used and which provider answered.

Re-run the build and restart selected groups after updating the base agent
image. Keep `/add-webrouter-tool` after the base-image build in your fork's
skill recipe.

## Troubleshooting

- **Tool missing** — check the image pin and MCP entry, and restart the group.
  If a different skill has rebuilt the group's package image, resolve the
  conflicting image customizations before reapplying WebRouter.
- **No provider answered** — check gateway approvals and access to the
  configured provider hosts: `sdk.nimbleway.com`, `api.tavily.com`,
  `api.you.com`, `mcp.exa.ai`, `search.parallel.ai`, `api.keenable.ai`,
  `r.jina.ai` and `api.firecrawl.dev`. Anonymous access is subject to provider
  availability and limits. The skill accepts zero provider credentials.
- **URL refused** — use a public HTTP(S) URL. The server checks the supplied
  URL before dispatch. The backend handles any subsequent redirects.
- **Removal** — follow [REMOVE.md](REMOVE.md).
