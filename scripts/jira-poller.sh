#!/usr/bin/env bash
# Jira high-priority issue pre-check — v2 / OneCLI gateway edition.
#
# Runs INSIDE the service-mgmt agent container as the task-script gate
# (container/agent-runner/src/scheduling/task-script.ts). The agent-runner
# executes it with `bash` before each recurring run; if the last stdout line
# is {"wakeAgent":false} the expensive Claude turn is skipped (cost guard).
#
# HTTP goes through `curl` so the OneCLI gateway injects the Jira
# Authorization header (generic secret, host api.atlassian.com). No raw
# token lives in the container — do NOT add an Authorization header here.
#
# Output contract: a single JSON line on stdout:
#   {"wakeAgent": true|false, "data": { "issues": [...], "jiraFailure"?: {...} }}
#
# Each ticket is reported once. "Reported" means a message naming it is in this
# session's outbox, so a failed agent turn is retried (three runs in a row, then
# hourly) instead of losing the alert. After three failed Jira checks in a row
# the agent is woken once to post a warning, handled the same way.
#
# This file is a copy: the live script is on the task. After editing, run:
#   ncl tasks update --id <series-id> --script "$(cat scripts/jira-poller.sh)"
set -uo pipefail

# Not https://nfive.atlassian.net: the gateway rejects tenant hosts with a 421.
export JIRA_BASE="https://api.atlassian.com/ex/jira/9b8a6ea5-7703-4887-af09-6abe76940d03"

node --input-type=module <<'EOF'
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const BASE = process.env.JIRA_BASE;
const STATE_FILE = '/workspace/.jira-poller.json';
const OUTBOX = '/workspace/outbound.db';
const HIGH_PRIORITY_IDS = ['1', '2']; // Highest=1, High=2
const FAILURES_BEFORE_WARNING = 3;
const FAST_ATTEMPTS = 3;
const SLOW_RETRY_MS = 55 * 60_000; // hourly, allowing for schedule jitter
const DEADLINE = Date.now() + 18_000; // the runner kills this script at 30 s
const WARNING_TEXT = 'Jira checks are failing';
// Trust the gateway's MITM CA if the runtime exposes it to curl.
const caArgs = process.env.NODE_EXTRA_CA_CERTS ? ['--cacert', process.env.NODE_EXTRA_CA_CERTS] : [];
const now = new Date().toISOString();
const log = (msg) => process.stderr.write(`${msg}\n`);

function jiraGet(path) {
  if (Date.now() > DEADLINE) throw new Error('out of time');
  try {
    const out = execFileSync(
      'curl',
      ['-fsS', '--max-time', '8', ...caArgs, '-H', 'Accept: application/json', `${BASE}${path}`],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return JSON.parse(out);
  } catch (err) {
    throw new Error(String(err.stderr || err.message).trim().split('\n')[0].slice(0, 200));
  }
}

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return { tickets: s.tickets ?? {}, failure: s.failure ?? null };
  } catch (err) {
    if (err.code !== 'ENOENT') log(`starting with empty state: ${err.message}`);
    return { tickets: {}, failure: null };
  }
}

function saveState(state) {
  fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state, null, 2));
  fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

let outbox;
async function sentSince(since, pattern) {
  if (!outbox) {
    outbox = [];
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(OUTBOX, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 2000');
        outbox = db.prepare('SELECT timestamp, content FROM messages_out').all();
      } finally {
        db.close();
      }
    } catch (err) {
      log(`could not read the outbox, will retry alerts: ${err.message}`);
    }
  }
  return outbox.some((m) => m.timestamp >= since && pattern.test(m.content));
}

// entry: { first, last, attempts, reported }. True when it should be (re)sent now.
async function due(entry, pattern) {
  if (!entry.first) return true;
  if (entry.reported) return false;
  if (await sentSince(entry.first, pattern)) {
    entry.reported = true;
    return false;
  }
  return entry.attempts < FAST_ATTEMPTS || Date.now() - Date.parse(entry.last) >= SLOW_RETRY_MS;
}

function markAttempt(entry) {
  entry.first ??= now;
  entry.last = now;
  entry.attempts = (entry.attempts ?? 0) + 1;
}

const state = loadState();
const issues = [];
let error = null;

try {
  const sd = jiraGet('/rest/servicedeskapi/request?requestStatus=OPEN_REQUESTS&limit=50');
  const getField = (issue, id) => (issue.requestFieldValues || []).find((f) => f.fieldId === id)?.value ?? null;
  const highPriority = (sd.values || []).filter((i) => {
    const p = getField(i, 'priority');
    return HIGH_PRIORITY_IDS.includes(String(p?.id ?? p));
  });

  for (const issue of highPriority) {
    const key = issue.issueKey;
    const entry = state.tickets[key] ?? {};
    if (!(await due(entry, new RegExp(`\\b${key}\\b`)))) continue;
    let detail;
    try {
      detail = jiraGet(`/rest/api/3/issue/${key}?fields=subtasks,summary,description,priority`);
    } catch (err) {
      error = `issue ${key}: ${err.message}`;
      continue;
    }
    // Someone is already working on issues that have subtasks.
    if ((detail.fields?.subtasks ?? []).length > 0) {
      log(`skipping ${key}: already has subtask(s)`);
      continue;
    }
    markAttempt(entry);
    state.tickets[key] = entry;
    issues.push({
      key,
      summary: detail.fields?.summary ?? getField(issue, 'summary'),
      description: detail.fields?.description ?? getField(issue, 'description'),
      priority: detail.fields?.priority?.name ?? null,
    });
  }
} catch (err) {
  error = `service desk: ${err.message}`;
}

const data = { issues };
if (error) {
  log(`Jira check failed: ${error}`);
  state.failure ??= { since: now, count: 0, warning: {} };
  state.failure.count += 1;
  const { failure } = state;
  if (failure.count >= FAILURES_BEFORE_WARNING && (await due(failure.warning, new RegExp(WARNING_TEXT, 'i')))) {
    markAttempt(failure.warning);
    data.jiraFailure = { startWith: WARNING_TEXT, failedChecks: failure.count, since: failure.since, error };
  }
} else {
  state.failure = null;
}

saveState(state);
console.log(JSON.stringify({ wakeAgent: issues.length > 0 || Boolean(data.jiraFailure), data }));
EOF
