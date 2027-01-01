/**
 * Dependency guard for the CalDAV MCP server.
 *
 * `caldav-mcp` is a globally installed CLI, so neither an import nor a typecheck can
 * detect its removal. Per-group MCP registration is runtime DB state.
 */
import fs from 'fs';
import path from 'path';

import { expect, it } from 'vitest';

it('pins caldav-mcp to an exact version in the agent image', () => {
  const file = path.join(__dirname, '..', 'container', 'cli-tools.json');
  const tools = JSON.parse(fs.readFileSync(file, 'utf8')) as Array<{ name: string; version: string }>;
  expect(tools.find((tool) => tool.name === 'caldav-mcp')?.version).toMatch(/^\d+\.\d+\.\d+$/);
});
