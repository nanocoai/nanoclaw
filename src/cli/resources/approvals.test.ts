/**
 * `ncl approvals` must expose every status the host writes to
 * pending_approvals, including the "Reject with reason…" hold, so a
 * `--status` filter and the help text agree with the rows that exist.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

import {
  initTestDb,
  closeDb,
  runMigrations,
  createAgentGroup,
  ensureContainerConfig,
  updateContainerConfigScalars,
} from '../../db/index.js';
import { createPendingApproval, markApprovalAwaitingReason } from '../../db/sessions.js';
import { registerResourceHelpCommands } from '../commands/help.js';
import { dispatch } from '../dispatch.js';
import { getResource } from '../crud.js';
// Side-effect import: registers the `approvals-*` commands.
import './approvals.js';

registerResourceHelpCommands();

describe('approvals CLI status enum', () => {
  beforeEach(async () => {
    await runMigrations(await initTestDb());
  });

  afterEach(async () => {
    await closeDb();
  });

  it('accepts exactly the statuses the host writes', () => {
    const column = getResource('approvals')!.columns.find((c) => c.name === 'status')!;
    expect(column.enum).toEqual(['pending', 'approved', 'rejected', 'expired', 'awaiting_reason']);
  });

  it('lists a row parked in awaiting_reason by the host', async () => {
    await createPendingApproval({
      approval_id: 'apr-1',
      request_id: 'apr-1',
      action: 'test.action',
      payload: '{}',
      created_at: new Date().toISOString(),
      title: 'Test approval',
      options_json: '[]',
    });
    expect(await markApprovalAwaitingReason('apr-1', new Date(Date.now() + 60_000).toISOString())).toBe(true);
    await createPendingApproval({
      approval_id: 'apr-2',
      request_id: 'apr-2',
      action: 'test.action',
      payload: '{}',
      created_at: new Date().toISOString(),
      title: 'Still pending',
      options_json: '[]',
    });

    const resp = await dispatch(
      { id: 'req-1', command: 'approvals-list', args: { status: 'awaiting_reason' } },
      { caller: 'host' },
    );
    if (!resp.ok) throw new Error(resp.error.message);
    expect((resp.data as Array<{ approval_id: string; status: string }>).map((r) => r.approval_id)).toEqual(['apr-1']);
  });

  it('help lists awaiting_reason as a status value', async () => {
    const resp = await dispatch({ id: 'req-2', command: 'approvals-help', args: {} }, { caller: 'host' });
    if (!resp.ok) throw new Error(resp.error.message);
    expect(String(resp.data)).toContain('values: pending | approved | rejected | expired | awaiting_reason');
  });

  it('denies approvals list and get to global-scope agents while allowing host callers', async () => {
    const now = new Date().toISOString();
    await createAgentGroup({
      id: 'ag-global',
      name: 'Global Agent',
      folder: 'global-agent',
      agent_provider: null,
      created_at: now,
    });
    await ensureContainerConfig('ag-global');
    await updateContainerConfigScalars('ag-global', { cli_scope: 'global' });
    await createPendingApproval({
      approval_id: 'apr-secret',
      request_id: 'apr-secret',
      action: 'test.action',
      payload: JSON.stringify({ secret: 'top-secret' }),
      created_at: now,
      title: 'Secret approval',
      options_json: '[]',
    });

    const agentCtx = {
      caller: 'agent' as const,
      sessionId: 'sess-global',
      agentGroupId: 'ag-global',
      messagingGroupId: 'mg-global',
    };
    for (const [command, args] of [
      ['approvals-list', {}],
      ['approvals-get', { id: 'apr-secret' }],
    ] as const) {
      const resp = await dispatch({ id: `req-deny-${command}`, command, args }, agentCtx);
      expect(resp.ok).toBe(false);
      if (!resp.ok) {
        expect(resp.error.code).toBe('forbidden');
        expect(resp.error.message).toContain('operator-only');
      }
    }

    const hostList = await dispatch({ id: 'req-host-list', command: 'approvals-list', args: {} }, { caller: 'host' });
    expect(hostList.ok).toBe(true);
    if (hostList.ok) {
      expect((hostList.data as Array<{ approval_id: string }>).map((r) => r.approval_id)).toEqual(['apr-secret']);
    }
    const hostGet = await dispatch(
      { id: 'req-host-get', command: 'approvals-get', args: { id: 'apr-secret' } },
      { caller: 'host' },
    );
    expect(hostGet.ok).toBe(true);
    if (hostGet.ok) {
      expect((hostGet.data as { approval_id: string }).approval_id).toBe('apr-secret');
    }
  });
});
