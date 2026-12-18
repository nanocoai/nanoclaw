/**
 * Test doubles for the scripts' tests: a OneCLI connection with an in-memory
 * vault, and errors shaped like the SDK's OneCLIApiError. The tests run from a
 * plain checkout, without the SDK installed, so nothing here imports it.
 */
import { vi } from 'vitest';

import type { OneCLIConnection } from './onecli-api.js';

export interface FakeService {
  id: string;
  name: string;
  kind: 'app' | 'api_key' | 'llm_key';
  app: string | null;
  hosts: string[];
  version: number;
  permissionSummary: { service: 'allow' | 'ask' | 'never' | null; allow: number; ask: number; never: number };
}

export const service = (fields: Partial<FakeService> & Pick<FakeService, 'id' | 'name'>): FakeService => ({
  kind: 'api_key',
  app: null,
  hosts: [],
  version: 1,
  permissionSummary: { service: 'allow', allow: 0, ask: 0, never: 0 },
  ...fields,
});

/** An answer from the API, as the SDK throws it. */
export const apiFailure = (statusCode: number, code = 'ERROR', issue?: string) =>
  Object.assign(new Error(`status ${statusCode}`), {
    statusCode,
    code,
    details: issue ? [{ issue }] : [],
  });

async function* each<T>(rows: T[]): AsyncGenerator<T> {
  for (const row of rows) yield row;
}

/** Services by vault; `create` adds to the first vault given (or `vault-1`). */
export function fakeConnection(
  vaults: Record<string, FakeService[]> = { 'vault-1': [] },
  vaultId = Object.keys(vaults)[0],
) {
  let next = 1;
  const services = {
    iterate: vi.fn((vault: string) => each(vaults[vault] ?? [])),
    create: vi.fn(
      async (
        vault: string,
        body: { name?: string; kind: FakeService['kind']; provider?: string; hostPattern?: string; value?: string },
      ) => {
        const created = service({
          id: `created-${next++}`,
          name: body.name ?? `generated-${next}`,
          kind: body.kind,
          app: body.provider ?? null,
          hosts: body.hostPattern ? [body.hostPattern] : [],
        });
        (vaults[vault] ??= []).push(created);
        return created;
      },
    ),
    setValue: vi.fn(async () => undefined),
    delete: vi.fn(async (id: string) => {
      for (const rows of Object.values(vaults)) {
        const at = rows.findIndex((row) => row.id === id);
        if (at >= 0) rows.splice(at, 1);
      }
    }),
    update: vi.fn(async (id: string, body: { name?: string }) => {
      const row = Object.values(vaults)
        .flat()
        .find((candidate) => candidate.id === id);
      if (row && body.name) row.name = body.name;
      return row;
    }),
    getPermissions: vi.fn(),
    setPermissions: vi.fn(),
  };
  const agentSessions = {
    addService: vi.fn(async () => undefined),
    removeService: vi.fn(async () => undefined),
    iterate: vi.fn(() => each<unknown>([])),
  };
  const client = { services, agentSessions, vaults: {}, approvals: {} };
  const connection = { client, url: 'http://onecli.test', vaultId } as unknown as OneCLIConnection;
  return { connection, services, agentSessions, vaults };
}
