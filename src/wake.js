import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** cc-account itself, for the work it starts in another process. */
export const CLI = fileURLToPath(new URL('../bin/cc-account.js', import.meta.url));

// How often open sessions keep the readings going when nobody asks for them.
export const WAKE_EVERY_MS = 5 * 60 * 1000;

/**
 * Start `fuel --refresh` in a detached process, which reads the accounts, switches when due and
 * publishes the outlook. Nothing when one started less than `everyMs` ago, by any session. Callers
 * wait on nothing, and it throws nothing: the next one tries again.
 */
export function wake(paths, everyMs = WAKE_EVERY_MS, now = Date.now()) {
  try {
    if (now - fs.statSync(paths.usageTried).mtimeMs < everyMs) return false;
  } catch {
    // Never run: due.
  }
  try {
    fs.mkdirSync(path.dirname(paths.usageTried), { recursive: true });
    fs.writeFileSync(paths.usageTried, '');
    const child = spawn(process.execPath, [CLI, 'fuel', '--refresh'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
