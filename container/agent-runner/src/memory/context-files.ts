import fs from 'fs';

export const MEMORY_INDEX_FILE = 'memory/index.md';
export const MEMORY_DEFINITION_FILE = 'memory/system/definition.md';
export const INSTRUCTIONS_PREPEND_FILE = 'instructions.prepend.md';

/**
 * Default ceiling for the whole rendered memory section. Claude Code replaces a
 * SessionStart hook output over 10,000 chars with a 2 KB preview. A provider
 * whose CLI takes more declares `memoryBudgetChars` in its runtime contract.
 */
export const MEMORY_HOOK_BUDGET_CHARS = 9_800;
/** Room for the headings and both truncation notices; a smaller override is raised to this. */
export const MEMORY_HOOK_MIN_BUDGET_CHARS = 2_000;
/** When the files do not both fit, the share of the budget the index gets before the definition takes the rest. */
export const MEMORY_INDEX_SHARE = 0.55;
/** Budget for the agent-editable standing instructions, which load into every conversation. Never cut, only noted. */
export const INSTRUCTIONS_BUDGET_CHARS = 12_000;

/** Minimal headings-only wrapper so the full startup hook budget goes to the memory files themselves. */
export function composeMemorySection(indexText: string, definitionText: string): string {
  return [
    '## Memory',
    '',
    '### memory/index.md',
    '',
    indexText,
    '',
    '### memory/system/definition.md',
    '',
    definitionText,
    '',
  ].join('\n');
}

export const MEMORY_SECTION_OVERHEAD_CHARS = composeMemorySection('', '').length;

/** Far above every budget, so only a runaway file is read in part. */
const MAX_READ_BYTES = 256 * 1024;

export interface ContextFile {
  /** Trimmed, as it is shown to the agent. */
  readonly content: string;
  /** Exact for a complete read; scaled up from the part that was read otherwise. */
  readonly chars: number;
  readonly complete: boolean;
}

/** Read a context file, or undefined when it is missing, unreadable or not a regular file. */
export function readContextFile(filePath: string): ContextFile | undefined {
  let fd: number | undefined;
  try {
    // O_NONBLOCK: the agent can put anything at this path, and a blocking open
    // of a writer-less FIFO would hang the runner.
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return undefined;

    const buffer = Buffer.alloc(Math.min(stat.size, MAX_READ_BYTES));
    let bytes = 0;
    while (bytes < buffer.length) {
      const read = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (read === 0) break;
      bytes += read;
    }
    const raw = buffer.toString('utf-8', 0, bytes);
    const content = raw.trim();
    const complete = stat.size <= MAX_READ_BYTES;
    const chars = complete ? content.length : bytes === 0 ? 0 : Math.round((raw.length * stat.size) / bytes);
    return { content, chars, complete };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
