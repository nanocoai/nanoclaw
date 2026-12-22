import fs from 'fs';
import path from 'path';

import {
  INSTRUCTIONS_BUDGET_CHARS,
  INSTRUCTIONS_PREPEND_FILE,
  MEMORY_DEFINITION_FILE,
  MEMORY_HOOK_BUDGET_CHARS,
  MEMORY_HOOK_MIN_BUDGET_CHARS,
  MEMORY_INDEX_FILE,
  MEMORY_SECTION_OVERHEAD_CHARS,
  readContextFile,
} from './context-files.js';

export const SOFT_NUDGE_RATIO = 0.85;

const WATCHED_FILES = [MEMORY_INDEX_FILE, MEMORY_DEFINITION_FILE, INSTRUCTIONS_PREPEND_FILE] as const;
type WatchedPath = (typeof WATCHED_FILES)[number];

interface FileState {
  size: number;
  mtimeMs: number;
  chars: number;
}

interface WatchdogState {
  files: Record<WatchedPath, FileState>;
  softNudged: {
    memory: boolean;
    instructions: boolean;
  };
}

export interface ContextSizeWatchdogOptions {
  /** Startup memory hook ceiling (default: Claude's 9,800-char cap). */
  readonly memoryBudgetChars?: number;
  /** Standing instructions budget (default: 12,000 chars). */
  readonly instructionsBudgetChars?: number;
}

/** Where the watchdog keeps its state, as an opaque string, between containers. */
export interface WatchdogStore {
  load(): string | undefined;
  save(state: string): void;
}

const MISSING: FileState = { size: -1, mtimeMs: -1, chars: 0 };

function fmt(n: number): string {
  return n.toLocaleString('en-US');
}

function formatMemoryNudge(
  level: 'soft' | 'limit',
  total: number,
  limit: number,
  indexChars: number,
  defChars: number,
): string {
  const breakdown =
    `(${MEMORY_INDEX_FILE}: ${fmt(indexChars)} chars, ` +
    `${MEMORY_DEFINITION_FILE}: ${fmt(defChars)} chars, ` +
    `header: ${fmt(MEMORY_SECTION_OVERHEAD_CHARS)} chars)`;

  if (level === 'soft') {
    return (
      `Always-loaded memory is approaching its startup context limit: ${fmt(total)} / ${fmt(limit)} chars ${breakdown}.\n\n` +
      `These files are injected on every new session and after compaction. If their combined size crosses ${fmt(limit)} chars, ` +
      'content will be truncated and you will lose context. You do not need to lose knowledge to stay under the limit: ' +
      "finish the user's current request first, then keep these files lean by keeping only essential cross-conversation context " +
      'in Core Memory and organizing everything else cleanly into linked memory files. Handle reorganization, deduplication, ' +
      'and clearing clearly stale information yourself; only check with the user if shrinking requires permanently dropping ' +
      'important information that may still matter.'
    );
  }

  const verb = total > limit ? 'has exceeded' : 'has reached';
  return (
    `Always-loaded memory ${verb} its startup context limit: ${fmt(total)} / ${fmt(limit)} chars ${breakdown}.\n\n` +
    `Until the combined size is back under ${fmt(limit)} chars, startup and post-compaction loads will truncate these files ` +
    "and you will lose context. Finish the user's current request, then bring this back under the limit by distilling " +
    'Core Memory to essential facts and organizing detail into linked memory files so no knowledge is lost. Handle ' +
    'reorganization and clearing clearly stale material yourself; only check with the user if you would have to permanently ' +
    'drop important information that may still matter.'
  );
}

function formatInstructionsNudge(level: 'soft' | 'limit', filePath: string, chars: number, limit: number): string {
  if (level === 'soft') {
    return (
      `${filePath} is approaching its size budget: ${fmt(chars)} / ${fmt(limit)} chars.\n\n` +
      "This file is loaded into every turn's context, so letting it grow eats into your working context window and triggers " +
      "earlier compaction. Finish the user's current request first. Because this file holds persona, role, and standing " +
      'instructions that are usually important to keep, only remove or move on your own what you are confident does not belong ' +
      'here based on the rules (such as factual memory that belongs in memory/ or exact duplicates). For any other tightening ' +
      'or cuts, sync with the user and suggest specific edits.'
    );
  }

  const verb = chars > limit ? 'has exceeded' : 'has reached';
  return (
    `${filePath} ${verb} its size budget: ${fmt(chars)} / ${fmt(limit)} chars.\n\n` +
    "This file loads on every turn and is inflating your working context and accelerating compaction. Finish the user's " +
    `current request, then work to bring it back under ${fmt(limit)} chars. Because this file holds persona, role, and ` +
    'standing instructions that are usually important to keep, only clean up on your own what you are confident does not ' +
    'belong here based on the rules (such as factual memory that belongs in memory/ or exact duplicates). For any other ' +
    'tightening, consolidation, or cuts, sync with the user and suggest specific edits.'
  );
}

/**
 * Watches two agent-writable context budgets:
 *   1. Always-loaded startup memory (memory/index.md + memory/system/definition.md + header)
 *      against the real hook truncation ceiling (default 9,800 chars).
 *   2. Standing instructions (instructions.prepend.md) against its 12,000-char budget.
 *
 * Nudges once when growth crosses 85% (re-armed when brought back below 85% or on
 * a new context window), and on every check while at or above 100% until fixed.
 * With a store, a restarted container that resumes the session preserves what was
 * already seen and sent.
 */
export class ContextSizeWatchdog {
  private readonly memoryBudget: number;
  private readonly instructionsBudget: number;
  private state: WatchdogState;
  private saved: string | undefined;

  constructor(
    private readonly baseDir = '/workspace/agent',
    private readonly store?: WatchdogStore,
    options?: ContextSizeWatchdogOptions,
  ) {
    this.memoryBudget = Math.max(options?.memoryBudgetChars ?? MEMORY_HOOK_BUDGET_CHARS, MEMORY_HOOK_MIN_BUDGET_CHARS);
    this.instructionsBudget = Math.max(options?.instructionsBudgetChars ?? INSTRUCTIONS_BUDGET_CHARS, 1);
    this.saved = store?.load();
    this.state = parseState(this.saved) ?? this.baseline();
    this.save();
  }

  /** Start over for a new context window: current sizes become the baseline. */
  reset(): void {
    this.state = this.baseline();
    this.save();
  }

  /** Return nudges for budgets that crossed 85% (once) or remain at/over 100% (every call). */
  checkAfterActivity(): string | undefined {
    const prevMemoryTotal =
      this.state.files[MEMORY_INDEX_FILE].chars +
      this.state.files[MEMORY_DEFINITION_FILE].chars +
      MEMORY_SECTION_OVERHEAD_CHARS;
    const prevInstructions = this.state.files[INSTRUCTIONS_PREPEND_FILE].chars;

    for (const name of WATCHED_FILES) {
      this.state.files[name] = this.observe(name, this.state.files[name]);
    }

    const indexChars = this.state.files[MEMORY_INDEX_FILE].chars;
    const defChars = this.state.files[MEMORY_DEFINITION_FILE].chars;
    const memoryTotal = indexChars + defChars + MEMORY_SECTION_OVERHEAD_CHARS;
    const instructionsChars = this.state.files[INSTRUCTIONS_PREPEND_FILE].chars;

    const nudges: string[] = [];

    if (memoryTotal < this.memoryBudget * SOFT_NUDGE_RATIO) {
      this.state.softNudged.memory = false;
    } else if (memoryTotal >= this.memoryBudget) {
      this.state.softNudged.memory = true;
      nudges.push(formatMemoryNudge('limit', memoryTotal, this.memoryBudget, indexChars, defChars));
    } else if (memoryTotal > prevMemoryTotal && !this.state.softNudged.memory) {
      this.state.softNudged.memory = true;
      nudges.push(formatMemoryNudge('soft', memoryTotal, this.memoryBudget, indexChars, defChars));
    }

    if (instructionsChars < this.instructionsBudget * SOFT_NUDGE_RATIO) {
      this.state.softNudged.instructions = false;
    } else if (instructionsChars >= this.instructionsBudget) {
      this.state.softNudged.instructions = true;
      nudges.push(
        formatInstructionsNudge(
          'limit',
          path.join(this.baseDir, INSTRUCTIONS_PREPEND_FILE),
          instructionsChars,
          this.instructionsBudget,
        ),
      );
    } else if (instructionsChars > prevInstructions && !this.state.softNudged.instructions) {
      this.state.softNudged.instructions = true;
      nudges.push(
        formatInstructionsNudge(
          'soft',
          path.join(this.baseDir, INSTRUCTIONS_PREPEND_FILE),
          instructionsChars,
          this.instructionsBudget,
        ),
      );
    }

    this.save();
    return nudges.length > 0 ? nudges.join('\n\n') : undefined;
  }

  private baseline(): WatchdogState {
    return {
      files: {
        [MEMORY_INDEX_FILE]: this.observe(MEMORY_INDEX_FILE, MISSING),
        [MEMORY_DEFINITION_FILE]: this.observe(MEMORY_DEFINITION_FILE, MISSING),
        [INSTRUCTIONS_PREPEND_FILE]: this.observe(INSTRUCTIONS_PREPEND_FILE, MISSING),
      },
      softNudged: { memory: false, instructions: false },
    };
  }

  /** Runs after every tool call, so unchanged files cost only a stat. */
  private observe(name: WatchedPath, previous: FileState): FileState {
    const filePath = path.join(this.baseDir, name);
    try {
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile()) return MISSING;
      if (stat.size === previous.size && stat.mtimeMs === previous.mtimeMs) return previous;
      const file = readContextFile(filePath);
      return file ? { size: stat.size, mtimeMs: stat.mtimeMs, chars: file.chars } : previous;
    } catch (err) {
      // Anything but a missing file says nothing about its size.
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? MISSING : previous;
    }
  }

  private save(): void {
    if (!this.store) return;
    const next = JSON.stringify(this.state);
    if (next === this.saved) return;
    try {
      this.store.save(next);
      this.saved = next;
    } catch (err) {
      // A turn must not fail over this. Memory still covers this container,
      // and the next check tries again.
      console.error(`[size-watchdog] Could not save state: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function isFileState(value: unknown): value is FileState {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.size === 'number' && typeof candidate.mtimeMs === 'number' && typeof candidate.chars === 'number'
  );
}

function parseState(saved: string | undefined): WatchdogState | undefined {
  if (!saved) return undefined;
  try {
    const parsed = JSON.parse(saved) as Partial<WatchdogState>;
    if (!parsed || typeof parsed !== 'object' || !parsed.files || !parsed.softNudged) return undefined;
    if (
      !isFileState(parsed.files[MEMORY_INDEX_FILE]) ||
      !isFileState(parsed.files[MEMORY_DEFINITION_FILE]) ||
      !isFileState(parsed.files[INSTRUCTIONS_PREPEND_FILE]) ||
      typeof parsed.softNudged.memory !== 'boolean' ||
      typeof parsed.softNudged.instructions !== 'boolean'
    ) {
      return undefined;
    }
    return {
      files: {
        [MEMORY_INDEX_FILE]: parsed.files[MEMORY_INDEX_FILE],
        [MEMORY_DEFINITION_FILE]: parsed.files[MEMORY_DEFINITION_FILE],
        [INSTRUCTIONS_PREPEND_FILE]: parsed.files[INSTRUCTIONS_PREPEND_FILE],
      },
      softNudged: {
        memory: parsed.softNudged.memory,
        instructions: parsed.softNudged.instructions,
      },
    };
  } catch {
    return undefined;
  }
}

/**
 * Backstop for providers with no mid-turn hook: carry a pending nudge on the
 * next prompt. A leading slash command must stay raw to be dispatched, so the
 * nudge waits for the prompt after it.
 */
export function withContextSizeNudge(prompt: string, watchdog: ContextSizeWatchdog | undefined): string {
  if (!watchdog || prompt.startsWith('/')) return prompt;
  const nudge = watchdog.checkAfterActivity();
  return nudge ? `${prompt}\n\n<system>${nudge}</system>` : prompt;
}
