import { execFileSync } from 'child_process';

import { describe, expect, it } from 'vitest';

/**
 * The tracked tree carries no symlinks beyond the two the repo owns. A
 * worktree convenience link (a `node_modules` pointing at some absolute local
 * path) that slips into a commit breaks every fresh checkout — install tools
 * hit a self-referencing link before they can run.
 */
const ALLOWED_SYMLINKS = new Set(['AGENTS.md', '.agents/skills']);

describe('repo hygiene', () => {
  it('tracks no symlinks outside the allowlist', () => {
    const listing = execFileSync('git', ['ls-files', '-s'], { encoding: 'utf8' });
    const symlinks = listing
      .split('\n')
      .filter((line) => line.startsWith('120000'))
      .map((line) => line.split('\t')[1]);
    expect(symlinks.filter((path) => !ALLOWED_SYMLINKS.has(path))).toEqual([]);
  });

  // Claude Code writes these per machine when a session uses /loop or cron
  // tools. Tracked or unignored, they dirty the tree and the updater refuses
  // to prepare. The ignore rule must come from the root .gitignore, since a
  // local exclude on one machine would mask a missing rule.
  it('tracks and ignores no Claude Code scheduler state', () => {
    const schedulerPaths = ['.claude/scheduled_tasks.lock', '.claude/scheduled_tasks.json'];
    const tracked = execFileSync('git', ['ls-files', ...schedulerPaths], { encoding: 'utf8' });
    expect(tracked.trim()).toBe('');

    for (const schedulerPath of schedulerPaths) {
      let verbose: string;
      try {
        verbose = execFileSync('git', ['check-ignore', '--verbose', '--no-index', schedulerPath], {
          encoding: 'utf8',
        });
      } catch {
        throw new Error(`${schedulerPath} is not ignored by any rule`);
      }
      // Format: <source>:<linenum>:<pattern>\t<pathname>. A `!` pattern is a
      // match too, but it un-ignores the path.
      const [ignoreSource, , ...patternParts] = verbose.split('\t')[0].split(':');
      const ignorePattern = patternParts.join(':');
      expect({ schedulerPath, ignoreSource, isNegated: ignorePattern.startsWith('!') }).toEqual({
        schedulerPath,
        ignoreSource: '.gitignore',
        isNegated: false,
      });
    }
  });
});
