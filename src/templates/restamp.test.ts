import Database from 'better-sqlite3';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_ROOT = '/tmp/nanoclaw-restamp-test';
const GROUPS_DIR = path.join(TEST_ROOT, 'groups');
const DATA_DIR = path.join(TEST_ROOT, 'data');
const TEMPLATES_DIR = path.join(TEST_ROOT, 'templates');

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  GROUPS_DIR: '/tmp/nanoclaw-restamp-test/groups',
  DATA_DIR: '/tmp/nanoclaw-restamp-test/data',
  TEMPLATES_DIR: '/tmp/nanoclaw-restamp-test/templates',
}));

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { closeDb, initTestDb, runMigrations } from '../db/index.js';
import { AnchoredDir } from '../anchored-dir.js';
import { createAgentGroup } from '../db/agent-groups.js';
import {
  ensureContainerConfig,
  getContainerConfig,
  updateContainerConfigJson,
  updateContainerConfigScalars,
} from '../db/container-configs.js';
import { configFromDb, type McpServerConfig } from '../container-config.js';
import { findTaskSessions } from '../db/sessions.js';
import { PERSONA_PREPEND_FILE } from '../group-persona.js';
import { createScheduledTask, prepareScheduledTask } from '../modules/scheduling/create.js';
import { resumeTask, updateTask } from '../mailbox/sqlite/tasks.js';
import { inboundDbPath } from '../mailbox/sqlite/paths.js';
import type { AgentGroup } from '../types.js';
import { NANOCLAW_EXTENSION_NS } from './extension.js';
import { MCP_SCHEMA_URL, PLUGIN_SCHEMA_URL } from './manifest.js';
import { createAgentFromTemplate } from './create-agent.js';
import { MAX_PLUGIN_DEPTH, MAX_PLUGIN_FILES, MAX_PLUGIN_TOTAL_BYTES } from './plugin-dir.js';
import { restampAgentFromTemplate, type RestampChange } from './restamp.js';

const TPL = path.join(TEMPLATES_DIR, 'sales', 'sdr');

function withInboundDb<T>(agentGroupId: string, sessionId: string, action: (db: Database.Database) => T): T {
  const db = new Database(inboundDbPath(agentGroupId, sessionId));
  try {
    return action(db);
  } finally {
    db.close();
  }
}

/** The v1 template every test stamps from. */
function writeTemplateV1(): void {
  fs.rmSync(TPL, { recursive: true, force: true });
  fs.mkdirSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'additional_context'), { recursive: true });
  fs.writeFileSync(path.join(TPL, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_URL, name: 'sdr' }));
  fs.writeFileSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'instructions.md'), 'You are an SDR agent.\n');
  fs.writeFileSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'playbook.md'), '# Playbook v1\n');
  fs.writeFileSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'additional_context', 'faq.md'), '# FAQ\n');
  fs.writeFileSync(
    path.join(TPL, 'mcp.json'),
    JSON.stringify({
      $schema: MCP_SCHEMA_URL,
      mcpServers: {
        hubspot: { type: 'stdio', command: 'npx', args: ['-y', '@hubspot/mcp-server'] },
        docs: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
      },
    }),
  );
  writeSkill(TPL, 'widget', 'does widget things v1');
  fs.writeFileSync(path.join(TPL, 'TROUBLESHOOTING.md'), '# When things break v1\n');
  writeTask('weekday-briefing', '0 9 * * 1-5', 'Send the weekday briefing.');
}

/** The v2 template: every plugin-owned surface changed, added, or removed. */
function writeTemplateV2(): void {
  fs.rmSync(TPL, { recursive: true, force: true });
  fs.mkdirSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'context'), { recursive: true });
  fs.writeFileSync(path.join(TPL, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_URL, name: 'sdr' }));
  fs.writeFileSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'instructions.md'), 'You are an SDR agent v2.\n');
  fs.writeFileSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'playbook.md'), '# Playbook v2\n');
  fs.writeFileSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'guide.md'), '# Guide\n');
  fs.writeFileSync(
    path.join(TPL, 'mcp.json'),
    JSON.stringify({
      $schema: MCP_SCHEMA_URL,
      mcpServers: {
        hubspot: { type: 'stdio', command: 'npx', args: ['-y', '@hubspot/mcp-server@2'] },
        search: { type: 'streamable-http', url: 'https://search.example.com/mcp' },
      },
    }),
  );
  writeSkill(TPL, 'widget', 'does widget things v2');
  writeSkill(TPL, 'lookup', 'looks things up');
  fs.writeFileSync(path.join(TPL, 'TROUBLESHOOTING.md'), '# When things break v2\n');
  writeTask('weekday-briefing', '0 8 * * 1-5', 'Send the improved weekday briefing.');
  writeTask('weekly-report', '0 9 * * 1', 'Send the weekly report.');
}

function writeSkill(root: string, name: string, description: string): void {
  const dir = path.join(root, 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n`);
}

/** Make the template a 1.1.0 plugin with these hooks. */
function writeHooks(hooks: Record<string, Array<{ command: string }>>): void {
  const schema = (file: string) => `https://agent-plugins.org/schemas/1.1.0/${file}.schema.json`;
  fs.rmSync(path.join(TPL, 'mcp.json'), { force: true }); // written for 1.0.0
  fs.writeFileSync(path.join(TPL, 'plugin.json'), JSON.stringify({ $schema: schema('plugin'), name: 'sdr' }));
  fs.writeFileSync(path.join(TPL, 'hooks.json'), JSON.stringify({ $schema: schema('hooks'), hooks }));
}

function writeTask(name: string, schedule: string, prompt: string): void {
  const dir = path.join(TPL, NANOCLAW_EXTENSION_NS, 'tasks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), `---\nschedule: "${schedule}"\n---\n\n${prompt}\n`);
}

async function servers(groupId: string): Promise<Record<string, McpServerConfig>> {
  return JSON.parse((await getContainerConfig(groupId))!.mcp_servers) as Record<string, McpServerConfig>;
}

async function liveTasks(
  groupId: string,
): Promise<Array<{ series_id: string; status: string; recurrence: string; prompt: string }>> {
  const rows: Array<{ series_id: string; status: string; recurrence: string; prompt: string }> = [];
  for (const session of await findTaskSessions(groupId)) {
    const db = new Database(inboundDbPath(groupId, session.id), { readonly: true });
    for (const row of db
      .prepare(
        "SELECT series_id, status, recurrence, content FROM messages_in WHERE kind = 'task' AND status IN ('pending', 'paused')",
      )
      .all() as Array<{ series_id: string; status: string; recurrence: string; content: string }>) {
      rows.push({ ...row, prompt: (JSON.parse(row.content) as { prompt: string }).prompt });
    }
    db.close();
  }
  return rows;
}

/** Every task series id in the group, across all rows regardless of status. */
async function allTaskSeries(groupId: string): Promise<string[]> {
  const ids = new Set<string>();
  for (const session of await findTaskSessions(groupId)) {
    const db = new Database(inboundDbPath(groupId, session.id), { readonly: true });
    for (const row of db.prepare("SELECT DISTINCT series_id FROM messages_in WHERE kind = 'task'").all() as Array<{
      series_id: string;
    }>) {
      ids.add(row.series_id);
    }
    db.close();
  }
  return [...ids];
}

function change(changes: RestampChange[], surface: RestampChange['surface'], name: string): RestampChange {
  const found = changes.find((c) => c.surface === surface && c.name === name);
  expect(found, `${surface}/${name} missing from plan`).toBeDefined();
  return found!;
}

async function stamp(): Promise<AgentGroup> {
  return (await createAgentFromTemplate('sales/sdr', { name: 'SDR' })).group;
}

const overlaySkill = (groupId: string, skill: string): string =>
  path.join(DATA_DIR, 'v2-sessions', groupId, '.claude-shared', 'skills', skill, 'SKILL.md');

/** Give the v1 widget skill a nested executable, so its overlay has a folder to swap. */
function addWidgetScript(): void {
  fs.mkdirSync(path.join(TPL, 'skills', 'widget', 'scripts'));
  fs.writeFileSync(path.join(TPL, 'skills', 'widget', 'scripts', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
}

/** Move `directory` out of the tree and leave a symlink to it, so following the link finds the same files. */
function swapForSymlink(directory: string): string {
  const outside = path.join(TEST_ROOT, `outside-${path.basename(directory)}`);
  fs.renameSync(directory, outside);
  fs.symlinkSync(outside, directory);
  return outside;
}

/**
 * Replace the directory's path after apply has pinned it, before it uses the
 * returned handle. Only apply opens with `create`; the plan's reads do not.
 */
function replaceDirectoryAfterOpen(directory: string, outside: string): string {
  const moved = `${directory}-moved`;
  const openDir = AnchoredDir.prototype.openDir;
  let replaced = false;
  vi.spyOn(AnchoredDir.prototype, 'openDir').mockImplementation(function (this: AnchoredDir, name, create) {
    const dir = openDir.call(this, name, create);
    if (!replaced && dir && create && name === path.basename(directory)) {
      replaced = true;
      fs.renameSync(directory, moved);
      fs.symlinkSync(outside, directory);
    }
    return dir;
  });
  return moved;
}

// After 3 s, writes the marker (argv[2]), then opens the FIFO (argv[1]) for
// writing every 50 ms: each open frees a read stuck on it, even one that
// started late or shared the FIFO with another reader. Stops when the test
// kills it, the FIFO is gone, or after 30 s.
const UNBLOCK_FIFO = `
  const fs = require('fs');
  const [fifo, marker] = process.argv.slice(1);
  const deadline = Date.now() + 33000;
  const unblock = () => {
    try {
      fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
    } catch (err) {
      if (err.code !== 'ENXIO') return;
    }
    if (Date.now() < deadline) setTimeout(unblock, 50);
  };
  setTimeout(() => {
    fs.writeFileSync(marker, '');
    unblock();
  }, 3000);
`;

/**
 * Run `plan` and swap `file` for a FIFO the moment the host opens or reads it,
 * by its path or through its pinned folder: the worst case of a race with the
 * container. A helper process
 * frees a read stuck on the FIFO, so a regression fails instead of hanging
 * the worker. The plan was stuck if it returned only after the helper's
 * marker. ("Did the FIFO have a reader?" misfires when another process, such
 * as a file indexer, opens the new FIFO.)
 */
async function planWithFifoSwap<T>(
  file: string,
  plan: () => Promise<T>,
): Promise<{ result: T; swapped: boolean; stuck: boolean }> {
  const marker = path.join(TEST_ROOT, 'fifo-helper-fired');
  const helpers: ChildProcess[] = [];
  const id = fs.lstatSync(file);
  // A pinned folder is addressed by an alias, so match the file itself, not its path.
  const names = (target: unknown): boolean => {
    if (typeof target !== 'string' || path.basename(target) !== path.basename(file)) return false;
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    return stat?.ino === id.ino && stat.dev === id.dev;
  };
  for (const method of ['openSync', 'readFileSync'] as const) {
    const original = fs[method] as (...args: unknown[]) => unknown;
    vi.spyOn(fs, method).mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (helpers.length === 0 && names(target)) {
        fs.rmSync(file);
        execFileSync('mkfifo', [file]);
        helpers.push(spawn(process.execPath, ['-e', UNBLOCK_FIFO, file, marker], { stdio: 'ignore' }));
      }
      return original(target, ...rest);
    }) as never);
  }
  try {
    const result = await plan();
    return { result, swapped: helpers.length > 0, stuck: fs.existsSync(marker) };
  } finally {
    for (const helper of helpers) {
      if (helper.exitCode !== null || helper.signalCode !== null) continue;
      const exited = new Promise((resolve) => helper.once('exit', resolve));
      helper.kill();
      await exited;
    }
  }
}

beforeEach(async () => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  await runMigrations(await initTestDb());
  writeTemplateV1();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeDb();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe('plugin ownership marker', () => {
  it('stamps the plugin marker on every server and pluginRoot on stdio only', async () => {
    const g = await stamp();
    const s = await servers(g.id);
    expect(s.hubspot).toMatchObject({ plugin: 'sdr', pluginRoot: '/workspace/agent/plugins/sdr' });
    expect(s.docs).toEqual({ type: 'http', url: 'https://mcp.example.com/mcp', plugin: 'sdr' });
  });

  it('never ships the marker to the container config', async () => {
    const g = await stamp();
    const config = configFromDb((await getContainerConfig(g.id))!, g);
    expect(config.mcpServers.hubspot).not.toHaveProperty('plugin');
    expect(config.mcpServers.hubspot).toHaveProperty('pluginRoot');
    expect(config.mcpServers.docs).toEqual({ type: 'http', url: 'https://mcp.example.com/mcp' });
  });
});

describe('restampAgentFromTemplate', () => {
  it('throws when the group does not carry the plugin', async () => {
    const g: AgentGroup = {
      id: 'ag-bare',
      name: 'Bare',
      folder: 'bare',
      agent_provider: null,
      created_at: new Date().toISOString(),
    };
    await createAgentGroup(g);
    await ensureContainerConfig(g.id);
    await expect(restampAgentFromTemplate('sales/sdr', g.id, { apply: false })).rejects.toThrow(
      /does not carry plugin "sdr"/,
    );
  });

  it('reports all-unchanged when the template did not change', async () => {
    const g = await stamp();
    const result = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });
    expect(result.changes.every((c) => c.action === 'unchanged')).toBe(true);
    expect(result.note).toMatch(/Nothing to apply/);
  });

  it('treats an exec-bit-only template change as an update', async () => {
    // The copier preserves the executable bit, so a chmod-only revision must
    // ship on restamp instead of comparing as byte-identical.
    const g = await stamp();
    fs.chmodSync(path.join(TPL, 'plugin.json'), 0o755);
    const result = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });
    expect(result.changes.find((c) => c.surface === 'plugin')?.action).toBe('update');
  });

  it.each(['state', 'state/./work', '.', ''])(
    'recreates a missing ${PLUGIN_DATA}/%s cwd dir even when plugin files are unchanged',
    async (sub) => {
      // The adoption path: same template ref, but the dir is absent (an older
      // engine skipped cwd servers at stamp time, or the agent deleted it).
      // plugin-data scaffold must heal without a plugin-file diff.
      fs.writeFileSync(
        path.join(TPL, 'mcp.json'),
        JSON.stringify({
          $schema: MCP_SCHEMA_URL,
          mcpServers: { hubspot: { type: 'stdio', command: 'npx', cwd: '${PLUGIN_DATA}/' + sub } },
        }),
      );
      const g = await stamp();
      const stateDir = path.join(GROUPS_DIR, g.folder, 'plugin-data', 'sdr', sub);
      fs.rmSync(stateDir, { recursive: true });

      const result = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

      expect(result.changes.find((c) => c.surface === 'plugin')?.action).toBe('unchanged');
      expect(fs.existsSync(stateDir)).toBe(true);
    },
  );

  it('names the hooks an update adds and removes', async () => {
    writeHooks({ Stop: [{ command: './hooks/check' }, { command: './hooks/old' }] });
    const g = await stamp();
    writeHooks({ Stop: [{ command: './hooks/check' }], PreToolUse: [{ command: './hooks/guard' }] });

    const { changes } = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });

    expect(changes.filter((c) => c.surface === 'hook')).toEqual([
      { surface: 'hook', name: 'PreToolUse: ./hooks/guard', action: 'create' },
      { surface: 'hook', name: 'Stop: ./hooks/check', action: 'update' }, // its script may have changed
      { surface: 'hook', name: 'Stop: ./hooks/old', action: 'remove' },
    ]);
  });

  it('dry run reports every change but mutates nothing', async () => {
    const g = await stamp();
    const groupDir = path.join(GROUPS_DIR, g.folder);
    writeTemplateV2();

    const result = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });

    expect(result.applied).toBe(false);
    expect(change(result.changes, 'persona', PERSONA_PREPEND_FILE).action).toBe('update');
    expect(change(result.changes, 'context', 'playbook.md').action).toBe('update');
    expect(change(result.changes, 'context', 'additional_context/faq.md').action).toBe('remove');
    expect(change(result.changes, 'context', 'guide.md').action).toBe('create');
    expect(change(result.changes, 'skill', 'widget').action).toBe('update');
    expect(change(result.changes, 'skill', 'lookup').action).toBe('create');
    expect(change(result.changes, 'mcp-server', 'hubspot').action).toBe('update');
    expect(change(result.changes, 'mcp-server', 'docs').action).toBe('remove');
    expect(change(result.changes, 'mcp-server', 'search').action).toBe('create');
    expect(change(result.changes, 'task', 'weekday-briefing').action).toBe('update');
    expect(change(result.changes, 'task', 'weekly-report').action).toBe('create');

    // Nothing moved: files, config, and tasks are still v1.
    expect(fs.readFileSync(path.join(groupDir, PERSONA_PREPEND_FILE), 'utf-8')).toBe('You are an SDR agent.\n');
    expect(fs.existsSync(path.join(groupDir, 'additional_context', 'faq.md'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'guide.md'))).toBe(false);
    expect((await servers(g.id)).docs).toBeDefined();
    expect((await servers(g.id)).search).toBeUndefined();
    expect(await liveTasks(g.id)).toHaveLength(1);
    expect(fs.readFileSync(path.join(groupDir, 'plugins', 'sdr', 'TROUBLESHOOTING.md'), 'utf-8')).toContain('v1');
  });

  it('applies the full update across every plugin-owned surface', async () => {
    const g = await stamp();
    const groupDir = path.join(GROUPS_DIR, g.folder);
    // Operator state that must survive: a user-added server, a workspace file,
    // an agent-authored overlay skill, plugin-data content, a resumed task.
    await updateContainerConfigJson(g.id, 'mcp_servers', {
      ...(await servers(g.id)),
      mine: { type: 'http', url: 'https://mine.example.com/mcp' },
    });
    fs.writeFileSync(path.join(groupDir, 'notes.md'), 'agent notes\n');
    fs.mkdirSync(path.dirname(overlaySkill(g.id, 'own')), { recursive: true });
    fs.writeFileSync(overlaySkill(g.id, 'own'), '---\nname: own\ndescription: agent made\n---\n');
    fs.writeFileSync(path.join(groupDir, 'plugin-data', 'sdr', 'state.json'), '{"seen": 3}\n');
    const series = (await liveTasks(g.id))[0].series_id;
    for (const session of await findTaskSessions(g.id)) {
      withInboundDb(g.id, session.id, (db) => resumeTask(db, series));
    }
    writeTemplateV2();

    const result = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

    expect(result.applied).toBe(true);
    expect(result.note).toMatch(/groups restart/);
    // Plugin dir replaced wholesale.
    expect(fs.readFileSync(path.join(groupDir, 'plugins', 'sdr', 'TROUBLESHOOTING.md'), 'utf-8')).toContain('v2');
    // Persona + context reset to the template.
    expect(fs.readFileSync(path.join(groupDir, PERSONA_PREPEND_FILE), 'utf-8')).toBe('You are an SDR agent v2.\n');
    expect(fs.readFileSync(path.join(groupDir, 'playbook.md'), 'utf-8')).toBe('# Playbook v2\n');
    expect(fs.existsSync(path.join(groupDir, 'additional_context', 'faq.md'))).toBe(false);
    expect(fs.readFileSync(path.join(groupDir, 'guide.md'), 'utf-8')).toBe('# Guide\n');
    // Skills overlay refreshed; agent-authored skill untouched.
    expect(fs.readFileSync(overlaySkill(g.id, 'widget'), 'utf-8')).toContain('v2');
    expect(fs.existsSync(overlaySkill(g.id, 'lookup'))).toBe(true);
    expect(fs.existsSync(overlaySkill(g.id, 'own'))).toBe(true);
    // MCP: plugin set swapped, user server untouched.
    const s = await servers(g.id);
    expect(s.hubspot).toMatchObject({ args: ['-y', '@hubspot/mcp-server@2'], plugin: 'sdr' });
    expect(s.docs).toBeUndefined();
    expect(s.search).toMatchObject({ type: 'http', plugin: 'sdr' });
    expect(s.mine).toEqual({ type: 'http', url: 'https://mine.example.com/mcp' });
    // Operator files survive.
    expect(fs.readFileSync(path.join(groupDir, 'notes.md'), 'utf-8')).toBe('agent notes\n');
    expect(fs.readFileSync(path.join(groupDir, 'plugin-data', 'sdr', 'state.json'), 'utf-8')).toBe('{"seen": 3}\n');
    // Tasks: definition updated in place, resumed status kept; new task paused.
    const tasks = await liveTasks(g.id);
    const briefing = tasks.find((t) => t.series_id === series)!;
    expect(briefing.status).toBe('pending');
    expect(briefing.recurrence).toBe('0 8 * * 1-5');
    expect(briefing.prompt).toBe('Send the improved weekday briefing.');
    const report = tasks.find((t) => t.series_id.startsWith('weekly-report-'))!;
    expect(report.status).toBe('paused');
  });

  it('flags locally customized files and resets them on apply', async () => {
    const g = await stamp();
    const groupDir = path.join(GROUPS_DIR, g.folder);
    fs.writeFileSync(path.join(groupDir, PERSONA_PREPEND_FILE), 'My hand-tuned persona.\n');
    fs.writeFileSync(path.join(groupDir, 'playbook.md'), '# My playbook\n');
    fs.writeFileSync(overlaySkill(g.id, 'widget'), '---\nname: widget\ndescription: my tweak\n---\n');
    writeTemplateV2();

    const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });
    expect(change(plan.changes, 'persona', PERSONA_PREPEND_FILE).customized).toBe(true);
    expect(change(plan.changes, 'context', 'playbook.md').customized).toBe(true);
    expect(change(plan.changes, 'skill', 'widget').customized).toBe(true);
    // Unmodified surfaces are not flagged.
    expect(change(plan.changes, 'context', 'guide.md').customized).toBeUndefined();

    await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });
    expect(fs.readFileSync(path.join(groupDir, PERSONA_PREPEND_FILE), 'utf-8')).toBe('You are an SDR agent v2.\n');
    expect(fs.readFileSync(path.join(groupDir, 'playbook.md'), 'utf-8')).toBe('# Playbook v2\n');
    expect(fs.readFileSync(overlaySkill(g.id, 'widget'), 'utf-8')).toContain('v2');
  });

  it('never clobbers a user-added server whose name a new plugin server takes', async () => {
    const g = await stamp();
    await updateContainerConfigJson(g.id, 'mcp_servers', {
      ...(await servers(g.id)),
      search: { type: 'http', url: 'https://mine.example.com/mcp' },
    });
    writeTemplateV2();

    const result = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

    expect(change(result.changes, 'mcp-server', 'search').action).toBe('skip');
    expect((await servers(g.id)).search).toEqual({ type: 'http', url: 'https://mine.example.com/mcp' });
  });

  it('neutralizes planted file symlinks instead of writing through them', async () => {
    const g = await stamp();
    const groupDir = path.join(GROUPS_DIR, g.folder);
    const victim = path.join(TEST_ROOT, 'victim.txt');
    fs.writeFileSync(victim, 'precious\n');
    fs.rmSync(path.join(groupDir, PERSONA_PREPEND_FILE));
    fs.symlinkSync(victim, path.join(groupDir, PERSONA_PREPEND_FILE));
    fs.rmSync(path.join(groupDir, 'playbook.md'));
    fs.symlinkSync(victim, path.join(groupDir, 'playbook.md'));
    writeTemplateV2();

    await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

    expect(fs.readFileSync(victim, 'utf-8')).toBe('precious\n');
    expect(fs.lstatSync(path.join(groupDir, PERSONA_PREPEND_FILE)).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(groupDir, PERSONA_PREPEND_FILE), 'utf-8')).toBe('You are an SDR agent v2.\n');
    expect(fs.readFileSync(path.join(groupDir, 'playbook.md'), 'utf-8')).toBe('# Playbook v2\n');
  });

  it('plans a symlinked context file as absent instead of reading through it', async () => {
    const g = await stamp();
    const groupDir = path.join(GROUPS_DIR, g.folder);
    // The link's target already holds exactly what v2 wants.
    const outside = path.join(TEST_ROOT, 'outside-playbook.md');
    fs.writeFileSync(outside, '# Playbook v2\n');
    fs.rmSync(path.join(groupDir, 'playbook.md'));
    fs.symlinkSync(outside, path.join(groupDir, 'playbook.md'));
    writeTemplateV2();

    const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });

    expect(change(plan.changes, 'context', 'playbook.md').action).toBe('create');
  });

  it('reads a context file without blocking when it turns into a FIFO', async () => {
    const g = await stamp();
    writeTemplateV2();
    const run = await planWithFifoSwap(path.join(GROUPS_DIR, g.folder, 'playbook.md'), () =>
      restampAgentFromTemplate('sales/sdr', g.id, { apply: false }),
    );

    expect(run.swapped).toBe(true);
    expect(run.stuck, 'the plan blocked on a FIFO').toBe(false);
    expect(change(run.result.changes, 'context', 'playbook.md').action).toBe('create');
  });

  it('compares a skill overlay without blocking when a file turns into a FIFO', async () => {
    const g = await stamp();
    writeTemplateV2();
    const run = await planWithFifoSwap(overlaySkill(g.id, 'widget'), () =>
      restampAgentFromTemplate('sales/sdr', g.id, { apply: false }),
    );

    expect(run.swapped).toBe(true);
    expect(run.stuck, 'the plan blocked on a FIFO').toBe(false);
    expect(change(run.result.changes, 'skill', 'widget').action).toBe('update');
  });

  it('compares a skill overlay whose entries change after the listing', async () => {
    const g = await stamp();
    const entries = AnchoredDir.prototype.entries;
    // Every listing names a file the container removed since.
    vi.spyOn(AnchoredDir.prototype, 'entries').mockImplementation(function (this: AnchoredDir) {
      return [...entries.call(this), 'gone.md'];
    });

    const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });

    expect(change(plan.changes, 'skill', 'widget').action).toBe('unchanged');
  });

  // Each link's target holds exactly what the template stamped, so a read that
  // follows the link plans "unchanged".
  it.each(['skills', 'skills/widget', 'skills/widget/scripts'])(
    'plans a skill as changed instead of reading through a symlinked %s folder',
    async (folder) => {
      addWidgetScript();
      const g = await stamp();
      swapForSymlink(path.join(DATA_DIR, 'v2-sessions', g.id, '.claude-shared', folder));

      const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });

      expect(change(plan.changes, 'skill', 'widget')).toMatchObject({ action: 'update', customized: true });
    },
  );

  it('plans a context file under a symlinked folder as absent instead of reading through it', async () => {
    const g = await stamp();
    swapForSymlink(path.join(GROUPS_DIR, g.folder, 'additional_context'));

    const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });

    expect(change(plan.changes, 'context', 'additional_context/faq.md').action).toBe('create');
  });

  it('plans a skill as changed when its folder turns into a symlink during the walk', async () => {
    addWidgetScript();
    const g = await stamp();
    const scripts = path.join(path.dirname(overlaySkill(g.id, 'widget')), 'scripts');
    const lstat = AnchoredDir.prototype.lstat;
    const overlayScripts = fs.lstatSync(scripts).ino;
    let swapped = false;
    // The walk sees a real folder, then the container replaces it before the open.
    // The template has a `scripts` folder too, so match the overlay's by inode.
    vi.spyOn(AnchoredDir.prototype, 'lstat').mockImplementation(function (this: AnchoredDir, name) {
      const stat = lstat.call(this, name);
      if (!swapped && name === 'scripts' && stat.ino === overlayScripts) {
        swapped = true;
        swapForSymlink(scripts);
      }
      return stat;
    });

    const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });

    expect(swapped).toBe(true);
    expect(change(plan.changes, 'skill', 'widget')).toMatchObject({ action: 'update', customized: true });
  });

  // Root reads any folder, so the unreadable case cannot be built.
  it.skipIf(process.getuid?.() === 0)('plans a skill with an unreadable folder as changed', async () => {
    addWidgetScript();
    const g = await stamp();
    const scripts = path.join(path.dirname(overlaySkill(g.id, 'widget')), 'scripts');
    fs.chmodSync(scripts, 0);
    try {
      const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });

      expect(change(plan.changes, 'skill', 'widget')).toMatchObject({ action: 'update', customized: true });
    } finally {
      fs.chmodSync(scripts, 0o755);
    }
  });

  it('stops walking a skill overlay nested deeper than a plugin can be', async () => {
    const g = await stamp();
    const overlay = path.dirname(overlaySkill(g.id, 'widget'));
    fs.mkdirSync(path.join(overlay, ...Array<string>(MAX_PLUGIN_DEPTH * 2).fill('deep')), { recursive: true });
    const openDir = vi.spyOn(AnchoredDir.prototype, 'openDir');

    const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });

    expect(change(plan.changes, 'skill', 'widget')).toMatchObject({ action: 'update', customized: true });
    // Two compares walk the overlay: against the new template, then the stamped copy.
    expect(openDir.mock.calls.filter(([name]) => name === 'deep')).toHaveLength(MAX_PLUGIN_DEPTH * 2);
  });

  it('stops walking a skill overlay with more entries than a plugin can hold', async () => {
    const g = await stamp();
    const overlay = path.dirname(overlaySkill(g.id, 'widget'));
    for (let i = 0; i < MAX_PLUGIN_FILES + 100; i++) fs.writeFileSync(path.join(overlay, `extra-${i}`), '');
    const lstat = vi.spyOn(AnchoredDir.prototype, 'lstat');

    const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });

    expect(change(plan.changes, 'skill', 'widget')).toMatchObject({ action: 'update', customized: true });
    const walked = lstat.mock.calls.filter(([name]) => name.startsWith('extra-')).length;
    expect(walked).toBeGreaterThan(0);
    expect(walked).toBeLessThanOrEqual(MAX_PLUGIN_FILES * 2);
  });

  it('plans a skill file larger than a plugin can be as changed without loading it', async () => {
    const g = await stamp();
    const skill = overlaySkill(g.id, 'widget');
    fs.truncateSync(skill, MAX_PLUGIN_TOTAL_BYTES + 1);
    const readSync = vi.spyOn(fs, 'readSync');

    const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });

    expect(change(plan.changes, 'skill', 'widget')).toMatchObject({ action: 'update', customized: true });
    const loaded = readSync.mock.results.reduce((sum, r) => sum + (typeof r.value === 'number' ? r.value : 0), 0);
    expect(loaded).toBeLessThan(MAX_PLUGIN_TOTAL_BYTES);
  });

  // Root reads any file, so the unreadable case cannot be built.
  it.skipIf(process.getuid?.() === 0)(
    'flags an unreadable context file as customized before replacing it',
    async () => {
      const g = await stamp();
      fs.chmodSync(path.join(GROUPS_DIR, g.folder, 'playbook.md'), 0);
      writeTemplateV2();

      const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

      expect(change(plan.changes, 'context', 'playbook.md')).toMatchObject({ action: 'create', customized: true });
      expect(fs.readFileSync(path.join(GROUPS_DIR, g.folder, 'playbook.md'), 'utf-8')).toBe('# Playbook v2\n');
    },
  );

  it('removes a dropped context file the host cannot load', async () => {
    const g = await stamp();
    const faq = path.join(GROUPS_DIR, g.folder, 'additional_context', 'faq.md');
    fs.truncateSync(faq, MAX_PLUGIN_TOTAL_BYTES + 1);
    writeTemplateV2();

    const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

    expect(change(plan.changes, 'context', 'additional_context/faq.md')).toMatchObject({
      action: 'remove',
      customized: true,
    });
    expect(fs.existsSync(faq)).toBe(false);
  });

  it('plans a skill as changed when its overlay holds a name no plugin can ship', async () => {
    const g = await stamp();
    fs.symlinkSync('/nowhere', path.join(path.dirname(overlaySkill(g.id, 'widget')), 'back\\slash'));

    const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });

    expect(change(plan.changes, 'skill', 'widget')).toMatchObject({ action: 'update', customized: true });
  });

  it('removes a dangling symlink left where a dropped skill was', async () => {
    const g = await stamp();
    const overlay = path.dirname(overlaySkill(g.id, 'widget'));
    fs.rmSync(overlay, { recursive: true });
    fs.symlinkSync('/nowhere', overlay);
    fs.rmSync(path.join(TPL, 'skills'), { recursive: true });

    const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

    expect(change(plan.changes, 'skill', 'widget')).toMatchObject({ action: 'remove', customized: true });
    expect(fs.lstatSync(overlay, { throwIfNoEntry: false })).toBeUndefined();
  });

  it('refuses to write context through a symlinked directory', async () => {
    const g = await stamp();
    const groupDir = path.join(GROUPS_DIR, g.folder);
    const outside = path.join(TEST_ROOT, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.rmSync(path.join(groupDir, 'additional_context'), { recursive: true });
    fs.symlinkSync(outside, path.join(groupDir, 'additional_context'));
    writeTemplateV2();
    // v2 keeps a file under additional_context/ so the write op fires.
    const extraDir = path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'additional_context');
    fs.mkdirSync(extraDir, { recursive: true });
    fs.writeFileSync(path.join(extraDir, 'faq.md'), '# FAQ v2\n');

    await expect(restampAgentFromTemplate('sales/sdr', g.id, { apply: true })).rejects.toThrow(/not a real directory/);
    expect(fs.existsSync(path.join(outside, 'faq.md'))).toBe(false);
  });

  it('refuses to write skills through a symlinked overlay root', async () => {
    const g = await stamp();
    const outside = path.join(TEST_ROOT, 'outside-skills');
    fs.mkdirSync(outside, { recursive: true });
    const overlayRoot = path.join(DATA_DIR, 'v2-sessions', g.id, '.claude-shared', 'skills');
    fs.rmSync(overlayRoot, { recursive: true });
    fs.symlinkSync(outside, overlayRoot);
    writeTemplateV2();

    await expect(restampAgentFromTemplate('sales/sdr', g.id, { apply: true })).rejects.toThrow(/not a real directory/);
    expect(fs.existsSync(path.join(outside, 'widget'))).toBe(false);
  });

  it.each(['create', 'update', 'remove'] as const)(
    'keeps a context %s inside the opened group directory when its path changes',
    async (action) => {
      const g = await stamp();
      const directory = path.join(GROUPS_DIR, g.folder, 'additional_context');
      const source = path.join(TPL, NANOCLAW_EXTENSION_NS, 'context', 'additional_context');
      const name = action === 'create' ? 'guide.md' : 'faq.md';
      if (action === 'remove') fs.rmSync(path.join(source, name));
      else fs.writeFileSync(path.join(source, name), '# Updated context\n');
      const outside = path.join(TEST_ROOT, 'outside-context');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'faq.md'), 'outside FAQ');
      fs.writeFileSync(path.join(outside, 'keep'), 'keep');
      const moved = replaceDirectoryAfterOpen(directory, outside);

      const result = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

      expect(change(result.changes, 'context', `additional_context/${name}`).action).toBe(action);
      expect(fs.lstatSync(directory).isSymbolicLink()).toBe(true);
      expect(fs.readdirSync(outside)).toEqual(['faq.md', 'keep']);
      expect(fs.readFileSync(path.join(outside, 'faq.md'), 'utf-8')).toBe('outside FAQ');
      expect(fs.readFileSync(path.join(outside, 'keep'), 'utf-8')).toBe('keep');
      if (action === 'remove') expect(fs.existsSync(path.join(moved, name))).toBe(false);
      else expect(fs.readFileSync(path.join(moved, name), 'utf-8')).toBe('# Updated context\n');
    },
  );

  it.each(['create', 'update', 'remove'] as const)(
    'keeps a skill %s inside the opened overlay when its path changes',
    async (action) => {
      const g = await stamp();
      const directory = path.join(DATA_DIR, 'v2-sessions', g.id, '.claude-shared', 'skills');
      const name = action === 'create' ? 'lookup' : 'widget';
      if (action === 'remove') fs.rmSync(path.join(TPL, 'skills', name), { recursive: true });
      else {
        writeSkill(TPL, name, 'updated skill');
        fs.mkdirSync(path.join(TPL, 'skills', name, 'scripts'));
        fs.writeFileSync(path.join(TPL, 'skills', name, 'scripts', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
      }
      const outside = path.join(TEST_ROOT, 'outside-overlay');
      fs.mkdirSync(path.join(outside, 'widget'), { recursive: true });
      fs.writeFileSync(path.join(outside, 'widget', 'SKILL.md'), 'outside skill');
      fs.writeFileSync(path.join(outside, 'keep'), 'keep');
      const moved = replaceDirectoryAfterOpen(directory, outside);

      const result = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

      expect(change(result.changes, 'skill', name).action).toBe(action);
      expect(fs.lstatSync(directory).isSymbolicLink()).toBe(true);
      expect(fs.readdirSync(outside)).toEqual(['keep', 'widget']);
      expect(fs.readdirSync(path.join(outside, 'widget'))).toEqual(['SKILL.md']);
      expect(fs.readFileSync(path.join(outside, 'widget', 'SKILL.md'), 'utf-8')).toBe('outside skill');
      expect(fs.readFileSync(path.join(outside, 'keep'), 'utf-8')).toBe('keep');
      if (action === 'remove') expect(fs.existsSync(path.join(moved, name))).toBe(false);
      else {
        expect(fs.readFileSync(path.join(moved, name, 'SKILL.md'), 'utf-8')).toContain('updated skill');
        expect(fs.readFileSync(path.join(moved, name, 'scripts', 'run.sh'), 'utf-8')).toBe('#!/bin/sh\n');
        expect(fs.statSync(path.join(moved, name, 'scripts', 'run.sh')).mode & 0o111).toBe(0o111);
      }
    },
  );

  it.each(['plugin-data', 'plugin-data/sdr'])(
    'creates plugin-data scaffold inside the opened %s directory when its path changes',
    async (relative) => {
      fs.writeFileSync(
        path.join(TPL, 'mcp.json'),
        JSON.stringify({
          $schema: MCP_SCHEMA_URL,
          mcpServers: { hubspot: { type: 'stdio', command: 'npx', cwd: '${PLUGIN_DATA}/state/work' } },
        }),
      );
      const g = await stamp();
      const groupDir = path.join(GROUPS_DIR, g.folder);
      fs.rmSync(path.join(groupDir, 'plugin-data', 'sdr', 'state'), { recursive: true });
      const outside = path.join(TEST_ROOT, 'outside-data');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'keep'), 'keep');
      const directory = path.join(groupDir, relative);
      const moved = replaceDirectoryAfterOpen(directory, outside);

      await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

      expect(fs.lstatSync(directory).isSymbolicLink()).toBe(true);
      expect(fs.readdirSync(outside)).toEqual(['keep']);
      expect(fs.readFileSync(path.join(outside, 'keep'), 'utf-8')).toBe('keep');
      const scaffold =
        relative === 'plugin-data' ? path.join(moved, 'sdr', 'state', 'work') : path.join(moved, 'state', 'work');
      expect(fs.statSync(scaffold).isDirectory()).toBe(true);
    },
  );

  it('refuses to create plugin-data scaffold through a symlinked directory', async () => {
    const g = await stamp();
    const directory = path.join(GROUPS_DIR, g.folder, 'plugin-data');
    const outside = path.join(TEST_ROOT, 'outside-data');
    fs.mkdirSync(outside);
    fs.rmSync(directory, { recursive: true });
    fs.symlinkSync(outside, directory);
    writeTemplateV2();

    await expect(restampAgentFromTemplate('sales/sdr', g.id, { apply: true })).rejects.toThrow(/not a real directory/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('plans over a dangling symlink in the overlay without crashing', async () => {
    const g = await stamp();
    fs.symlinkSync(
      '/nonexistent-target',
      path.join(DATA_DIR, 'v2-sessions', g.id, '.claude-shared', 'skills', 'widget', 'ghost'),
    );

    const plan = await restampAgentFromTemplate('sales/sdr', g.id, { apply: false });
    expect(change(plan.changes, 'skill', 'widget').action).toBe('unchanged');
  });

  it('skips instead of duplicating a series that is re-arming between runs', async () => {
    const g = await stamp();
    const series = (await liveTasks(g.id))[0].series_id;
    // Simulate the ≤60s window: the run completed, the sweep has not re-armed
    // the next occurrence yet (recurrence still set on the completed row).
    for (const session of await findTaskSessions(g.id)) {
      withInboundDb(g.id, session.id, (db) =>
        db.prepare("UPDATE messages_in SET status = 'completed' WHERE series_id = ?").run(series),
      );
    }
    writeTemplateV2();

    const result = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

    const row = change(result.changes, 'task', 'weekday-briefing');
    expect(row.action).toBe('skip');
    expect(row.note).toMatch(/re-arming/);
    // No duplicate series was created for the briefing; the new template task was.
    const seriesIds = (await allTaskSeries(g.id)).filter((id) => id.startsWith('weekday-briefing-'));
    expect(seriesIds).toEqual([series]);
    expect((await liveTasks(g.id)).some((t) => t.series_id.startsWith('weekly-report-'))).toBe(true);
  });

  it('deletes a dropped series even while it is re-arming', async () => {
    const g = await stamp();
    const series = (await liveTasks(g.id))[0].series_id;
    for (const session of await findTaskSessions(g.id)) {
      withInboundDb(g.id, session.id, (db) =>
        db.prepare("UPDATE messages_in SET status = 'completed' WHERE series_id = ?").run(series),
      );
    }
    writeTemplateV2();
    fs.rmSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'tasks'), { recursive: true });

    const result = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

    expect(change(result.changes, 'task', 'weekday-briefing').action).toBe('remove');
    expect(await allTaskSeries(g.id)).toEqual([]);
  });

  it('computes a changed template schedule in the pinned task timezone', async () => {
    const g = await stamp();
    await updateContainerConfigScalars(g.id, { timezone: 'UTC' });
    const [session] = await findTaskSessions(g.id);
    const [{ series_id }] = await liveTasks(g.id);
    withInboundDb(g.id, session.id, (db) => updateTask(db, series_id, { scheduleTimezone: 'Asia/Tokyo' }));
    writeTemplateV2();
    await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });
    const row = withInboundDb(g.id, session.id, (db) =>
      db
        .prepare(
          "SELECT process_after, recurrence, json_extract(content, '$.scheduleTimezone') AS zone FROM messages_in WHERE series_id = ?",
        )
        .get(series_id),
    );
    expect(row).toMatchObject({
      recurrence: '0 8 * * 1-5',
      process_after: expect.stringContaining('T23:00:00'),
      zone: 'Asia/Tokyo',
    });
  });

  it('updates the stamped series, not a newer user task with the same name', async () => {
    const g = await stamp();
    const stamped = (await liveTasks(g.id))[0].series_id;
    const prepared = prepareScheduledTask({
      name: 'weekday-briefing',
      prompt: 'My own briefing.',
      recurrence: '0 12 * * 1-5',
      timezone: 'UTC',
    });
    const mine = (await createScheduledTask(g.id, prepared, { status: 'pending' })).row.seriesId!;
    writeTemplateV2();

    await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

    const tasks = await liveTasks(g.id);
    expect(tasks.find((t) => t.series_id === mine)!.prompt).toBe('My own briefing.');
    expect(tasks.find((t) => t.series_id === stamped)!.prompt).toBe('Send the improved weekday briefing.');
  });

  it('treats a rename that preserves the slug as an update, never remove+create', async () => {
    const g = await stamp();
    const series = (await liveTasks(g.id))[0].series_id;
    writeTemplateV2();
    fs.rmSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'tasks'), { recursive: true });
    // Same slug as v1's weekday-briefing, different name casing.
    writeTask('Weekday-Briefing', '0 8 * * 1-5', 'Renamed but same series.');

    const result = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

    expect(result.changes.filter((c) => c.surface === 'task' && c.action === 'remove')).toEqual([]);
    const tasks = await liveTasks(g.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].series_id).toBe(series);
    expect(tasks[0].prompt).toBe('Renamed but same series.');
  });

  it('rejects a template whose task names collide on the truncated id slug', async () => {
    const g = await stamp();
    writeTask('a'.repeat(30), '0 9 * * *', 'One.');
    writeTask('a'.repeat(31), '0 9 * * *', 'Two.');

    await expect(restampAgentFromTemplate('sales/sdr', g.id, { apply: false })).rejects.toThrow(/collide on id slug/);
  });

  it('removes a skill and deletes a task series the new template dropped', async () => {
    const g = await stamp();
    writeTemplateV2();
    // v3 = v2 without the widget skill and without any tasks.
    fs.rmSync(path.join(TPL, 'skills', 'widget'), { recursive: true });
    fs.rmSync(path.join(TPL, NANOCLAW_EXTENSION_NS, 'tasks'), { recursive: true });

    const result = await restampAgentFromTemplate('sales/sdr', g.id, { apply: true });

    expect(change(result.changes, 'skill', 'widget').action).toBe('remove');
    expect(change(result.changes, 'task', 'weekday-briefing').action).toBe('remove');
    expect(fs.existsSync(overlaySkill(g.id, 'widget'))).toBe(false);
    expect(await liveTasks(g.id)).toHaveLength(0);
  });
});
