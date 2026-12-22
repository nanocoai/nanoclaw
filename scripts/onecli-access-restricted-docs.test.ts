// The OneCLI gateway answers a request it injected nothing into with the
// upstream status (401, 403, or 400) plus a code: `not_in_session` (the vault
// has the service, but the agent group's session does not hold it),
// `no_service` (nothing stored matched the request), and others for levels,
// approvals and sessions.
// Docs that explain auth errors must key on the code, never on the status.

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const DOCS = [
  '.claude/skills/debug/SKILL.md',
  '.claude/skills/add-dial-tool/SKILL.md',
  '.claude/skills/add-dial-tool/container-skills/dial-cli/SKILL.md',
  '.claude/skills/add-onecli/payload/container/skills/onecli-gateway/SKILL.md',
];

describe.each(DOCS)('%s', (file) => {
  const doc = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const paragraphs = doc.split(/\n\s*\n/);

  it('never ties not_in_session to one status', () => {
    expect(doc).toContain('not_in_session');
    expect(doc).not.toMatch(/40[13]\s+not_in_session/);
    expect(doc).toContain('no_service');
    // The OneCLI 1.x codes are gone.
    expect(doc).not.toMatch(/access_restricted|credential_not_found|app_not_connected/);
  });

  it('reads a 401 as a stale or wrong key only when it carries none of those codes', () => {
    const sentences = paragraphs.flatMap((p) => p.split(/(?<=[.!?])\s+/));
    const staleAdvice = sentences.filter((s) => /\b401\b/.test(s) && /\b(stale|wrong|expired)\b/.test(s));
    expect(staleAdvice.length).toBeGreaterThan(0);
    for (const s of staleAdvice) expect(s).toMatch(/401`?\s+with\s+none\s+of\s+these\s+codes/);
  });
});

// The agent must not read not_in_session as something it can fix: only a
// person adds a service to its session.
const AGENT_DOCS = [
  '.claude/skills/add-onecli/payload/container/skills/onecli-gateway/SKILL.md',
  '.claude/skills/add-onecli/payload/container/skills/onecli-gateway/instructions.md',
];

describe.each(AGENT_DOCS)('%s', (file) => {
  const doc = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const notInSession = doc
    .split(/\n\s*\n/)
    .filter((p) => p.includes('not_in_session'))
    .join('\n');

  it('has a person add the service to the session', () => {
    expect(notInSession).not.toBe('');
    expect(notInSession).toMatch(/\ba\s+person\s+adds\b/);
  });
});
