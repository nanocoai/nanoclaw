import fs from 'fs';
import path from 'path';

interface WatchedFile {
  /** Relative to the agent workspace. */
  readonly path: string;
  readonly targetChars: number;
}

export const MEMORY_INDEX_FILE = 'memory/index.md';
export const MEMORY_DEFINITION_FILE = 'memory/system/definition.md';

/**
 * Agent-writable files that reach every new context window. Targets are soft:
 * crossing one only produces a notice, never a cut.
 */
export const WATCHED_CONTEXT_FILES: readonly WatchedFile[] = [
  { path: MEMORY_INDEX_FILE, targetChars: 4_000 },
  { path: MEMORY_DEFINITION_FILE, targetChars: 4_000 },
  { path: 'instructions.prepend.md', targetChars: 12_000 },
];

/** Far above every target and hook budget, so only a runaway file is read in part. */
const MAX_READ_BYTES = 256 * 1024;

export interface ContextFile {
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
    const content = buffer.toString('utf-8', 0, bytes);
    const complete = stat.size <= MAX_READ_BYTES;
    return { content, chars: complete ? content.length : Math.round((content.length * stat.size) / bytes), complete };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export interface InspectedContextFile extends WatchedFile {
  readonly file: ContextFile | undefined;
}

/** One read of every watched file, for callers that keep no state between looks. */
export function inspectContextFiles(baseDir: string): InspectedContextFile[] {
  return WATCHED_CONTEXT_FILES.map((watched) => ({
    ...watched,
    file: readContextFile(path.join(baseDir, watched.path)),
  }));
}

/** One line naming the files already at or over target, or undefined when there are none. */
export function formatOverBudgetNotice(files: readonly InspectedContextFile[]): string | undefined {
  const over = files.flatMap(({ path: name, targetChars, file }) =>
    file && file.chars >= targetChars ? [`${name} (${formatSize(file.chars, targetChars)})`] : [],
  );
  if (over.length === 0) return undefined;
  return (
    `Over target size: ${over.join(', ')}. ` +
    "After the user's current request, offer to slim down together; remove nothing substantive without asking."
  );
}

export function formatSize(chars: number, targetChars: number): string {
  return `${chars.toLocaleString('en-US')} of ${targetChars.toLocaleString('en-US')} target chars`;
}
