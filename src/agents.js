import fs from 'node:fs';
import path from 'node:path';

import { askAntigravity } from './antigravity.js';
import { askCodex } from './codex.js';
import { readJsonOr, writeJsonAtomic } from './jsonFile.js';
import { takeLock } from './lock.js';

/**
 * How full the accounts of the other agents on this computer are. Each agent's own program is asked:
 * its login is never opened here, and its company is reached by that program alone. `agents.json` keeps
 * the last answers, without the accounts they are about.
 *
 * `folder` is where the agent keeps its files, there once it was used; its program is started in it, never
 * in the project's folder, where a Windows shell would look for the program first. `ask` gives `{ plan, windows,
 * allowed, freeResets }`, each window `{ limit, minutes, used, resets }`: `limit` is null for the account's own
 * limit, else what it is for; `minutes` and `resets` are null when not told.
 */
const AGENTS = [
  { name: 'Codex', folder: (paths) => paths.codexHome, used: 'sessions', ask: askCodex },
  { name: 'Antigravity', folder: (paths) => paths.antigravity, used: 'conversations', ask: askAntigravity },
];

const READ_EVERY_SECS = 3 * 60;
// They start, ask their company and answer in two to five seconds.
const ANSWER_WITHIN_MS = 15 * 1000;
const LOCK_STALE_MS = 60 * 1000;

/**
 * The last reading of each agent used on this computer, asked again when it is over three minutes old:
 * what `ask` gives, with `name`, `readAt`, `triedAt` and `problem`, which says why there is no newer one.
 * Never throws.
 */
export async function refreshAgents(paths, { now = Math.floor(Date.now() / 1000), waitMs = ANSWER_WITHIN_MS } = {}) {
  const here = AGENTS.filter(({ folder, used }) => fs.existsSync(path.join(folder(paths), used)));
  if (here.length === 0) return [];
  const kept = readJsonOr(paths.agents, {}) ?? {};
  const due = here.filter(({ name }) => now - (kept[name]?.triedAt ?? 0) >= READ_EVERY_SECS);
  const answers = (records) => here.filter(({ name }) => records[name]).map(({ name }) => ({ name, ...records[name] }));

  const lock = `${paths.agents}.lock`;
  try {
    if (due.length === 0) return answers(kept);
    fs.mkdirSync(path.dirname(paths.agents), { recursive: true, mode: 0o700 });
    if (!takeLock(lock, LOCK_STALE_MS)) return answers(kept);
  } catch {
    return answers(kept);
  }
  try {
    const read = await Promise.all(
      due.map(async ({ name, folder, ask }) => {
        const reading = await ask(folder(paths), waitMs).catch(() => null);
        if (reading) return [name, { ...reading, readAt: now, triedAt: now, problem: null }];
        return [name, { ...kept[name], triedAt: now, problem: `${name} did not give its limits. Open it and check that it is signed in.` }];
      }),
    );
    const records = { ...kept, ...Object.fromEntries(read) };
    writeJsonAtomic(paths.agents, records);
    return answers(records);
  } catch {
    return answers(kept);
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * The fastest steady use of the account's longest limit that lasts until it resets, as `{ rate, until,
 * minutes }` in percent per hour, or null when that says nothing: not started, used up, or about to reset.
 */
export function lastingPace({ windows = [] }, now) {
  const [longest] = windows.filter(({ limit, resets }) => limit === null && resets > now).sort((a, b) => b.minutes - a.minutes);
  if (!longest || longest.used <= 0 || longest.used >= 100 || longest.resets - now < 3600) return null;
  return { rate: ((100 - longest.used) * 3600) / (longest.resets - now), until: longest.resets, minutes: longest.minutes };
}
