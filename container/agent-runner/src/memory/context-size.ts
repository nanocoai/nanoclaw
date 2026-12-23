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

/** Where a note's time is kept: in the workspace, because every session of the agent shares it. */
const NOTES_DIR = '.context-size';
/** Long enough for one session to finish before another is asked. */
const MEMORY_NOTE_EVERY_MS = 30 * 60_000;
/** Its fix waits for the user, so once a day for the whole agent. */
const INSTRUCTIONS_NOTE_EVERY_MS = 24 * 60 * 60_000;

/**
 * A note for the agent about an always-loaded file that outgrew its budget, or
 * undefined when they all fit or a session of this agent got the note recently.
 * Taking a note starts its interval, so call this only when it will be sent.
 */
export function takeContextSizeNote(baseDir: string, memoryBudget = MEMORY_HOOK_BUDGET_CHARS): string | undefined {
  const chars = (name: string): number => readContextFile(path.join(baseDir, name))?.chars ?? 0;

  const index = chars(MEMORY_INDEX_FILE);
  const definition = chars(MEMORY_DEFINITION_FILE);
  if (
    index + definition + MEMORY_SECTION_OVERHEAD_CHARS > memoryBudget &&
    claimNote(baseDir, 'memory', MEMORY_NOTE_EVERY_MS)
  ) {
    return memoryNote(index, definition, memoryBudget);
  }

  const instructions = chars(INSTRUCTIONS_PREPEND_FILE);
  if (instructions > INSTRUCTIONS_BUDGET_CHARS && claimNote(baseDir, 'instructions', INSTRUCTIONS_NOTE_EVERY_MS)) {
    return instructionsNote(instructions);
  }
  return undefined;
}

/** True for the one session that gets to send this note now. */
function claimNote(baseDir: string, name: string, everyMs: number): boolean {
  const file = path.join(baseDir, NOTES_DIR, name);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const last = fs.lstatSync(file, { throwIfNoEntry: false });
    if (last && Date.now() - last.mtimeMs < everyMs) return false;
    if (last) fs.unlinkSync(file);
    // 'wx' lets only one of several sessions create it.
    fs.writeFileSync(file, '', { flag: 'wx' });
    return true;
  } catch {
    // Another session won, or the workspace cannot hold the claim. Staying
    // quiet is the safe side: an unclaimed note would repeat every turn.
    return false;
  }
}

const fmt = (n: number): string => n.toLocaleString('en-US');

function memoryNote(index: number, definition: number, budget: number): string {
  return `<system>Nobody is waiting on this turn. It is time for you to look after your own memory.

${MEMORY_INDEX_FILE} (${fmt(index)} characters) and ${MEMORY_DEFINITION_FILE} (${fmt(definition)}) load at every startup and after every compaction. Together they are over the ${fmt(budget)} that fit, so part of them is cut and you start without it.

Reorganize them so they fit and nothing is lost. Core Memory keeps who the user is and every rule or hard limit that applies across conversations, worded as briefly as you can. Everything else moves to the linked page it belongs to, with a line in the index that says when to open it. Save the linked pages first, then the shorter file. Your other conversations share these files, so read them again right before you edit.

This is routine upkeep, so the user does not need a message about it. Do ask them first if fitting would mean dropping something that may still matter, or moving one of their rules out of Core Memory.</system>`;
}

function instructionsNote(chars: number): string {
  return `<system>Nobody is waiting on this turn. It is time to look after your standing instructions.

${INSTRUCTIONS_PREPEND_FILE} is ${fmt(chars)} characters, over its budget of ${fmt(INSTRUCTIONS_BUDGET_CHARS)}. It loads into every conversation, so its size leaves you less room to work and brings compaction sooner.

It holds your role, your persona and what the user asked of you, so its meaning is theirs to change. On your own, move out facts that belong in memory and remove exact repeats. If it is still over and this conversation is with the person who manages you, send them a short message that suggests specific edits, such as rules that contradict each other or a procedure that could live in a linked file, and apply what they approve. If they choose to keep it as it is, note that in memory and leave it be.</system>`;
}
