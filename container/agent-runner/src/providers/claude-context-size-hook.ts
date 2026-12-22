import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';

import type { ContextSizeWatchdog } from '../memory/size-watchdog.js';

/** PostToolUse hook: tell the agent right away when an edit outgrew a context file's target. */
export function createContextSizeHook(watchdog: ContextSizeWatchdog | undefined): HookCallback {
  return async (input) => {
    // A subagent would use up the nudge without the main agent seeing it. The
    // main thread's next tool call, or the next prompt, picks the growth up.
    const nudge = input.agent_id ? undefined : watchdog?.checkAfterActivity();
    if (!nudge) return { continue: true };
    return { continue: true, hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: nudge } };
  };
}
