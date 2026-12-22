import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Take the lock `file`, or false when another process holds it. A lock older than `staleMs` is one a
 * crash left: it is first moved aside under a name of this process's own, since only one of two
 * processes finding it can move it, and a fresh lock moved by mistake is put back.
 */
export function takeLock(file, staleMs) {
  const isStale = (candidate) => Date.now() - fs.statSync(candidate).mtimeMs > staleMs;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.closeSync(fs.openSync(file, 'wx', 0o600));
      return true;
    } catch (error) {
      // Windows answers EPERM, not EEXIST, for a file its holder is deleting at this moment.
      if (process.platform === 'win32' && error.code === 'EPERM') return false;
      if (error.code !== 'EEXIST') throw error;
    }
    const aside = `${file}.${process.pid}-${Date.now()}`;
    try {
      if (!isStale(file)) return false;
      fs.renameSync(file, aside);
      if (!isStale(aside)) {
        if (!fs.existsSync(file)) fs.renameSync(aside, file);
        return false;
      }
      fs.rmSync(aside, { force: true });
    } catch {
      /* released or taken over meanwhile: try again */
    }
  }
  return false;
}

/** `withLock` for work that must not be interrupted by anything else in this process either. */
export function withLockSync(file, work, { staleMs, waitMs }) {
  const deadline = Date.now() + waitMs;
  while (!takeLock(file, staleMs)) {
    if (Date.now() > deadline) throw new Error('Another switch is still running. Nothing was changed. Try again in a moment.');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  try {
    return work();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/** Run `work` alone among all processes, waiting a moment for whoever holds the lock `file`. */
export async function withLock(file, work, { staleMs = 10_000, waitMs = 3000 } = {}) {
  const deadline = Date.now() + waitMs;
  while (!takeLock(file, staleMs)) {
    if (Date.now() > deadline) throw new Error('Another program is changing the same file. Try again.');
    await sleep(25);
  }
  try {
    return await work();
  } finally {
    fs.rmSync(file, { force: true });
  }
}
