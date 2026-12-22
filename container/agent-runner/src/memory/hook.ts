import fs from 'fs';

import { MEMORY_SESSION_HOOK, memoryContextForSessionStart, type MemorySessionStartSource } from './session-hook.js';

function readSource(): MemorySessionStartSource | undefined {
  try {
    const input: unknown = JSON.parse(fs.readFileSync(0, 'utf-8'));
    if (!input || typeof input !== 'object' || !('source' in input)) return undefined;
    const source = input.source;
    const validSources: readonly unknown[] = [...MEMORY_SESSION_HOOK.sources, 'resume'];
    if (validSources.includes(source)) {
      return source as MemorySessionStartSource;
    }
  } catch {
    // Invalid hook input fails closed: no additional context is emitted.
  }
  return undefined;
}

/** Optional second argument: the output ceiling of a CLI whose hook limit is not Claude's. */
function readBudget(): number | undefined {
  const budget = Number(process.argv[3]);
  return Number.isInteger(budget) && budget > 0 ? budget : undefined;
}

const source = readSource();
const context = source
  ? memoryContextForSessionStart(source, process.argv[2], { budgetChars: readBudget() })
  : undefined;
if (context) console.log(context);
