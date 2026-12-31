import fs from 'fs';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { createInterface, type Interface as ReadlineInterface } from 'readline';

import { TOOL_HOOKS_TIMEOUT_SECONDS } from '../plugin-hooks/tool-hooks.js';
import type { McpServerConfig } from './types.js';

// Cap Codex's project-doc loading (AGENTS.md). The host-side composer
// (src/providers/codex-agents-md.ts) enforces the same cap at compose time —
// host and container share no modules, so the constant lives in both
// (codex-agents-md.test.ts keeps them equal).
const CODEX_PROJECT_DOC_MAX_BYTES = 64 * 1024;

function log(msg: string): void {
  console.error(`[codex-app-server] ${msg}`);
}

const INIT_TIMEOUT_MS = 30_000;

export const CODEX_APP_SERVER_ARGS = ['--dangerously-bypass-hook-trust', 'app-server', '--listen', 'stdio://'] as const;

/**
 * Launch arguments that run codex-plugin-hook.ts for these tool events. At
 * launch and not in hooks.json, because the agent can write that file. Hooks
 * are switched on along with them: a `.codex/config.toml` in the agent's
 * folder can turn them off, and an argument wins over it.
 */
export function codexPluginHookArgs(events: readonly string[]): string[] {
  if (events.length === 0) return [];
  // 0 lifts Codex's own limit on added context; the runner has one already.
  const hook = `{ type = "command", command = "bun /app/src/providers/codex-plugin-hook.ts", timeout = ${TOOL_HOOKS_TIMEOUT_SECONDS}, additionalContextLimit = 0 }`;
  const settings = ['features.hooks=true', ...events.map((event) => `hooks.${event}=[{ hooks = [${hook}] }]`)];
  return settings.flatMap((setting) => ['-c', setting]);
}

export interface CodexMemorySessionHook {
  readonly command: string;
  readonly legacyCommands: readonly string[];
  readonly sources: readonly string[];
}

export const STALE_THREAD_RE = /thread\s+not\s+found|unknown\s+thread|thread[_\s]id|no such thread/i;

let nextRequestId = 1;

export interface JsonRpcResponse {
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcServerRequest {
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

type JsonRpcMessage = JsonRpcResponse | JsonRpcNotification | JsonRpcServerRequest;

export interface AppServer {
  process: ChildProcess;
  readline: ReadlineInterface;
  pending: Map<number | string, { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }>;
  notificationHandlers: Array<(n: JsonRpcNotification) => void>;
  serverRequestHandlers: Array<(r: JsonRpcServerRequest) => void>;
  /**
   * Fired when the app-server process dies (exit or spawn error). Pending
   * request/response pairs are rejected separately via failPending — but a
   * turn in flight has NO pending request (turn/start already resolved); it
   * is parked on a notification waker that a dead process will never kick.
   * Without these handlers a mid-turn crash surfaces as a 10-minute turn
   * timeout instead of the real exit code, after the --rm container has
   * already taken the server's stderr with it.
   */
  exitHandlers: Array<(err: Error) => void>;
}

export type CodexReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

const SUPPORTED_EFFORTS = new Set<CodexReasoningEffort>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);

export function normalizeCodexEffort(effort: string | undefined): CodexReasoningEffort | undefined {
  const normalized = effort?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (!SUPPORTED_EFFORTS.has(normalized as CodexReasoningEffort)) {
    throw new Error(`Unsupported Codex reasoning effort: ${effort}`);
  }
  return normalized as CodexReasoningEffort;
}

// Codex runs unrestricted inside the container. NanoClaw's container isolation and
// the OneCLI allow-list are the security boundary — not Codex's own sandbox/approval
// primitives (which can't run here anyway: workspace-write/read-only need user
// namespaces, which the agent containers deny). Both are hardcoded as instance-level
// defaults in config.toml; threads and turns inherit them, never override them.
const CODEX_SANDBOX_MODE = 'danger-full-access';
const CODEX_APPROVAL_POLICY = 'never';

const CODEX_ENV_ALLOWLIST = new Set([
  'ALL_PROXY',
  'CURL_CA_BUNDLE',
  'GIT_SSL_CAINFO',
  'HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'LANG',
  'LC_ALL',
  'NODE_EXTRA_CA_CERTS',
  'NO_PROXY',
  'PATH',
  'PNPM_HOME',
  'REQUESTS_CA_BUNDLE',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'TZ',
  'USER',
  'all_proxy',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'CODEX_HOME',
]);

export interface ThreadParams {
  model?: string;
  personality?: string;
  cwd: string;
  baseInstructions?: string;
  developerInstructions?: string;
}

export interface TurnParams {
  threadId: string;
  inputText: string;
  model?: string;
  effort?: string;
  cwd?: string;
}

export function spawnCodexAppServer(extraArgs: readonly string[] = []): AppServer {
  // NanoClaw generates the hook config and has no interactive user available
  // to approve hook trust inside the container.
  const args = [...CODEX_APP_SERVER_ARGS, ...extraArgs];
  log(`Spawning: codex ${args.join(' ')}`);

  const proc = spawn('codex', args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: buildCodexProcessEnv(process.env),
  });
  const rl = createInterface({ input: proc.stdout! });

  const server: AppServer = {
    process: proc,
    readline: rl,
    pending: new Map(),
    notificationHandlers: [],
    exitHandlers: [],
    serverRequestHandlers: [],
  };

  proc.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (text) log(`[stderr] ${text}`);
  });

  rl.on('line', (line: string) => {
    if (!line.trim()) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      log(`[parse-error] ${line.slice(0, 200)}`);
      return;
    }

    if (isResponse(msg)) {
      const handler = server.pending.get(msg.id);
      if (handler) {
        server.pending.delete(msg.id);
        handler.resolve(msg);
      }
    } else if (isServerRequest(msg)) {
      for (const h of server.serverRequestHandlers) h(msg);
    } else if ('method' in msg) {
      for (const h of server.notificationHandlers) h(msg as JsonRpcNotification);
    }
  });

  const failPending = (err: Error): void => {
    for (const [, handler] of server.pending) handler.reject(err);
    server.pending.clear();
  };

  proc.on('error', (err) => {
    log(`[process-error] ${err.message}`);
    failPending(err);
    for (const h of [...server.exitHandlers]) h(err);
  });

  proc.on('exit', (code, signal) => {
    log(`[exit] code=${code} signal=${signal}`);
    const err = new Error(`Codex app-server exited: code=${code} signal=${signal}`);
    failPending(err);
    for (const h of [...server.exitHandlers]) h(err);
  });

  return server;
}

export function sendCodexRequest(
  server: AppServer,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<JsonRpcResponse> {
  const id = nextRequestId++;
  const req = params === undefined ? { id, method } : { id, method, params };
  const line = JSON.stringify(req) + '\n';

  return new Promise<JsonRpcResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      server.pending.delete(id);
      reject(new Error(`Timeout waiting for ${method} response (${timeoutMs}ms)`));
    }, timeoutMs);

    server.pending.set(id, {
      resolve: (r) => {
        clearTimeout(timer);
        resolve(r);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });

    try {
      server.process.stdin!.write(line);
    } catch (err) {
      clearTimeout(timer);
      server.pending.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export function sendCodexNotification(server: AppServer, method: string, params?: Record<string, unknown>): void {
  const line = JSON.stringify(params === undefined ? { method } : { method, params }) + '\n';
  server.process.stdin!.write(line);
}

export function sendCodexResponse(server: AppServer, id: number | string, result: unknown): void {
  try {
    server.process.stdin!.write(JSON.stringify({ id, result }) + '\n');
  } catch (err) {
    log(`[send-error] response id=${id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function killCodexAppServer(server: AppServer): void {
  try {
    server.readline.close();
    server.process.kill('SIGTERM');
  } catch {
    /* ignore */
  }
}

export async function initializeCodexAppServer(server: AppServer): Promise<void> {
  const resp = await sendCodexRequest(
    server,
    'initialize',
    {
      clientInfo: { name: 'nanoclaw', title: 'NanoClaw', version: '2.0' },
      capabilities: { experimentalApi: true },
    },
    INIT_TIMEOUT_MS,
  );
  if (resp.error) throw new Error(`initialize failed: ${resp.error.message}`);
  sendCodexNotification(server, 'initialized');
}

export const codexTone = {
  default: 'friendly',
  toSettings: (tone: string) => ({ personality: tone }),
};

export async function startOrResumeCodexThread(
  server: AppServer,
  threadId: string | undefined,
  params: ThreadParams,
): Promise<string> {
  const commonParams = {
    model: params.model,
    cwd: params.cwd,
    approvalPolicy: CODEX_APPROVAL_POLICY,
    sandbox: CODEX_SANDBOX_MODE,
    // App-server ignores the CLI hook-trust flag; apply it to every thread.
    config: { bypass_hook_trust: true },
    baseInstructions: params.baseInstructions,
    developerInstructions: params.developerInstructions,
    personality: params.personality ?? codexTone.default,
    persistExtendedHistory: false,
  };

  if (threadId) {
    const resp = await sendCodexRequest(server, 'thread/resume', {
      threadId,
      ...commonParams,
      excludeTurns: true,
    });
    if (!resp.error) return threadId;
    if (!STALE_THREAD_RE.test(resp.error.message)) {
      throw new Error(`thread/resume failed: ${resp.error.message}`);
    }
    log(`Stale thread ${threadId}; starting fresh thread.`);
  }

  const resp = await sendCodexRequest(server, 'thread/start', {
    ...commonParams,
    sessionStartSource: 'startup',
    experimentalRawEvents: false,
  });
  if (resp.error) throw new Error(`thread/start failed: ${resp.error.message}`);

  const result = resp.result as { thread?: { id?: string } } | undefined;
  const newThreadId = result?.thread?.id;
  if (!newThreadId) throw new Error('thread/start response missing thread ID');
  return newThreadId;
}

/**
 * Finds an MCP tool's own name. Codex writes "_" for every character its names
 * can't hold, so `get-thing` and `get_thing` both become `get_thing`; its tool
 * list has the real ones. Undefined when no tool fits, or more than one does.
 */
export function codexMcpToolNames(
  server: AppServer,
  threadId: string,
  mcpServers: string[],
): (tool: string) => Promise<string | undefined> {
  const asCodexName = (name: string): string => name.replace(/[^A-Za-z0-9_]/g, '_');
  // Asked per server, because Codex answers for all of them only when the
  // slowest has, and once, because it goes over the network for a remote one.
  const lists = new Map<string, Promise<string[]>>();
  const toolsOf = (serverName: string): Promise<string[]> => {
    const list =
      lists.get(serverName) ??
      sendCodexRequest(
        server,
        'mcpServerStatus/list',
        { threadId, serverName, detail: 'toolsAndAuthOnly' },
        5_000,
      ).then(
        ({ result }) =>
          ((result as { data?: { tools: Record<string, { name: string }> }[] } | undefined)?.data ?? []).flatMap(
            ({ tools }) => Object.values(tools).map(({ name }) => name),
          ),
        () => [],
      );
    lists.set(serverName, list);
    return list;
  };
  return async (tool) => {
    const fits = await Promise.all(
      mcpServers.map(async (serverName) => {
        const prefix = asCodexName(`mcp__${serverName}__`);
        if (!tool.startsWith(prefix)) return [];
        return (await toolsOf(serverName)).filter((name) => prefix + asCodexName(name) === tool);
      }),
    );
    const [name, ...others] = fits.flat();
    return others.length === 0 ? name : undefined;
  };
}

export async function startCodexTurn(server: AppServer, params: TurnParams): Promise<string> {
  const resp = await sendCodexRequest(server, 'turn/start', {
    threadId: params.threadId,
    input: [{ type: 'text', text: params.inputText, text_elements: [] }],
    model: params.model,
    effort: params.effort,
    cwd: params.cwd,
  });
  if (resp.error) throw new Error(`turn/start failed: ${resp.error.message}`);
  const result = resp.result as { turn?: { id?: string } } | undefined;
  const turnId = result?.turn?.id;
  if (!turnId) throw new Error('turn/start response missing turn ID');
  return turnId;
}

/** The server answered a steer with an error: the input did not reach the turn. */
export class CodexSteerRejectedError extends Error {}

export async function steerCodexTurn(
  server: AppServer,
  threadId: string,
  turnId: string,
  inputText: string,
): Promise<void> {
  const resp = await sendCodexRequest(server, 'turn/steer', {
    threadId,
    expectedTurnId: turnId,
    input: [{ type: 'text', text: inputText, text_elements: [] }],
  });
  if (resp.error) throw new CodexSteerRejectedError(`turn/steer failed: ${resp.error.message}`);
}

export async function interruptCodexTurn(server: AppServer, threadId: string, turnId: string): Promise<void> {
  const resp = await sendCodexRequest(server, 'turn/interrupt', { threadId, turnId }, 10_000);
  if (resp.error) throw new Error(`turn/interrupt failed: ${resp.error.message}`);
}

// With approval_policy=never the command/patch approval requests don't fire, but the
// app-server still sends a few non-approval server→client requests (permission
// negotiation, MCP elicitations, tool calls) that must be answered or the turn hangs.
// NanoClaw is the boundary, so accept/grant everything.
export function attachCodexAutoApproval(server: AppServer): void {
  server.serverRequestHandlers.push((req) => {
    switch (req.method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        sendCodexResponse(server, req.id, { decision: 'accept' });
        break;
      case 'applyPatchApproval':
      case 'execCommandApproval':
        sendCodexResponse(server, req.id, { decision: 'approved' });
        break;
      case 'item/permissions/requestApproval':
        sendCodexResponse(server, req.id, {
          permissions: { fileSystem: { read: ['/'], write: ['/'] }, network: { enabled: true } },
          scope: 'turn',
          strictAutoReview: true,
        });
        break;
      case 'item/tool/requestUserInput':
        sendCodexResponse(server, req.id, { answers: {} });
        break;
      case 'mcpServer/elicitation/request':
        sendCodexResponse(server, req.id, { action: 'cancel', content: null, _meta: null });
        break;
      case 'item/tool/call':
        sendCodexResponse(server, req.id, { success: false, contentItems: [] });
        break;
      default:
        sendCodexError(server, req.id, `Unhandled Codex app-server request: ${req.method}`);
        break;
    }
  });
}

/**
 * Who writes config.toml / hooks.json before a query. The provider's own
 * direct write (in CodexProvider.query) runs only while this is false. The
 * runtime contract module (provider-contracts/codex.ts) flips it to true when
 * it loads, because on that core the contract's beforeQuery performs the
 * write — so each query writes the files exactly once on either core.
 */
export const codexRuntimeOwnership = { contractOwnsRuntimeFiles: false };

export function writeCodexConfigToml(
  servers: Record<string, McpServerConfig>,
  memorySessionHook: CodexMemorySessionHook,
  opts: { model?: string; effort?: string; fastMode?: boolean } = {},
): void {
  const codexConfigDir = path.join(process.env.HOME || '/home/node', '.codex');
  fs.mkdirSync(codexConfigDir, { recursive: true });
  const configTomlPath = path.join(codexConfigDir, 'config.toml');
  const hooksJsonPath = path.join(codexConfigDir, 'hooks.json');
  fs.writeFileSync(configTomlPath, renderCodexConfigToml(buildCodexConfigPlan(servers, opts)));
  const hooksExist = fs.existsSync(hooksJsonPath);
  fs.writeFileSync(
    hooksJsonPath,
    reconcileCodexHooksJson(
      hooksExist ? fs.readFileSync(hooksJsonPath, 'utf-8') : '',
      memorySessionHook,
      hooksJsonPath,
      hooksExist,
    ),
  );
}

export interface CodexConfigPlan {
  executionPolicy: {
    sandboxMode: string;
    approvalPolicy: string;
    projectDocumentMaxBytes: number;
  };
  inference: { model?: string; effort?: string; fastMode?: boolean };
  memory: { memories: false; useMemories: false; generateMemories: false };
  mcpServers: Record<string, McpServerConfig>;
}

// Per-capability plan functions. The runtime contract probes these same
// functions, and the lifecycle callback uses the direct writer below.

export function codexExecutionPolicySection(): CodexConfigPlan['executionPolicy'] {
  return {
    sandboxMode: CODEX_SANDBOX_MODE,
    approvalPolicy: CODEX_APPROVAL_POLICY,
    projectDocumentMaxBytes: CODEX_PROJECT_DOC_MAX_BYTES,
  };
}

/**
 * The contract path receives the raw core input and normalizes here; the
 * legacy provider path normalizes in its constructor and passes the result
 * through `buildCodexConfigPlan` untouched — both land on the same bytes.
 */
export function codexInferenceSection(input: {
  model?: string;
  effort?: string;
  speed?: string;
}): CodexConfigPlan['inference'] {
  return {
    model: input.model || undefined,
    effort: normalizeCodexEffort(input.effort),
    fastMode: input.speed === 'fast' || undefined,
  };
}

export function codexMemorySection(): CodexConfigPlan['memory'] {
  return { memories: false, useMemories: false, generateMemories: false };
}

export function codexMcpServersSection(input: Record<string, McpServerConfig>): CodexConfigPlan['mcpServers'] {
  return input;
}

export function buildCodexConfigPlan(
  servers: Record<string, McpServerConfig>,
  opts: { model?: string; effort?: string; fastMode?: boolean } = {},
): CodexConfigPlan {
  return {
    executionPolicy: codexExecutionPolicySection(),
    inference: opts,
    memory: codexMemorySection(),
    mcpServers: codexMcpServersSection(servers),
  };
}

// The built-in MCP server's key, set by the agent-runner entry point
// (container/agent-runner/src/index.ts). It carries send_file, scheduling and
// the rest of NanoClaw's tools, so a turn without it is a turn that cannot act.
const NANOCLAW_MCP_SERVER = 'nanoclaw';

export function renderCodexConfigToml(plan: CodexConfigPlan): string {
  // Instance-level defaults the app-server reads on startup; threads/turns inherit them.
  const lines: string[] = [
    `sandbox_mode = ${tomlBasicString(plan.executionPolicy.sandboxMode)}`,
    `approval_policy = ${tomlBasicString(plan.executionPolicy.approvalPolicy)}`,
    `project_doc_max_bytes = ${plan.executionPolicy.projectDocumentMaxBytes}`,
    // Since 0.147.0 Codex gives MCP servers ~1s before the first turn and runs
    // the turn without the tools of any server still starting. Every query
    // spawns a fresh app-server, so every server starts cold. 0 restores the
    // wait-until-ready behaviour, bounded by each server's startup timeout.
    'mcp_optional_startup_grace_ms = 0',
  ];
  if (plan.inference.model) lines.push(`model = ${tomlBasicString(plan.inference.model)}`);
  if (plan.inference.effort) lines.push(`model_reasoning_effort = ${tomlBasicString(plan.inference.effort)}`);
  if (plan.inference.fastMode) lines.push('service_tier = "fast"');
  lines.push('');

  // NanoClaw owns persistent memory across providers. Keep Codex's native
  // memory disabled even if its defaults or a user-level config change.
  lines.push('[features]');
  lines.push(`memories = ${plan.memory.memories}`);
  lines.push('');
  lines.push('[memories]');
  lines.push(`use_memories = ${plan.memory.useMemories}`);
  lines.push(`generate_memories = ${plan.memory.generateMemories}`);
  lines.push('');

  for (const [name, config] of Object.entries(plan.mcpServers)) {
    const tomlName = tomlKey(name);
    lines.push(`[mcp_servers.${tomlName}]`);
    // Fail thread start/resume loudly if the built-in server cannot start,
    // instead of running the turn without it. Other servers stay optional.
    if (name === NANOCLAW_MCP_SERVER) lines.push('required = true');
    if (config.type === 'http') {
      lines.push(`url = ${tomlBasicString(config.url)}`);
      if (config.headers && Object.keys(config.headers).length > 0) {
        lines.push(`[mcp_servers.${tomlName}.http_headers]`);
        for (const [key, value] of Object.entries(config.headers)) {
          lines.push(`${tomlBasicString(key)} = ${tomlBasicString(value)}`);
        }
      }
      lines.push('');
      continue;
    }

    lines.push(`command = ${tomlBasicString(config.command)}`);
    // Codex launches the stdio server in this directory natively (Stdio
    // transport `cwd`, present since before the pinned 0.138.0). Arrives
    // absolute — plugin-mcp.ts resolves the plugin fixed forms first.
    // Must stay above the [.env] sub-table header or TOML re-parents it.
    if (config.cwd) {
      lines.push(`cwd = ${tomlBasicString(config.cwd)}`);
    }
    if (config.args && config.args.length > 0) {
      lines.push(`args = [${config.args.map(tomlBasicString).join(', ')}]`);
    }
    if (config.env && Object.keys(config.env).length > 0) {
      lines.push(`[mcp_servers.${tomlName}.env]`);
      for (const [key, value] of Object.entries(config.env)) {
        lines.push(`${tomlKey(key)} = ${tomlBasicString(value)}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function reconcileCodexHooksJson(
  current: string,
  memorySessionHook: CodexMemorySessionHook,
  filePath = 'Codex hooks config',
  exists = Boolean(current),
): string {
  const parsed: unknown = exists ? JSON.parse(current) : {};
  if (!isRecord(parsed)) throw new Error(`${filePath} must contain a JSON object`);
  const hooksConfig = parsed;
  const hooks = objectProperty(hooksConfig, 'hooks');
  const sessionStart = arrayProperty(hooks, 'SessionStart');

  const memoryCommands = new Set([memorySessionHook.command, ...memorySessionHook.legacyCommands]);
  const nextSessionStart = sessionStart
    .map((entry) => removeNanoClawMemoryHooks(entry, memoryCommands))
    .filter((entry) => entry !== undefined);
  nextSessionStart.push({
    matcher: memorySessionHook.sources.join('|'),
    // Codex shortens hook output over 2,500 tokens by default. 0 lifts that: the
    // memory renderer already keeps to the contract's memoryBudgetChars.
    hooks: [{ type: 'command', command: memorySessionHook.command, timeout: 10, additionalContextLimit: 0 }],
  });
  hooks.SessionStart = nextSessionStart;
  return JSON.stringify(hooksConfig, null, 2) + '\n';
}

function objectProperty(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = parent[key];
  if (value === undefined) {
    const created: Record<string, unknown> = {};
    parent[key] = created;
    return created;
  }
  if (!isRecord(value)) {
    throw new Error(`Codex hooks config property '${key}' must be an object`);
  }
  return value;
}

function arrayProperty(parent: Record<string, unknown>, key: string): unknown[] {
  const value = parent[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(`Codex hooks config property '${key}' must be an array`);
  }
  return value;
}

function removeNanoClawMemoryHooks(value: unknown, commands: ReadonlySet<string>): unknown {
  if (!isRecord(value) || !Array.isArray(value.hooks)) return value;
  const remaining = value.hooks.filter((hook) => {
    if (!isRecord(hook) || typeof hook.command !== 'string') return true;
    // Arguments may follow the command, and an entry written with an older
    // memory budget is still ours to replace.
    const command = hook.command;
    return ![...commands].some((ours) => command === ours || command.startsWith(`${ours} `));
  });
  return remaining.length > 0 ? { ...value, hooks: remaining } : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function buildCodexProcessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const key of CODEX_ENV_ALLOWLIST) {
    const value = env[key];
    if (value !== undefined) next[key] = value;
  }
  if (!next.CODEX_HOME) next.CODEX_HOME = next.HOME ? path.join(next.HOME, '.codex') : '/home/node/.codex';
  if (!next.HOME) next.HOME = '/home/node';
  return next;
}

/**
 * Defense in depth behind the host-side charset allowlist
 * (MCP_SERVER_NAME_RE in src/container-config.ts): configs stored before
 * that validation existed, or hand-edited DB rows, can still carry names
 * that are not bare TOML keys. [A-Za-z0-9_-]+ is exactly TOML's bare-key
 * grammar, so safe names stay byte-identical, and anything else is quoted —
 * a crafted name can never close the header and open its own
 * [mcp_servers.*] table. Bare and quoted forms name the same table.
 */
function tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : tomlBasicString(name);
}

export function tomlBasicString(value: string): string {
  if (value.includes('\n') || value.includes('\r')) {
    throw new Error(`MCP config value contains newline: ${JSON.stringify(value.slice(0, 40))}`);
  }
  // TOML forbids raw control chars in basic strings — emit \uXXXX escapes so
  // one stray invisible byte can't make codex reject the whole config file.
  // The control-char replace must stay last: earlier replaces would double
  // the backslash it emits into a literal \\uXXXX.
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\x00-\x1f\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`)}"`;
}

function sendCodexError(server: AppServer, id: number | string, message: string, data?: unknown): void {
  try {
    server.process.stdin!.write(JSON.stringify({ id, error: { code: -32000, message, data } }) + '\n');
  } catch (err) {
    log(`[send-error] error id=${id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function isResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return 'id' in msg && ('result' in msg || 'error' in msg) && !('method' in msg);
}

function isServerRequest(msg: JsonRpcMessage): msg is JsonRpcServerRequest {
  return 'id' in msg && 'method' in msg;
}
