---
name: self-customize
description: Customize your own agent by adding capabilities, installing packages, adding MCP servers, or editing memory and standing instructions. Use when the user asks you to add a feature, install a tool, or modify how you work. Changes to NanoClaw source code or the Dockerfile must be applied by an operator on the host.
---

# Self-Customization

You can modify your own environment. Different kinds of changes have different workflows.

## Decision Tree

**What needs to change?**

- **Memory or standing instructions** → Edit `memory/` or `instructions.prepend.md` directly, no approval needed. The workspace is persisted on the host. The composed provider document (`CLAUDE.md` or `AGENTS.md`) is regenerated every spawn and must not be edited.
- **System package (apt) or global npm package** → `install_packages`. Requires admin approval. On approval, your agent group's image is rebuilt and your container restarts automatically. It does not change any other agent group's image.
- **MCP server** → `add_mcp_server`. Requires admin approval. On approval, container restarts with the new server wired up (no rebuild — bun runs TS directly).
- **NanoClaw source code or Dockerfile** → Cannot be changed from inside a container. Propose the change to the user (see below).
- **A new specialist capability** → `create_agent` to spin up a dedicated agent for it.

## Workflow: Source Code Changes

`/app/src` is mounted read-only in every agent container, including agents you create with `create_agent`. You can read the runner source, but an operator must apply changes on the host.

1. Read the relevant files under `/app/src`. The Dockerfile is not mounted, so describe a Dockerfile change in words.
2. Write the proposed change to a file in `/workspace/agent/`. Keep it small enough to review.
3. Send the file to the user with `send_file`, and explain what it changes and why.
4. Tell the user that an operator must review and apply it on the host. The runner source is shared by all agent groups, so the change affects every agent on this install.

## Example: Adding a New MCP Tool to Yourself

User: "Can you add a tool for reading RSS feeds?"

1. Check [mcp.so](https://mcp.so) for an existing RSS MCP server
2. If one exists → `add_mcp_server({ name: "rss", command: "npx", args: ["some-rss-mcp"] })` → admin approves → container restarts with the new server → done
3. If nothing suitable exists → propose the new tool as a source change (see "Workflow: Source Code Changes" above). An operator applies it on the host; it is not picked up from inside the container.

## Example: Installing a System Tool

User: "Can you transcribe audio?"

1. Check what's available — `which ffmpeg` (likely not installed in base image)
2. Decide approach: `@xenova/transformers` (npm, workspace-local) or `whisper.cpp` (apt + compile)
3. For persistent system tool: `install_packages({ apt: ["ffmpeg"], npm: ["@xenova/transformers"], reason: "Audio transcription for voice messages" })`
4. Wait for admin approval — on approve, the image is rebuilt and your container is restarted automatically
5. Test the new capability once the container restarts

## When NOT to Self-Customize

- **The change is for a one-off task** — just do it in your workspace, don't modify the container
- **The request is ambiguous** — ask the user what they actually need before creating agents or requesting installs
- **You don't know if it will work** — prototype in your workspace first (`pnpm install` in `/workspace/agent/`), then promote to container-level install if it proves useful
