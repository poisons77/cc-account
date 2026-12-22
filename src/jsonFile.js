import fs from 'node:fs';
import path from 'node:path';

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function readJsonOr(file, fallback = null) {
  try {
    return readJson(file);
  } catch {
    return fallback;
  }
}

/**
 * The file's JSON, or `fallback` when it does not exist. Any other failure throws: a file that is
 * there but unreadable must not be mistaken for an empty one and written back over.
 */
export function readJsonIfPresent(file, fallback) {
  try {
    return readJson(file);
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

// Windows refuses to replace a file while another process has it open, which lasts a moment.
const BUSY = ['EPERM', 'EACCES', 'EBUSY'];
const BUSY_TRIES = 10;
const BUSY_WAIT_MS = 20;

function replace(tmp, file) {
  for (let tries = 1; ; tries += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      if (tries === BUSY_TRIES || !BUSY.includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BUSY_WAIT_MS);
    }
  }
}

/** Temp file plus rename, so a concurrent reader sees old or new, never half. */
export function writeFileAtomic(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, content, { mode });
    replace(tmp, file);
  } catch (error) {
    // It can hold a token: nothing of it stays behind.
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

export function writeJsonAtomic(file, value, mode = 0o600) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}
