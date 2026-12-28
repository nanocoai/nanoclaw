import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_ROOT = '/tmp/nanoclaw-create-agent-test';
const GROUPS_DIR = path.join(TEST_ROOT, 'groups');
const DATA_DIR = path.join(TEST_ROOT, 'data');
const TEMPLATES_DIR = path.join(TEST_ROOT, 'templates');

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  GROUPS_DIR: '/tmp/nanoclaw-create-agent-test/groups',
  DATA_DIR: '/tmp/nanoclaw-create-agent-test/data',
  TEMPLATES_DIR: '/tmp/nanoclaw-create-agent-test/templates',
}));

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { closeDb, getAllAgentGroups, initTestDb, runMigrations } from '../db/index.js';
import { createAgentGroup } from '../db/agent-groups.js';
import { getContainerConfig } from '../db/container-configs.js';
import { findTaskSessions } from '../db/sessions.js';
import { PERSONA_PREPEND_FILE } from '../group-persona.js';
import { inboundDbPath } from '../mailbox/sqlite/paths.js';
import { NANOCLAW_EXTENSION_NS } from './extension.js';
import { MCP_SCHEMA_URL, PLUGIN_SCHEMA_URL } from './manifest.js';
import { createAgentFromTemplate } from './create-agent.js';

const TPL = path.join(TEMPLATES_DIR, 'sales', 'sdr');

function writeTemplate(manifestExtras: Record<string, unknown> = {}): void {
  fs.mkdirSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'additional_context'), { recursive: true });
  fs.writeFileSync(
    path.join(TPL, 'plugin.json'),
    JSON.stringify({ $schema: PLUGIN_SCHEMA_URL, name: 'sdr', ...manifestExtras }),
  );
  fs.writeFileSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'instructions.md'), 'You are an SDR agent.\n');
  fs.writeFileSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'playbook.md'), '# Playbook\n');
  fs.writeFileSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'additional_context', 'faq.md'), '# FAQ\n');
  fs.writeFileSync(
    path.join(TPL, 'mcp.json'),
    JSON.stringify({
      $schema: MCP_SCHEMA_URL,
      mcpServers: {
        hubspot: { type: 'stdio', command: 'npx', args: ['-y', '@hubspot/mcp-server'], cwd: '${PLUGIN_DATA}/state' },
        search: { type: 'stdio', command: './bin/search' },
        docs: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
      },
    }),
  );
  const skillDir = path.join(TPL, 'skills', 'widget');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: widget\ndescription: does widget things\n---\n');
  fs.writeFileSync(path.join(TPL, 'TROUBLESHOOTING.md'), '# When things break\n');
}

/** Make the template a 1.1.0 plugin with these hooks. */
function writeHooks(hooks: Record<string, Array<{ command: string }>>): void {
  const schema = (file: string) => `https://agent-plugins.org/schemas/1.1.0/${file}.schema.json`;
  fs.rmSync(path.join(TPL, 'mcp.json'), { force: true }); // written for 1.0.0
  fs.writeFileSync(path.join(TPL, 'plugin.json'), JSON.stringify({ $schema: schema('plugin'), name: 'sdr' }));
  fs.writeFileSync(path.join(TPL, 'hooks.json'), JSON.stringify({ $schema: schema('hooks'), hooks }));
}

function writeTask(name: string, schedule: string, prompt: string, script?: string): void {
  const dir = path.join(TPL, NANOCLAW_EXTENSION_NS, 'tasks');
  fs.mkdirSync(dir, { recursive: true });
  const scriptBlock = script
    ? `script: |\n${script
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n')}\n`
    : '';
  fs.writeFileSync(path.join(dir, `${name}.md`), `---\nschedule: "${schedule}"\n${scriptBlock}---\n\n${prompt}\n`);
}

beforeEach(async () => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  await runMigrations(await initTestDb());
  writeTemplate();
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe('createAgentFromTemplate', () => {
  it('writes the persona prepend verbatim — no injected context refs, no .seed.md', async () => {
    const { group: g, report } = await createAgentFromTemplate('sales/sdr', { name: 'SDR Test' });

    const groupDir = path.join(GROUPS_DIR, g.folder);
    const prepend = fs.readFileSync(path.join(groupDir, PERSONA_PREPEND_FILE), 'utf-8');
    expect(prepend).toBe('You are an SDR agent.\n');
    expect(fs.existsSync(path.join(groupDir, '.seed.md'))).toBe(false);
    expect(report).toEqual([]);
    // Every creation path prefixes ids with ag-; ag- consumers (uninstaller
    // classification, dashboard session filters) rely on it.
    expect(g.id).toMatch(/^ag-/);
  });

  it('copies template skills into the group-private Claude-plane skills dir', async () => {
    const { group: g } = await createAgentFromTemplate('sales/sdr', { name: 'SDR Skills' });

    const skill = path.join(DATA_DIR, 'v2-sessions', g.id, '.claude-shared', 'skills', 'widget', 'SKILL.md');
    expect(fs.existsSync(skill)).toBe(true);
  });

  it('copies the whole plugin into plugins/<name> and provisions plugin-data/<name>', async () => {
    const { group: g } = await createAgentFromTemplate('sales/sdr', { name: 'SDR Plugin Copy' });

    const pluginDir = path.join(GROUPS_DIR, g.folder, 'plugins', 'sdr');
    // The whole-plugin copy fixes the broken-sibling-reference class of bugs:
    // files outside skills/ and the extension dir (e.g. TROUBLESHOOTING.md)
    // now exist next to the skills that reference them.
    expect(fs.existsSync(path.join(pluginDir, 'TROUBLESHOOTING.md'))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, 'plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, 'skills', 'widget', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(GROUPS_DIR, g.folder, 'plugin-data', 'sdr'))).toBe(true);
    // hubspot declares cwd ${PLUGIN_DATA}/state: the stamp pre-creates it so
    // the server's first launch doesn't die on a missing directory.
    expect(fs.existsSync(path.join(GROUPS_DIR, g.folder, 'plugin-data', 'sdr', 'state'))).toBe(true);
  });

  it('records the ownership marker on every server and pluginRoot on stdio only', async () => {
    const { group: g } = await createAgentFromTemplate('sales/sdr', { name: 'SDR Mcp' });

    const servers = JSON.parse((await getContainerConfig(g.id))!.mcp_servers);
    expect(servers.hubspot).toMatchObject({ command: 'npx', pluginRoot: '/workspace/agent/plugins/sdr' });
    expect(servers.docs).toEqual({ type: 'http', url: 'https://mcp.example.com/mcp', plugin: 'sdr' });
    // Declared cwd wins; an omitted one defaults to the plugin root (spec §7.2.1).
    expect(servers.hubspot.cwd).toBe('${PLUGIN_DATA}/state');
    expect(servers.search.cwd).toBe('${PLUGIN_ROOT}');
  });

  it('refuses a template whose task names collide on the truncated id slug', async () => {
    // Both names slug to the same 24-char prefix; the collision must surface
    // at first stamp, not on the first later restamp.
    writeTask('a'.repeat(30), '0 9 * * *', 'First.');
    writeTask(`${'a'.repeat(30)}b`, '0 9 * * *', 'Second.');

    await expect(createAgentFromTemplate('sales/sdr', { name: 'SDR Collide' })).rejects.toThrow(/collide on id slug/);
    expect(await getAllAgentGroups()).toHaveLength(0);
  });

  it('takes a fresh folder when a never-spawned group holds the name (row, no folder yet)', async () => {
    await createAgentGroup({
      id: 'ag-unspawned',
      name: 'Analyst',
      folder: 'analyst',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });

    const { group: g } = await createAgentFromTemplate('sales/sdr', { name: 'Analyst' });
    expect(g.folder).toMatch(/^analyst-[0-9a-f]{8}$/);
    expect(fs.existsSync(path.join(GROUPS_DIR, 'analyst'))).toBe(false);
  });

  it('refuses a colliding name whose suffixed folder would be too long to spawn', async () => {
    const name = 'a'.repeat(60);
    await createAgentGroup({
      id: 'ag-long',
      name,
      folder: name,
      agent_provider: null,
      created_at: new Date().toISOString(),
    });

    await expect(createAgentFromTemplate('sales/sdr', { name })).rejects.toThrow(
      `too long: 69 characters, at most 63 ("${name}" is already taken)`,
    );
    expect(await getAllAgentGroups()).toHaveLength(1);
  });

  it('writes context extras at their template-relative paths', async () => {
    const { group: g } = await createAgentFromTemplate('sales/sdr', { name: 'SDR Extras' });

    const groupDir = path.join(GROUPS_DIR, g.folder);
    expect(fs.existsSync(path.join(groupDir, 'playbook.md'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'additional_context', 'faq.md'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'context'))).toBe(false);
  });

  it('derives the display name: explicit option → extension agentName → folder leaf', async () => {
    fs.rmSync(TPL, { recursive: true, force: true });
    writeTemplate({ extensions: { [NANOCLAW_EXTENSION_NS]: { agentName: 'Sales Development Rep' } } });
    const { group: named } = await createAgentFromTemplate('sales/sdr');
    expect(named.name).toBe('Sales Development Rep');

    fs.rmSync(TPL, { recursive: true, force: true });
    writeTemplate();
    const { group: fallback } = await createAgentFromTemplate('sales/sdr');
    expect(fallback.name).toBe('sdr');

    fs.rmSync(TPL, { recursive: true, force: true });
    writeTemplate({ extensions: { [NANOCLAW_EXTENSION_NS]: { agentName: 'Ignored' } } });
    const { group: explicit } = await createAgentFromTemplate('sales/sdr', { name: 'Chosen' });
    expect(explicit.name).toBe('Chosen');
  });

  it('stamps a persona-less conformant plugin: no prepend file, group still complete', async () => {
    fs.rmSync(TPL, { recursive: true, force: true });
    fs.mkdirSync(path.join(TPL, 'skills', 'greet'), { recursive: true });
    fs.writeFileSync(path.join(TPL, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_URL, name: 'greeter' }));
    fs.writeFileSync(path.join(TPL, 'skills', 'greet', 'SKILL.md'), '---\nname: greet\ndescription: says hi\n---\n');

    const { group: g, report } = await createAgentFromTemplate('sales/sdr');

    expect(g.name).toBe('sdr'); // folder leaf, not the manifest name
    expect(fs.existsSync(path.join(GROUPS_DIR, g.folder, PERSONA_PREPEND_FILE))).toBe(false);
    expect(fs.existsSync(path.join(GROUPS_DIR, g.folder, 'plugins', 'greeter', 'plugin.json'))).toBe(true);
    expect(
      fs.existsSync(path.join(DATA_DIR, 'v2-sessions', g.id, '.claude-shared', 'skills', 'greet', 'SKILL.md')),
    ).toBe(true);
    expect(report).toEqual([]);
  });

  it('surfaces the reader report to the caller', async () => {
    fs.writeFileSync(
      path.join(TPL, 'plugin.json'),
      JSON.stringify({ $schema: PLUGIN_SCHEMA_URL, name: 'sdr', publisher: 'acme' }),
    );
    const { report } = await createAgentFromTemplate('sales/sdr', { name: 'SDR Report' });
    expect(report).toEqual([expect.stringContaining('unknown field "publisher"')]);
  });

  // Some callers refuse a template with notices; having hooks is not one.
  it('returns the hooks apart from the reader report', async () => {
    writeHooks({ Stop: [{ command: 'node' }] });
    const { report, hooks } = await createAgentFromTemplate('sales/sdr', { name: 'SDR Hooks' });
    expect(hooks).toEqual(['Stop: node']);
    expect(report).toEqual([]);
  });

  it('rejects a template containing a symlink before any group state is created', async () => {
    fs.symlinkSync('/etc/hosts', path.join(TPL, 'stolen'));

    await expect(createAgentFromTemplate('sales/sdr', { name: 'Evil' })).rejects.toThrow(/symlink/);
    expect(await getAllAgentGroups()).toEqual([]);
  });

  it('creates template tasks paused through the normal isolated task-session path', async () => {
    writeTask('weekday-briefing', '0 9 * * 1-5', 'Send the weekday briefing.');

    const { group: g } = await createAgentFromTemplate('sales/sdr', { name: 'SDR Tasks' });
    const sessions = await findTaskSessions(g.id);
    expect(sessions).toHaveLength(1);

    const db = new Database(inboundDbPath(g.id, sessions[0].id), { readonly: true });
    const row = db
      .prepare("SELECT status, recurrence, process_after, content FROM messages_in WHERE kind = 'task'")
      .get() as { status: string; recurrence: string; process_after: string; content: string };
    db.close();

    expect(row.status).toBe('paused');
    expect(row.recurrence).toBe('0 9 * * 1-5');
    expect(new Date(row.process_after).getTime()).toBeGreaterThan(Date.now());
    expect(JSON.parse(row.content)).toMatchObject({
      prompt: 'Send the weekday briefing.',
      script: null,
      originSessionId: null,
    });
    expect(fs.existsSync(path.join(GROUPS_DIR, g.folder, 'tasks', 'weekday-briefing.md'))).toBe(false);
  });

  it('stamps a valid timezone onto the config row and grounds template task first runs in it', async () => {
    writeTask('daily-digest', '0 9 * * *', 'Send the digest.');

    const { group: g } = await createAgentFromTemplate('sales/sdr', { name: 'SDR TZ', timezone: 'Asia/Tokyo' });
    expect((await getContainerConfig(g.id))?.timezone).toBe('Asia/Tokyo');

    const sessions = await findTaskSessions(g.id);
    const db = new Database(inboundDbPath(g.id, sessions[0].id), { readonly: true });
    const row = db.prepare("SELECT process_after FROM messages_in WHERE kind = 'task'").get() as {
      process_after: string;
    };
    db.close();

    // 09:00 in Tokyo (no DST) is always 00:00 UTC. A first run computed in the
    // install-global timezone would only produce this if the test host itself
    // ran in JST.
    expect(row.process_after).toMatch(/T00:00:00/);
  });

  it("stamps the given provider onto the config row (a sub-agent takes its creator's)", async () => {
    writeTemplate();
    const { group } = await createAgentFromTemplate('sales/sdr', { provider: 'codex' });
    expect((await getContainerConfig(group.id))?.provider).toBe('codex');
  });

  it('ignores an invalid timezone — the group follows the install default', async () => {
    const { group: g } = await createAgentFromTemplate('sales/sdr', { name: 'SDR Bad TZ', timezone: 'Not/AZone' });
    expect((await getContainerConfig(g.id))?.timezone).toBeNull();
  });

  it('forwards multiline scripts unchanged through the shared task creation path', async () => {
    const script = 'count=2\necho \'{"wakeAgent": true, "data": {"count": 2}}\'';
    writeTask('alert-watch', '*/15 * * * *', 'Investigate new alerts.', script);

    const { group: g } = await createAgentFromTemplate('sales/sdr', { name: 'Scripted Tasks' });
    const sessions = await findTaskSessions(g.id);
    expect(sessions).toHaveLength(1);

    const db = new Database(inboundDbPath(g.id, sessions[0].id), { readonly: true });
    const row = db.prepare("SELECT status, recurrence, content FROM messages_in WHERE kind = 'task'").get() as {
      status: string;
      recurrence: string;
      content: string;
    };
    db.close();

    expect(row.status).toBe('paused');
    expect(row.recurrence).toBe('*/15 * * * *');
    expect(JSON.parse(row.content)).toMatchObject({
      script: `${script}\n`,
      originSessionId: null,
    });
  });

  it.each([
    ['invalid cron', 'not a cron', /invalid --recurrence/],
    ['too-frequent cron', '* * * * *', /has not been scheduled/],
  ])('rejects %s before creating the agent group', async (_case, schedule, expected) => {
    writeTask('broken', schedule, 'Never created.');

    await expect(createAgentFromTemplate('sales/sdr', { name: 'Broken Tasks' })).rejects.toThrow(expected);
    expect(await getAllAgentGroups()).toEqual([]);
    expect(fs.existsSync(path.join(GROUPS_DIR, 'broken-tasks'))).toBe(false);
  });
});
