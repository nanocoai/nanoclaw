import fs from 'fs';
import path from 'path';

interface WatchedFile {
  /** Relative to the agent workspace. */
  readonly path: string;
  readonly targetChars: number;
}

/**
 * Agent-writable files that reach every new context window. Targets are soft:
 * crossing one only produces a nudge, never a cut.
 */
export const WATCHED_CONTEXT_FILES: readonly WatchedFile[] = [
  { path: 'memory/index.md', targetChars: 4_000 },
  { path: 'memory/system/definition.md', targetChars: 4_000 },
  { path: 'instructions.prepend.md', targetChars: 12_000 },
];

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

interface WatchEntry {
  readonly file: WatchedFile;
  state: FileState;
  /** Highest nudge already sent; cleared when the file shrinks below 75%. */
  nudged: 'none' | 'soft' | 'target';
}

const MISSING: FileState = { size: -1, mtimeMs: -1, chars: 0 };

/**
 * Tells the agent once when a context file it is growing nears its target
 * (75%), and once when it reaches it. One instance covers one agent session:
 * every surface that can deliver a nudge shares it, so none is sent twice.
 */
export class ContextSizeWatchdog {
  private readonly files: WatchEntry[];
  private startupNotice: string | undefined;

  constructor(private readonly baseDir = '/workspace/agent') {
    this.files = WATCHED_CONTEXT_FILES.map((file) => ({ file, state: MISSING, nudged: 'none' }));
    this.reset();
  }

  /** Start over for a new context window: current sizes become the baseline. */
  reset(): void {
    for (const entry of this.files) {
      entry.state = this.observe(entry.file, entry.state);
      entry.nudged = 'none';
    }
    const over = this.files.filter(({ file, state }) => state.chars >= file.targetChars);
    this.startupNotice =
      over.length > 0
        ? `Over target size: ${over.map(({ file, state }) => `${file.path} (${formatSize(state, file)})`).join(', ')}. ` +
          "After the user's current request, offer to slim down together; remove nothing substantive without asking."
        : undefined;
  }

  /** Files that were already at or over target when this context window began. */
  startupOverBudgetNotice(): string | undefined {
    return this.startupNotice;
  }

  /** A nudge for files that grew across a threshold since the last check. */
  checkAfterActivity(): string | undefined {
    const lines: string[] = [];
    for (const entry of this.files) {
      const { file } = entry;
      const previous = entry.state;
      entry.state = this.observe(file, previous);
      const { chars } = entry.state;

      if (chars < file.targetChars * SOFT_NUDGE_RATIO) {
        entry.nudged = 'none';
        continue;
      }
      if (chars <= previous.chars) continue;

      const level = chars >= file.targetChars ? 'target' : 'soft';
      if (entry.nudged === 'target' || entry.nudged === level) continue;
      entry.nudged = level;
      const status = level === 'target' ? 'has reached its target size' : 'is nearing its target size';
      lines.push(`${path.join(this.baseDir, file.path)} ${status}: ${formatSize(entry.state, file)}.`);
    }
    return lines.length > 0 ? [...lines, NUDGE_GUIDANCE].join('\n') : undefined;
  }

  /** Runs after every tool call, so unchanged files cost only a stat. */
  private observe(file: WatchedFile, previous: FileState): FileState {
    const filePath = path.join(this.baseDir, file.path);
    try {
      const { size, mtimeMs } = fs.statSync(filePath);
      if (size === previous.size && mtimeMs === previous.mtimeMs) return previous;
      return { size, mtimeMs, chars: fs.readFileSync(filePath, 'utf-8').length };
    } catch (err) {
      // Anything but a missing file says nothing about its size.
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? MISSING : previous;
    }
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

function formatSize(state: FileState, file: WatchedFile): string {
  return `${state.chars.toLocaleString('en-US')} of ${file.targetChars.toLocaleString('en-US')} target chars`;
}
