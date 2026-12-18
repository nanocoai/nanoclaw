import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readSessionRecord, updateSessionRecord } from '../payload/src/gateway-providers/onecli-sessions.js';
import { apiFailure, fakeConnection, service } from './fake-onecli.js';
import { changeGrant, listGrants, parseGrantArgs, serviceLevel } from './grant.js';

let root: string;
const data = () => path.join(root, 'data');
const groups = [
  { id: 'ag-main', name: 'main', provider: 'claude' },
  { id: 'ag-ops', name: 'ops', provider: 'codex' },
];
const tavily = service({ id: 'svc-tavily', name: 'Tavily', hosts: ['api.tavily.com'] });
const session = (id: string) => ({ id, token: 'oc_agent_fixture', vaultId: 'vault-1' });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-grant-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('parseGrantArgs', () => {
  it('reads each action', () => {
    expect(parseGrantArgs(['list'])).toMatchObject({ action: 'list', groups: [], allGroups: false, tools: [] });
    expect(parseGrantArgs(['add', 'Tavily', '--group', 'ag-main', '--group', 'ag-ops'])).toMatchObject({
      action: 'add',
      service: 'Tavily',
      groups: ['ag-main', 'ag-ops'],
    });
    expect(parseGrantArgs(['remove', 'svc-tavily', '--all-groups'])).toMatchObject({
      action: 'remove',
      allGroups: true,
    });
    expect(parseGrantArgs(['level', 'GitHub', 'ask', '--tool', 'delete_repo=never'])).toMatchObject({
      action: 'level',
      service: 'GitHub',
      level: 'ask',
      tools: [{ tool: 'delete_repo', level: 'never' }],
    });
    expect(parseGrantArgs(['level', 'GitHub'])).toMatchObject({ level: undefined, tools: [] });
  });

  it('refuses incomplete or unknown arguments', () => {
    expect(() => parseGrantArgs([])).toThrow(/usage/);
    expect(() => parseGrantArgs(['grant'])).toThrow(/usage/);
    expect(() => parseGrantArgs(['add', 'Tavily'])).toThrow(/--group/);
    expect(() => parseGrantArgs(['add', '--all-groups'])).toThrow(/needs a service/);
    expect(() => parseGrantArgs(['add', 'Tavily', '--group'])).toThrow(/needs an agent group id/);
    expect(() => parseGrantArgs(['add', 'Tavily', 'extra', '--all-groups'])).toThrow(/unexpected argument: extra/);
    expect(() => parseGrantArgs(['add', 'Tavily', '--tool', 'x=allow', '--all-groups'])).toThrow(/unexpected/);
    expect(() => parseGrantArgs(['level'])).toThrow(/usage/);
    expect(() => parseGrantArgs(['level', 'GitHub', 'sometimes'])).toThrow(/unexpected argument: sometimes/);
    expect(() => parseGrantArgs(['level', 'GitHub', '--tool', 'x=maybe', 'ask'])).toThrow(/--tool needs/);
    expect(() => parseGrantArgs(['level', 'GitHub', '--tool', 'x=ask'])).toThrow(/needs the service level/);
  });
});

describe('changeGrant', () => {
  it('records a grant and adds it to the live session', async () => {
    const { connection, agentSessions } = fakeConnection({ 'vault-1': [tavily] });
    await updateSessionRecord(data(), (record) => {
      record.groups['ag-main'] = { session: session('sess-main'), grants: [] };
    });
    const result = await changeGrant(connection, parseGrantArgs(['add', 'Tavily', '--all-groups']), groups, root);
    expect(result).toEqual([
      { group: 'ag-main', service: 'svc-tavily', session: 'sess-main', changed: true },
      { group: 'ag-ops', service: 'svc-tavily', session: null, changed: true },
    ]);
    expect(agentSessions.addService).toHaveBeenCalledExactlyOnceWith('sess-main', 'svc-tavily');
    const record = readSessionRecord(data());
    expect(record.groups['ag-main'].grants).toEqual(['svc-tavily']);
    expect(record.groups['ag-ops'].grants).toEqual(['svc-tavily']);

    const again = await changeGrant(
      connection,
      parseGrantArgs(['add', 'svc-tavily', '--group', 'ag-ops']),
      groups,
      root,
    );
    expect(again[0].changed).toBe(false);
    expect(readSessionRecord(data()).groups['ag-ops'].grants).toEqual(['svc-tavily']);
  });

  it('resolves the service in the group’s own vault', async () => {
    const other = service({ id: 'svc-other', name: 'Tavily' });
    const { connection } = fakeConnection({ 'vault-1': [tavily], 'vault-2': [other] });
    await updateSessionRecord(data(), (record) => {
      record.groups['ag-ops'] = { vaultId: 'vault-2', grants: [] };
    });
    const [result] = await changeGrant(
      connection,
      parseGrantArgs(['add', 'Tavily', '--group', 'ag-ops']),
      groups,
      root,
    );
    expect(result.service).toBe('svc-other');
  });

  it.each([404, 409])('removes the grant when the ended session answers %i', async (status) => {
    const { connection, agentSessions } = fakeConnection({ 'vault-1': [tavily] });
    await updateSessionRecord(data(), (record) => {
      record.groups['ag-main'] = { session: session('sess-old'), grants: ['svc-tavily'] };
    });
    agentSessions.removeService.mockRejectedValueOnce(apiFailure(status));
    const [result] = await changeGrant(
      connection,
      parseGrantArgs(['remove', 'Tavily', '--group', 'ag-main']),
      groups,
      root,
    );
    expect(result).toEqual({ group: 'ag-main', service: 'svc-tavily', session: 'sess-old', changed: true });
    expect(readSessionRecord(data()).groups['ag-main'].grants).toEqual([]);
  });

  it('keeps the record unchanged when the session refuses for another reason', async () => {
    const { connection, agentSessions } = fakeConnection({ 'vault-1': [tavily] });
    await updateSessionRecord(data(), (record) => {
      record.groups['ag-main'] = { session: session('sess-main'), grants: ['svc-tavily'] };
    });
    agentSessions.removeService.mockRejectedValueOnce(apiFailure(403, 'FORBIDDEN'));
    await expect(
      changeGrant(connection, parseGrantArgs(['remove', 'Tavily', '--group', 'ag-main']), groups, root),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(readSessionRecord(data()).groups['ag-main'].grants).toEqual(['svc-tavily']);
  });

  it('refuses unknown groups, missing and ambiguous services', async () => {
    const { connection } = fakeConnection({
      'vault-1': [tavily, service({ id: 'svc-2', name: 'Twin' }), service({ id: 'svc-3', name: 'Twin' })],
    });
    await expect(
      changeGrant(connection, parseGrantArgs(['add', 'Tavily', '--group', 'ag-gone']), groups, root),
    ).rejects.toThrow(/Unknown agent group: ag-gone/);
    await expect(
      changeGrant(connection, parseGrantArgs(['add', 'Missing', '--group', 'ag-main']), groups, root),
    ).rejects.toThrow(/No service Missing/);
    await expect(
      changeGrant(connection, parseGrantArgs(['add', 'Twin', '--group', 'ag-main']), groups, root),
    ).rejects.toThrow(/More than one service/);
    expect(readSessionRecord(data()).groups).toEqual({});
  });
});

describe('serviceLevel', () => {
  it('keeps the levels of tools not named and prints the result', async () => {
    const github = service({ id: 'svc-gh', name: 'GitHub', kind: 'app', app: 'github' });
    const { connection, services } = fakeConnection({ 'vault-1': [github] });
    services.getPermissions.mockResolvedValue({
      service: 'allow',
      tools: [
        { tool: 'list_repos', name: 'List repositories', level: 'allow' },
        { tool: 'delete_repo', name: 'Delete a repository', level: 'ask' },
        { tool: 'create_issue', name: 'Create an issue', level: null },
      ],
    });
    services.setPermissions.mockResolvedValue({
      service: 'ask',
      tools: [{ tool: 'delete_repo', name: 'Delete a repository', level: 'never' }],
    });
    const out = await serviceLevel(
      connection,
      parseGrantArgs(['level', 'GitHub', 'ask', '--tool', 'delete_repo=never']),
    );
    expect(services.setPermissions).toHaveBeenCalledExactlyOnceWith('svc-gh', {
      service: 'ask',
      tools: [
        { tool: 'list_repos', level: 'allow' },
        { tool: 'delete_repo', level: 'never' },
      ],
    });
    expect(out).toEqual({
      service: 'svc-gh',
      name: 'GitHub',
      level: 'ask',
      tools: [{ tool: 'delete_repo', name: 'Delete a repository', level: 'never' }],
    });
  });

  it('only reads without a level', async () => {
    const { connection, services } = fakeConnection({ 'vault-1': [tavily] });
    services.getPermissions.mockResolvedValue({ service: null, tools: [] });
    expect(await serviceLevel(connection, parseGrantArgs(['level', 'Tavily']))).toMatchObject({ level: null });
    expect(services.setPermissions).not.toHaveBeenCalled();
  });
});

it('lists services and each group’s vault, session and grants', async () => {
  const { connection } = fakeConnection({ 'vault-1': [tavily] });
  await updateSessionRecord(data(), (record) => {
    record.groups['ag-main'] = { session: session('sess-main'), grants: ['svc-tavily'] };
    record.groups['ag-ops'] = { vaultId: 'vault-2', grants: [] };
  });
  const out = await listGrants(connection, groups, root);
  expect(out.services).toEqual([{ id: 'svc-tavily', name: 'Tavily', kind: 'api_key', host: 'api.tavily.com' }]);
  expect(out.groups).toEqual([
    { id: 'ag-main', name: 'main', provider: 'claude', vault: 'vault-1', session: 'sess-main', grants: ['svc-tavily'] },
    { id: 'ag-ops', name: 'ops', provider: 'codex', vault: 'vault-2', session: null, grants: [] },
  ]);
  expect(JSON.stringify(out)).not.toContain('oc_agent_');
});
