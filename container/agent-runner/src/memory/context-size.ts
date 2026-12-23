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
const NOTES_DIR = '.context-size';
const DAY_MS = 24 * 60 * 60_000;

/**
 * A note for the agent about an always-loaded file that outgrew its budget, or
 * undefined when they all fit or a session of this agent got the note today.
 * Taking a note uses it up, so call this only when it will be sent.
 */
export function takeContextSizeNote(baseDir: string, memoryBudget = MEMORY_HOOK_BUDGET_CHARS): string | undefined {
  const chars = (name: string): number => readContextFile(path.join(baseDir, name))?.chars ?? 0;

  const index = chars(MEMORY_INDEX_FILE);
  const definition = chars(MEMORY_DEFINITION_FILE);
  const memoryIsOver = index + definition + MEMORY_SECTION_OVERHEAD_CHARS > memoryBudget;
  if (noteIsDue(baseDir, 'memory', memoryIsOver)) return memoryNote(index, definition, memoryBudget);

  const instructions = chars(INSTRUCTIONS_PREPEND_FILE);
  if (noteIsDue(baseDir, 'instructions', instructions > INSTRUCTIONS_BUDGET_CHARS))
    return instructionsNote(instructions);
  return undefined;
}

/**
 * True for the one session that gets to send this note today. A file that fits
 * again clears its record, so outgrowing the budget later is raised at once.
 */
function noteIsDue(baseDir: string, name: string, isOver: boolean): boolean {
  const dir = path.join(baseDir, NOTES_DIR);
  const today = `${name}-${Math.floor(Date.now() / DAY_MS)}`;
  try {
    if (isOver) {
      fs.mkdirSync(dir, { recursive: true });
      // 'wx' fails if the file exists, so only one of several sessions gets past it.
      fs.writeFileSync(path.join(dir, today), '', { flag: 'wx' });
    }
    for (const file of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (file.startsWith(`${name}-`) && !(isOver && file === today)) fs.rmSync(path.join(dir, file), { force: true });
    }
    return isOver;
  } catch {
    // Another session has it, or the workspace cannot hold the record. Staying
    // quiet is the safe side: an unrecorded note would repeat after every chat.
    return false;
  }
}

const fmt = (n: number): string => n.toLocaleString('en-US');

function memoryNote(index: number, definition: number, budget: number): string {
  return `<system>Nobody is waiting on this turn. It is time for you to look after your own memory.

${MEMORY_INDEX_FILE} (${fmt(index)} characters) and ${MEMORY_DEFINITION_FILE} (${fmt(definition)}) load at every startup and after every compaction. Together they are over the ${fmt(budget)} that fit, so part of them is cut and you start without it.

Reorganize them so they fit and nothing is lost. Core Memory keeps who the user is and every rule or hard limit that applies across conversations, worded as briefly as you can. Everything else moves to the linked page it belongs to, with a line in the index that says when to open it. Save the linked pages first, then the shorter file. Your other conversations share these files, so read them again right before you edit.

This is routine upkeep, so it needs no message. If fitting would mean dropping something that may still matter, or moving a rule out of Core Memory, leave it in place and ask the person who manages you: here if this is their conversation, otherwise with a line in memory to raise it when you next talk to them.</system>`;
}

function instructionsNote(chars: number): string {
  return `<system>Nobody is waiting on this turn. It is time to look after your standing instructions.

${INSTRUCTIONS_PREPEND_FILE} is ${fmt(chars)} characters, over its budget of ${fmt(INSTRUCTIONS_BUDGET_CHARS)}. It loads into every conversation, so its size leaves you less room to work and brings compaction sooner.

It holds your role, your persona and what the user asked of you, so its meaning is theirs to change. On your own, move out facts that belong in memory and remove exact repeats. If it is still over, suggest specific edits to the person who manages you, such as rules that contradict each other or a procedure that could live in a linked file, and apply what they approve. Do that here if this is their conversation, otherwise leave yourself a line in memory to raise it when you next talk to them. If they choose to keep it as it is, note that in memory and leave it be.</system>`;
}
