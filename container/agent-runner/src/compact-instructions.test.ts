import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildCompactInstructions, buildPostCompactionReminder } from './compact-instructions.js';

describe('compaction delivery reminder', () => {
  it('preserves final-output addressing in chat sessions', () => {
    const instructions = buildCompactInstructions(['family'], null);

    expect(instructions).toContain('<message to="name">');
    expect(instructions).toContain('`family`');
  });

  it('preserves explicit-tool delivery in task sessions without teaching final-output blocks', () => {
    const instructions = buildCompactInstructions(['family'], 'daily-digest-a1b2');

    expect(instructions).toContain('send_message');
    expect(instructions).toContain('explicit to destination');
    expect(instructions).toContain('tasks/daily-digest-a1b2.md');
    expect(instructions).not.toContain('<message to="name">');
  });

  it('renders the delivery reminder byte-identically to the pre-extraction wording', () => {
    const chat = buildCompactInstructions(['family', 'ops'], null);
    expect(chat).toContain(
      [
        '   "You MUST wrap all responses in <message to="name">...</message> blocks.',
        '   Available destinations: `family`, `ops`."',
      ].join('\n'),
    );

    const task = buildCompactInstructions(['family'], 'daily-digest-a1b2');
    expect(task).toContain(
      [
        '   "This is an isolated task run. If you need to send the user a message, use send_message with an explicit to destination.',
        '   Final output is not delivered; it becomes the automatic summary in tasks/daily-digest-a1b2.md.',
        '   Available destinations: `family`."',
      ].join('\n'),
    );
  });
});

describe('post-compaction reminder', () => {
  it('re-states the canonical delivery sentences with the live destinations', () => {
    const reminder = buildPostCompactionReminder(['family', 'ops'], null);

    expect(reminder).toBe(
      '<system>The conversation was just compacted into a summary. Delivery instructions can be lost in ' +
        'that summary, so as a reminder: You MUST wrap all responses in <message to="name">...</message> blocks. ' +
        'Available destinations: `family`, `ops`.</system>',
    );
  });

  it('teaches explicit-tool delivery in task sessions', () => {
    const reminder = buildPostCompactionReminder([], 'daily-digest-a1b2');

    expect(reminder).toContain('send_message');
    expect(reminder).toContain('tasks/daily-digest-a1b2.md');
    expect(reminder).toContain('Available destinations: (none).');
    expect(reminder).not.toContain('<message to="name">');
  });
});

describe('PreCompact hook entry point', () => {
  // The hook is its own process: nothing else registers or starts a mailbox for it.
  it('starts the session mailbox and prints only the instructions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-'));
    const preload = path.join(dir, 'fake-mailbox.ts');
    fs.writeFileSync(
      preload,
      `import { mock } from 'bun:test';
       const calls = [];
       mock.module(${JSON.stringify(path.join(import.meta.dir, 'mailbox/sqlite/index.ts'))}, () => ({
         SqliteAgentMailbox: class {
           operations = {
             getDestinations: () => [{ name: 'family', displayName: 'Family', type: 'channel' }],
             getSessionRouting: () => ({ channelType: null, platformId: null, threadId: null }),
           };
           async start() { calls.push('start'); }
           async run(action) { calls.push('run'); return action(); }
           async stop() { calls.push('stop'); console.error('calls=' + calls.join()); }
         },
       }));`,
    );
    const child = Bun.spawnSync(
      [process.execPath, '--preload', preload, path.join(import.meta.dir, 'compact-instructions.ts')],
      { timeout: 10_000 },
    );
    fs.rmSync(dir, { recursive: true, force: true });
    expect(child.stderr.toString()).toContain('calls=start,run,stop');
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString()).toBe(`${buildCompactInstructions(['family'], null)}\n`);
  });
});
