import fs from 'fs';
import path from 'path';

import { ContextSizeWatchdog } from './size-watchdog.js';

/**
 * Ceiling for the whole rendered section. Claude Code replaces a SessionStart
 * hook output over 10,000 chars with a 2 KB preview, which would lose most of
 * the index and the entire definition.
 */
export const MEMORY_HOOK_BUDGET_CHARS = 9_800;
/** The index is placed first, up to this; the definition gets all that is left. */
export const MEMORY_INDEX_CAP_CHARS = 5_500;
export const MEMORY_TRUNCATION_MARKER = '[TRUNCATED:';

export interface MemorySectionOptions {
  /** Total output ceiling, for a CLI whose hook limit differs from Claude's. */
  budgetChars?: number;
}

/**
 * Render the two always-loaded memory files inside the container. Host-side
 * composers never read agent-controlled memory.
 */
export function renderMemorySection(baseDir = '/workspace/agent', options: MemorySectionOptions = {}): string {
  const budget = options.budgetChars ?? MEMORY_HOOK_BUDGET_CHARS;
  const indexPath = path.join(baseDir, 'memory', 'index.md');
  const definitionPath = path.join(baseDir, 'memory', 'system', 'definition.md');
  const index = readMemoryFile(indexPath);
  const definition = readMemoryFile(definitionPath);
  const overBudget = new ContextSizeWatchdog(baseDir).startupOverBudgetNotice();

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
  // Under a small override, still leave the definition its pointer to disk.
  const definitionFloor = Math.min(definition.length, truncationNotice(definitionPath, definition).length);
  const indexText = fitToRoom(index, indexPath, Math.min(MEMORY_INDEX_CAP_CHARS, room - definitionFloor));
  const definitionText = fitToRoom(definition, definitionPath, room - indexText.length);
  return sliceChars(compose(indexText, definitionText), budget);
}

function readMemoryFile(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf-8').trim();
  } catch {
    return '(unavailable during this hook invocation)';
  }
}

/** The notice goes first: a cut file's end is where an agent is least likely to look. */
function fitToRoom(content: string, filePath: string, room: number): string {
  if (content.length <= room) return content;
  const notice = truncationNotice(filePath, content);
  return sliceChars(`${notice}\n${content}`, Math.max(room, notice.length));
}

function truncationNotice(filePath: string, content: string): string {
  return (
    `${MEMORY_TRUNCATION_MARKER} only the start of this ${content.length.toLocaleString('en-US')}-char file is below. ` +
    `Read ${filePath} in full from disk, then slim it and move detail into linked memory files.]`
  );
}

/** Slice without leaving half of a surrogate pair at the end. */
function sliceChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
