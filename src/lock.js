import fs from 'node:fs';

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
