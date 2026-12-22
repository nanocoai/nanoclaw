import fs from 'fs';
import path from 'path';

import { formatSize, readContextFile, WATCHED_CONTEXT_FILES } from './context-files.js';

const SOFT_NUDGE_RATIO = 0.75;

const NUDGE_GUIDANCE =
  "Finish the user's current request first. Then distill and consolidate: move detail into linked pages, " +
  'leaving a clear trigger for when to open each one, and resolve duplicates and contradictions. ' +
  'Coordinate with the user before permanently removing or retiring substantive content that may still matter.';

interface FileState {
  size: number;
  mtimeMs: number;
  chars: number;
}

interface WatchState {
  /** The file as of the last check: growth is measured from here. */
  seen: FileState;
  /** Highest nudge already sent; cleared when the file shrinks below 75%. */
  nudged: 'none' | 'soft' | 'target';
}

/** Where the watchdog keeps its state, as an opaque string, between containers. */
export interface WatchdogStore {
  load(): string | undefined;
  save(state: string): void;
}

const MISSING: FileState = { size: -1, mtimeMs: -1, chars: 0 };

/**
 * Tells the agent once when a context file it is growing nears its target
 * (75%), and once when it reaches it. One instance covers one agent session:
 * every surface that can deliver a nudge shares it, so none is sent twice.
 * With a store, a restarted container that resumes the session picks up where
 * the last one stopped: a pending nudge still goes out, a sent one does not
 * repeat.
 */
export class ContextSizeWatchdog {
  private states: Record<string, WatchState>;
  private saved: string | undefined;

  constructor(
    private readonly baseDir = '/workspace/agent',
    private readonly store?: WatchdogStore,
  ) {
    this.saved = store?.load();
    this.states = { ...this.baseline(), ...parseStates(this.saved) };
    this.save();
  }

  /** Start over for a new context window: current sizes become the baseline. */
  reset(): void {
    this.states = this.baseline();
    this.save();
  }

  /** A nudge for files that grew across a threshold since the last check. */
  checkAfterActivity(): string | undefined {
    const lines: string[] = [];
    for (const { path: name, targetChars } of WATCHED_CONTEXT_FILES) {
      const state = this.states[name];
      const previousChars = state.seen.chars;
      state.seen = this.observe(name, state.seen);
      const { chars } = state.seen;

      if (chars < targetChars * SOFT_NUDGE_RATIO) {
        state.nudged = 'none';
        continue;
      }
      if (chars <= previousChars) continue;

      const level = chars >= targetChars ? 'target' : 'soft';
      if (state.nudged === 'target' || state.nudged === level) continue;
      state.nudged = level;
      const status = level === 'target' ? 'has reached its target size' : 'is nearing its target size';
      lines.push(`${path.join(this.baseDir, name)} ${status}: ${formatSize(chars, targetChars)}.`);
    }
    this.save();
    return lines.length > 0 ? [...lines, NUDGE_GUIDANCE].join('\n') : undefined;
  }

  private baseline(): Record<string, WatchState> {
    return Object.fromEntries(
      WATCHED_CONTEXT_FILES.map((file) => [file.path, { seen: this.observe(file.path, MISSING), nudged: 'none' }]),
    );
  }

  /** Runs after every tool call, so unchanged files cost only a stat. */
  private observe(name: string, previous: FileState): FileState {
    const filePath = path.join(this.baseDir, name);
    try {
      const { size, mtimeMs } = fs.lstatSync(filePath);
      if (size === previous.size && mtimeMs === previous.mtimeMs) return previous;
      const file = readContextFile(filePath);
      return file ? { size, mtimeMs, chars: file.chars } : previous;
    } catch (err) {
      // Anything but a missing file says nothing about its size.
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? MISSING : previous;
    }
  }

  private save(): void {
    if (!this.store) return;
    const next = JSON.stringify(this.states);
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

function parseStates(saved: string | undefined): Record<string, WatchState> {
  if (!saved) return {};
  try {
    return JSON.parse(saved) as Record<string, WatchState>;
  } catch {
    return {};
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
