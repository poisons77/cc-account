import fs from 'node:fs';
import path from 'node:path';

// What describes the accounts and the work done: the settings, the last readings, and the history the
// burn, the shares and the model mix are measured from. Logs and time stamps start anew.
const KEPT = ['config.json', 'rotation-state.json', 'burn-history.json', 'sessions', 'models'];

/**
 * Copy the settings and history cc-pace kept, once: as long as cc-account has no folder of its own for
 * them. cc-pace's files are only read, so it goes on as before where it is still used. Never throws,
 * and lands whole or not at all: every session starts this at the same moment after an update.
 */
export function adoptPace({ lineConfig, paceDir }) {
  const dir = path.dirname(lineConfig);
  if (!paceDir || fs.existsSync(dir) || !fs.existsSync(path.join(paceDir, 'config.json'))) return false;
  const copy = `${dir}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(copy, { recursive: true });
    for (const name of KEPT) {
      const from = path.join(paceDir, name);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(copy, name), { recursive: true });
    }
    fs.renameSync(copy, dir);
    return true;
  } catch {
    fs.rmSync(copy, { recursive: true, force: true });
    return false;
  }
}
