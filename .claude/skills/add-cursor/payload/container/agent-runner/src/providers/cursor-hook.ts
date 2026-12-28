/**
 * Cursor sessionStart / preCompact hook adapter.
 *
 * Cursor hooks speak JSON on stdin/stdout. NanoClaw's shared memory hook
 * prints plain text. This wrapper maps Cursor's lifecycle events onto
 * `memoryContextForSessionStart`. preCompact only forwards `user_message`, so
 * compact returns that field. sessionStart answers with nothing: the provider
 * prepends memory to the first prompt of a session, and the SDK would hand the
 * model a sessionStart `additional_context` on top of that.
 *
 * Invoked as: `bun /app/src/providers/cursor-hook.ts` (sessionStart)
 *         or: `bun /app/src/providers/cursor-hook.ts --compact` (preCompact)
 */
import fs from 'fs';

import { memoryContextForSessionStart, type MemorySessionStartSource } from '../memory/session-hook.js';

/** Memory goes into the prompt here, and Cursor does not cap it. */
export const CURSOR_MEMORY_BUDGET_CHARS = 32_000;

export function resolveSource(argv: string[], stdin: string): MemorySessionStartSource {
  if (argv.includes('--compact')) return 'compact';
  try {
    const parsed: unknown = JSON.parse(stdin);
    if (parsed && typeof parsed === 'object' && 'source' in parsed) {
      const source = (parsed as { source?: unknown }).source;
      if (source === 'compact' || source === 'clear' || source === 'startup' || source === 'resume') {
        return source;
      }
    }
  } catch {
    /* Cursor sessionStart has no `source` field — treat as a new window. */
  }
  return 'startup';
}

export function hookPayload(
  source: MemorySessionStartSource,
  baseDir?: string,
): { user_message?: string } {
  if (source !== 'compact') return {};
  const context = memoryContextForSessionStart(source, baseDir, { budgetChars: CURSOR_MEMORY_BUDGET_CHARS });
  // Cursor's preCompact response copies only user_message into the compaction request.
  return context ? { user_message: context } : {};
}

function readStdin(): string {
  try {
    return fs.readFileSync(0, 'utf-8');
  } catch {
    return '';
  }
}

if (import.meta.main) {
  const source = resolveSource(process.argv.slice(2), readStdin());
  process.stdout.write(JSON.stringify(hookPayload(source)) + '\n');
}
