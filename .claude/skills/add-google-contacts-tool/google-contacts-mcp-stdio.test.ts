/**
 * Runs the bundled Google Contacts MCP server the way an agent does (`bun run`, stdio)
 * against a fake People API. Red if the server file, the MCP SDK or zod is missing or
 * incompatible. Registration is per-group runtime state, so there is no source line to guard.
 */
import path from 'path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, beforeEach, expect, it } from 'bun:test';

interface Call {
  method: string;
  path: string;
  params: URLSearchParams;
  auth: string | null;
  body?: Record<string, unknown>;
}

const calls: Call[] = [];
let status = 200;
const ada = {
  resourceName: 'people/c1',
  etag: 'etag-1',
  names: [{ displayName: 'Ada King Lovelace', givenName: 'Ada', middleName: 'King', familyName: 'Lovelace' }],
  emailAddresses: [{ value: 'ada@example.com' }],
  organizations: [{ name: 'Analytical', title: 'Engineer' }, { name: 'Second' }],
};

const api = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const text = await req.text();
    calls.push({
      method: req.method,
      path: url.pathname,
      params: url.searchParams,
      auth: req.headers.get('authorization'),
      body: text ? JSON.parse(text) : undefined,
    });
    if (status !== 200) return Response.json({ error: { message: 'denied' } }, { status });
    if (url.pathname.endsWith(':searchContacts')) return Response.json({ results: [{ person: ada }] });
    if (url.pathname.endsWith('/connections')) return Response.json({ connections: [ada] });
    return Response.json(ada);
  },
});

const client = new Client({ name: 'test', version: '1.0.0' });
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  return { isError: Boolean(result.isError), text: result.content[0].text };
};

beforeAll(async () => {
  await client.connect(
    new StdioClientTransport({
      command: 'bun',
      args: ['run', path.join(import.meta.dir, 'google-contacts-mcp-stdio.ts')],
      env: { PATH: process.env.PATH ?? '', GOOGLE_CONTACTS_API_BASE: `http://127.0.0.1:${api.port}` },
      stderr: 'ignore',
    }),
  );
});
beforeEach(() => {
  calls.length = 0;
  status = 200;
});
afterAll(async () => {
  await client.close();
  await api.stop(true);
});

it('offers the seven contact tools', async () => {
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual([
    'create_contact',
    'delete_contact',
    'get_contact',
    'list_contacts',
    'search_contacts',
    'search_other_contacts',
    'update_contact',
  ]);
});

it('sends only the placeholder credential, for the gateway to replace', async () => {
  const { text } = await call('search_contacts', { query: 'ada' });
  expect(text).toContain('Ada King Lovelace');
  expect(text).toContain('people/c1');
  expect(calls.map(({ auth }) => auth)).toEqual(['Bearer onecli-managed', 'Bearer onecli-managed']);
});

it('keeps the parts of a name and organization that an update does not mention', async () => {
  await call('update_contact', { resource_name: 'people/c1', family_name: 'Byron', job_title: 'Countess' });
  const patch = calls.find(({ method }) => method === 'PATCH')!;
  expect(patch.path).toBe('/people/c1:updateContact');
  expect(patch.params.get('updatePersonFields')).toBe('names,organizations');
  expect(patch.body).toEqual({
    etag: 'etag-1',
    names: [{ givenName: 'Ada', middleName: 'King', familyName: 'Byron' }],
    organizations: [{ name: 'Analytical', title: 'Countess' }, { name: 'Second' }],
  });
});

it('refuses a resource name that is not a contact id, before any request', async () => {
  for (const resource_name of ['people/../x', 'people/c1?alt=x', 'otherContacts/c1']) {
    const result = await call('delete_contact', { resource_name }).catch((err) => ({
      isError: true,
      text: String(err),
    }));
    expect(result.isError).toBe(true);
  }
  expect(calls).toEqual([]);
});

it('says what to check in OneCLI when the token is not injected', async () => {
  status = 401;
  const { isError, text } = await call('list_contacts');
  expect(isError).toBe(true);
  expect(text).toContain('denied');
  expect(text).toContain('attached to this agent');
});
