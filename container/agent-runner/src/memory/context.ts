import path from 'path';

import {
  formatOverBudgetNotice,
  inspectContextFiles,
  MEMORY_DEFINITION_FILE,
  MEMORY_INDEX_FILE,
  type ContextFile,
} from './context-files.js';

/**
 * Ceiling for the whole rendered section. Claude Code replaces a SessionStart
 * hook output over 10,000 chars with a 2 KB preview, which would lose most of
 * the index and the entire definition.
 */
export const MEMORY_HOOK_BUDGET_CHARS = 9_800;
/** Room for the headings and both truncation notices; a smaller override is raised to this. */
export const MEMORY_HOOK_MIN_BUDGET_CHARS = 2_000;
/** The index is placed first, up to this; the definition gets all that is left. */
export const MEMORY_INDEX_CAP_CHARS = 5_500;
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
  const files = inspectContextFiles(baseDir);
  const section = (name: string): MemoryText =>
    memoryText(path.join(baseDir, name), files.find((file) => file.path === name)?.file);
  const index = section(MEMORY_INDEX_FILE);
  const definition = section(MEMORY_DEFINITION_FILE);
  const overBudget = formatOverBudgetNotice(files);

  const compose = (indexText: string, definitionText: string): string =>
    [
      '## Memory',
      '',
      'Loaded at startup, after clear, and after compaction. The files on disk are authoritative:',
      'edit them directly, and follow links from the index when more detail is relevant.',
      '',
      '`memory/` is an Open Knowledge Format (OKF) v0.1 bundle: one Markdown concept per file,',
      'opened by YAML frontmatter with a `type` (`index.md` and `log.md` are exempt).',
      '',
      ...(overBudget ? [overBudget, ''] : []),
      '### memory/index.md',
      '',
      indexText,
      '',
      '### memory/system/definition.md',
      '',
      definitionText,
      '',
    ].join('\n');

  const room = budget - compose('', '').length;
  // Whatever the index takes, leave the definition its placeholder or pointer to disk.
  const definitionFloor = definition.complete
    ? Math.min(definition.text.length, definition.notice.length || definition.text.length)
    : definition.notice.length;
  const indexText = fitToRoom(index, Math.min(MEMORY_INDEX_CAP_CHARS, room - definitionFloor));
  return compose(indexText, fitToRoom(definition, room - indexText.length));
}

interface MemoryText {
  readonly text: string;
  readonly complete: boolean;
  /** Put in front of the text when not all of it can be shown. */
  readonly notice: string;
}

function memoryText(filePath: string, file: ContextFile | undefined): MemoryText {
  if (!file) return { text: '(unavailable during this hook invocation)', complete: true, notice: '' };
  return {
    text: file.content.trim(),
    complete: file.complete,
    notice:
      `${MEMORY_TRUNCATION_MARKER} only the start of this ${file.chars.toLocaleString('en-US')}-char file is below. ` +
      `Read ${filePath} in full from disk, then slim it and move detail into linked memory files.]`,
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
