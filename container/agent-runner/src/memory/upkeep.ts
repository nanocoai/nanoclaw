import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

import {
  INSTRUCTIONS_BUDGET_CHARS,
  INSTRUCTIONS_PREPEND_FILE,
  MEMORY_DEFINITION_FILE,
  MEMORY_HOOK_BUDGET_CHARS,
  MEMORY_INDEX_FILE,
  MEMORY_SECTION_OVERHEAD_CHARS,
  readContextFile,
} from './context-files.js';

/** In the workspace, because every session of the agent shares it. */
const RECORD_DIR = '.upkeep';
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Ask the agent to look after an always-loaded file that outgrew its budget.
 * It runs as a one-off scheduled task: a silent session of its own on every
 * provider, so no chat waits for it or spends context on it.
 */
export function requestUpkeep(baseDir: string, memoryBudget = MEMORY_HOOK_BUDGET_CHARS): void {
  const chars = (name: string): number => readContextFile(path.join(baseDir, name))?.chars ?? 0;

  const index = chars(MEMORY_INDEX_FILE);
  const definition = chars(MEMORY_DEFINITION_FILE);
  const memoryIsOver = index + definition + MEMORY_SECTION_OVERHEAD_CHARS > memoryBudget;
  // Memory is being cut meanwhile, so this one comes back daily.
  if (isDue(baseDir, 'tidy-memory', memoryIsOver, DAY_MS)) {
    createTask(baseDir, 'tidy-memory', DAY_MS, memoryPrompt(index, definition, memoryBudget));
  }

  // This one writes to memory too, so it waits until memory fits.
  if (memoryIsOver) return;
  const instructions = chars(INSTRUCTIONS_PREPEND_FILE);
  if (isDue(baseDir, 'review-instructions', instructions > INSTRUCTIONS_BUDGET_CHARS, 7 * DAY_MS)) {
    createTask(baseDir, 'review-instructions', 7 * DAY_MS, instructionsPrompt(instructions));
  }
}

function createTask(baseDir: string, name: string, everyMs: number, prompt: string): void {
  // --top-level: it is not about the thread whose answer happened to come before it.
  const args = ['tasks', 'create', '--name', name, '--process-after', new Date().toISOString(), '--top-level'];
  // From '/': bun reads its settings from the folder it starts in, and conversations can write to the workspace.
  const child = spawn('ncl', [...args, '--prompt', prompt], { cwd: '/', stdio: ['ignore', 'ignore', 'inherit'] });
  // There is no task, so ask again in an hour.
  const retrySoon = (): void => {
    const at = new Date(Date.now() - everyMs + HOUR_MS);
    fs.utimes(path.join(baseDir, RECORD_DIR, name), at, at, () => {});
  };
  child.on('error', (err) => {
    console.error(`[upkeep] Could not request ${name}: ${err.message}`);
    retrySoon();
  });
  // 1 is a refusal. After a timeout (2) there may be a task.
  child.on('exit', (code) => {
    if (code === 1) retrySoon();
  });
}

/**
 * True for the one session that gets to request this upkeep now. A file that
 * fits again clears the record, so outgrowing the budget later counts at once.
 */
function isDue(baseDir: string, name: string, isOver: boolean, everyMs: number): boolean {
  const record = path.join(baseDir, RECORD_DIR, name);
  try {
    const requestedAt = fs.statSync(record, { throwIfNoEntry: false })?.mtimeMs;
    if (requestedAt !== undefined && (!isOver || Date.now() - requestedAt >= everyMs)) fs.rmSync(record);
    if (!isOver) return false;
    fs.mkdirSync(path.dirname(record), { recursive: true });
    // 'wx' fails if the file exists, so only one of several sessions gets past it.
    fs.writeFileSync(record, '', { flag: 'wx' });
    return true;
  } catch {
    // Already requested, or the workspace cannot hold the record. Staying quiet
    // is the safe side: an unrecorded request would repeat after every answer.
    return false;
  }
}

const fmt = (n: number): string => n.toLocaleString('en-US');

function memoryPrompt(index: number, definition: number, budget: number): string {
  return `It is time to look after your own memory. Nobody asked for this, so nobody is waiting for an answer.

${MEMORY_INDEX_FILE} (${fmt(index)} characters) and ${MEMORY_DEFINITION_FILE} (${fmt(definition)}) load at every startup and after every compaction. Together they are over the ${fmt(budget)} that fit, so part of them is cut and you start without it.

Reorganize them so they fit with some room to grow and nothing is lost. Core Memory keeps who the user is and every rule or hard limit that applies across conversations. Word them briefly without changing how strict they are or who they cover, and keep the original wording on a linked page. Everything else moves to the linked page it belongs to, with a line in the index that says when to open it. Save the linked pages first, then the shorter file. Your other conversations share these files and may be using them now, so read them again right before you edit.

This is routine upkeep, so it needs no message. If fitting would mean dropping something that may still matter, or moving a rule out of Core Memory, leave it in place, ask the person who manages you, and note in memory that you asked, so you ask only once. If you cannot tell which chat is theirs, leave yourself a line in memory to raise it when you next talk to them.`;
}

function instructionsPrompt(chars: number): string {
  return `It is time to look after your standing instructions. Nobody asked for this, so nobody is waiting for an answer.

${INSTRUCTIONS_PREPEND_FILE} is ${fmt(chars)} characters, over its budget of ${fmt(INSTRUCTIONS_BUDGET_CHARS)}. It loads into every conversation, so its size leaves you less room to work and brings compaction sooner.

It holds your role, your persona and what the user asked of you, so its meaning is theirs to change. On your own, move out facts that belong in memory and remove exact repeats. Your other conversations share these files, so read them again right before you edit. If it is still over, send the person who manages you a short message that suggests specific edits, such as rules that contradict each other or a procedure that could live in a linked file. They will answer in your chat with them, so note in memory what you suggested, and apply only what they approve. If you cannot tell which chat is theirs, leave yourself a line in memory to raise it when you next talk to them. If memory says you already suggested this or they chose to keep the file as it is, leave it be.`;
}
