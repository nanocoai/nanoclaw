import path from 'path';

import {
  composeMemorySection,
  MEMORY_DEFINITION_FILE,
  MEMORY_HOOK_BUDGET_CHARS,
  MEMORY_HOOK_MIN_BUDGET_CHARS,
  MEMORY_INDEX_CAP_CHARS,
  MEMORY_INDEX_FILE,
  MEMORY_SECTION_OVERHEAD_CHARS,
  readContextFile,
  type ContextFile,
} from './context-files.js';

export { MEMORY_HOOK_BUDGET_CHARS, MEMORY_HOOK_MIN_BUDGET_CHARS, MEMORY_INDEX_CAP_CHARS };

export const MEMORY_TRUNCATION_MARKER = '[TRUNCATED:';

export interface MemorySectionOptions {
  /** Total output ceiling, for a CLI whose hook limit differs from Claude's. At least `MEMORY_HOOK_MIN_BUDGET_CHARS`. */
  budgetChars?: number;
}

/**
 * Render the two always-loaded memory files inside the container. Host-side
 * composers never read agent-controlled memory.
 */
export function renderMemorySection(baseDir = '/workspace/agent', options: MemorySectionOptions = {}): string {
  const budget = Math.max(options.budgetChars ?? MEMORY_HOOK_BUDGET_CHARS, MEMORY_HOOK_MIN_BUDGET_CHARS);
  const section = (name: string): MemoryText => {
    const filePath = path.join(baseDir, name);
    return memoryText(filePath, readContextFile(filePath), budget);
  };
  const index = section(MEMORY_INDEX_FILE);
  const definition = section(MEMORY_DEFINITION_FILE);

  const room = budget - MEMORY_SECTION_OVERHEAD_CHARS;
  // Whatever the index takes, leave the definition its placeholder or pointer to disk.
  const definitionFloor = definition.complete
    ? Math.min(definition.text.length, definition.notice.length || definition.text.length)
    : definition.notice.length;
  // Never cap index prematurely when definition leaves extra room inside the shared budget.
  const definitionNeeded = definition.complete ? definition.text.length : Infinity;
  const indexBudget = Math.min(Math.max(MEMORY_INDEX_CAP_CHARS, room - definitionNeeded), room - definitionFloor);
  const indexText = fitToRoom(index, indexBudget);
  return composeMemorySection(indexText, fitToRoom(definition, room - indexText.length));
}

interface MemoryText {
  readonly text: string;
  readonly complete: boolean;
  /** Put in front of the text when not all of it can be shown. */
  readonly notice: string;
}

function memoryText(filePath: string, file: ContextFile | undefined, budget: number): MemoryText {
  if (!file) return { text: '(unavailable during this hook invocation)', complete: true, notice: '' };
  return {
    text: file.content.trim(),
    complete: file.complete,
    notice:
      `${MEMORY_TRUNCATION_MARKER} Combined startup memory exceeded the ${budget.toLocaleString('en-US')}-char hook limit, ` +
      `so this ${file.chars.toLocaleString('en-US')}-char file was cut here to keep the rest of startup memory intact. ` +
      `Read ${filePath} in full from disk so you do not miss context, then reorganize detail into linked memory files ` +
      `to bring startup memory back under the limit.]`,
  };
}

/** The notice goes first: a cut file's end is where an agent is least likely to look. */
function fitToRoom({ text, complete, notice }: MemoryText, room: number): string {
  return complete && text.length <= room ? text : sliceChars(`${notice}\n${text}`, room);
}

/** Slice without leaving half of a surrogate pair at the end. */
function sliceChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
