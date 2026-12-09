/**
 * One cutover at a time per update transaction.
 *
 * Cutover clears the snapshot leftovers (`snapshot.new`, `snapshot.prev`)
 * before it checks free space, and that check can refuse without stopping
 * anything, so a retry is cheap and easy to start twice. Without a lock, a
 * second attempt of the same transaction could delete the copy the first one
 * is still building, and the first could then fail or publish an incomplete
 * rollback copy.
 *
 * The controller runs from a `git archive` of scripts/ before any install, so
 * this file imports node builtins only (see controller-archive.test.ts).
 *
 * The lock file holds its owner as JSON. Claims use link(2), which is atomic
 * and fails when the file exists, so a reader never sees a half-written owner.
 * A lock whose owner has exited (crash, kill, reboot) is taken over, one
 * attempt at a time (see takeOver).
 *
 * src/community-portal/process-lock.ts is a sibling lock for the portal; it is
 * not imported here because the controller archive does not ship it. A fix to
 * owner liveness in one likely belongs in the other.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

interface CutoverLockOwner {
  pid: number;
  nonce: string;
  /** Process start time, so a reused pid after a reboot is not taken for the owner. */
  started: string;
}

/**
 * When `pid` started, tagged with how it was read: `proc:<boot id>:<ticks>` on
 * Linux, `ps:<lstart>` elsewhere, or '' when it cannot be read. The Linux form
 * counts clock ticks since boot, so a wall-clock step (NTP, VM resume) does not
 * change it, and the boot id tells a pid reused after a reboot apart.
 */
function processStarted(pid: number): string {
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      // Field 22; the name in field 2 may hold spaces or parentheses, so count from the last ')'.
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (ticks && boot) return `proc:${boot}:${ticks}`;
    } catch {
      // Fall back to ps.
    }
  }
  try {
    const started = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return started ? `ps:${started}` : '';
  } catch {
    return '';
  }
}

/** The owner in `file`, 'missing' when there is no file, or 'unreadable' when it is damaged. */
function readOwner(file: string): CutoverLockOwner | 'missing' | 'unreadable' {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
  try {
    const parsed = JSON.parse(text) as Partial<CutoverLockOwner>;
    const pid = parsed.pid;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return 'unreadable';
    return { pid, nonce: String(parsed.nonce ?? ''), started: String(parsed.started ?? '') };
  } catch {
    return 'unreadable';
  }
}

function sameOwner(a: CutoverLockOwner | string, b: CutoverLockOwner): boolean {
  return typeof a === 'object' && a.pid === b.pid && a.nonce === b.nonce;
}

function ownerAlive(owner: CutoverLockOwner): boolean {
  try {
    process.kill(owner.pid, 0);
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
  }
  if (!owner.started) return true;
  const started = processStarted(owner.pid);
  // Start times read two different ways cannot be compared: assume it is the owner.
  if (!started || started.split(':')[0] !== owner.started.split(':')[0]) return true;
  return started === owner.started;
}

const NO_SPACE = new Set(['ENOSPC', 'EDQUOT']);

/**
 * Claim the cutover lock of the transaction at `transactionRoot`. Returns the
 * release function; throws when another live cutover of the same update holds
 * it. The lock is also released when the process exits.
 */
export function claimCutoverLock(transactionRoot: string): () => void {
  const file = path.join(transactionRoot, 'cutover.lock');
  const owner: CutoverLockOwner = { pid: process.pid, nonce: randomUUID(), started: processStarted(process.pid) };
  const staged = `${file}.${owner.nonce}.tmp`;
  try {
    fs.writeFileSync(staged, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    fs.rmSync(staged, { force: true });
    throw noSpace(err, transactionRoot);
  }
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.linkSync(staged, file);
        return release(file, owner);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw noSpace(err, transactionRoot);
      }
      const current = readOwner(file);
      if (current === 'missing') continue;
      if (current === 'unreadable') throw unreadable(file);
      if (ownerAlive(current)) throw running(current, file);
      takeOver(file, current, staged, owner);
    }
    throw new Error(`Could not claim the cutover lock at ${file}. Run cutover again.`);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

/** ENOSPC or EDQUOT gets what the operator can free; any other error is returned as is. */
function noSpace(err: unknown, transactionRoot: string): unknown {
  if (!NO_SPACE.has((err as NodeJS.ErrnoException).code ?? '')) return err;
  return new Error(
    `No space left to start cutover in ${transactionRoot}. If no cutover is running, ` +
      `${path.join(transactionRoot, 'snapshot.new')} is a failed copy that is safe to delete; then run cutover again.`,
    { cause: err },
  );
}

/** `file` is the lock the live owner holds; named so a wrongly kept lock can be cleared by hand. */
function running(owner: CutoverLockOwner, file: string): Error {
  return new Error(
    `Another cutover of this update is running (pid ${owner.pid}). Wait for it to finish, then run status. ` +
      `If no cutover is running, delete ${file} and run cutover again.`,
  );
}

/**
 * Remove a dead owner's lock. Only one attempt may do this at a time: it holds
 * `<lock>.takeover` (claimed with link(2), like the lock) and reads the lock
 * again under it, so the file it removes is the dead one it read. A plain
 * claim cannot replace the lock meanwhile, since link(2) fails while it exists.
 *
 * A takeover file left by a crash in those few lines is not removed
 * automatically; the error names it.
 */
function takeOver(file: string, dead: CutoverLockOwner, staged: string, owner: CutoverLockOwner): void {
  const mutex = `${file}.takeover`;
  try {
    fs.linkSync(staged, mutex);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw noSpace(err, path.dirname(file));
    const holder = readOwner(mutex);
    if (typeof holder === 'object' && ownerAlive(holder)) throw running(holder, mutex);
    // The holder finished between our link and read: try the claim again.
    if (holder === 'missing') return;
    throw new Error(
      `A cutover stopped while taking over ${file}. If no cutover is running, delete ${mutex} and run cutover again.`,
    );
  }
  try {
    const current = readOwner(file);
    if (current === 'missing') return;
    if (current === 'unreadable') throw unreadable(file);
    if (!sameOwner(current, dead)) {
      if (ownerAlive(current)) throw running(current, file);
      return;
    }
    fs.rmSync(file, { force: true });
  } finally {
    if (sameOwner(readOwner(mutex), owner)) fs.rmSync(mutex, { force: true });
  }
}

function unreadable(file: string): Error {
  // Claims link a fully written file, so this is damage, not a claim in progress.
  return new Error(`Cannot read the cutover lock ${file}. If no cutover is running, delete it and run cutover again.`);
}

function release(file: string, owner: CutoverLockOwner): () => void {
  let released = false;
  const run = (): void => {
    if (released) return;
    released = true;
    process.removeListener('exit', run);
    if (sameOwner(readOwner(file), owner)) fs.rmSync(file, { force: true });
  };
  process.once('exit', run);
  return run;
}
