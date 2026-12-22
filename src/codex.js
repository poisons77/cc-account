import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { readJson, readJsonOr, writeJsonAtomic } from './jsonFile.js';
import { parseLine, readLines } from './jsonLines.js';
import { takeLock } from './lock.js';

/**
 * How full the Codex account signed in on this computer is. Codex's own program is asked, over the
 * app-server it offers to other programs: its login is never opened here, and OpenAI is reached by
 * Codex alone. The last answer is kept in `codex.json`, without the account it is about.
 */
const { version } = readJson(new URL('../package.json', import.meta.url));

const READ_EVERY_SECS = 3 * 60;
// Codex starts, asks OpenAI and answers in two or three seconds.
const ANSWER_WITHIN_MS = 10 * 1000;
const LOCK_STALE_MS = 60 * 1000;
const NO_ANSWER = 'Codex did not give its limits. Open Codex and check that it is signed in.';

/** The part of Codex's answer cc-account uses, or null when it holds no limit. */
export function parseCodex(answer) {
  const main = answer?.rateLimits;
  if (!main) return null;
  const others = Object.values(answer.rateLimitsByLimitId ?? {}).filter((limit) => limit && limit.limitId !== main.limitId);
  const windows = [main, ...others].flatMap((limit) =>
    [limit.primary, limit.secondary]
      .filter((window) => typeof window?.usedPercent === 'number')
      .map(({ usedPercent, windowDurationMins, resetsAt }) => ({
        // Null for the account's own limits, else what the limit is for, such as one model.
        limit: limit === main ? null : (limit.limitName ?? limit.limitId),
        minutes: windowDurationMins ?? null,
        used: usedPercent,
        resets: resetsAt ?? null,
      })),
  );
  if (windows.length === 0) return null;
  const resets = answer.rateLimitResetCredits;
  const ends = (resets?.credits ?? []).filter(({ status, expiresAt }) => status === 'available' && expiresAt).map(({ expiresAt }) => expiresAt);
  return {
    plan: main.planType ?? null,
    windows,
    // Codex's own word on it: null when it does not say.
    allowed: answer.ordinaryUsageAllowed ?? null,
    freeResets: { count: resets?.availableCount ?? 0, firstEnds: ends.length > 0 ? Math.min(...ends) : null },
  };
}

/** Ask Codex once. Rejects when it is missing, signed out or silent. */
function askCodex(paths, waitMs) {
  return new Promise((resolve, reject) => {
    // npm installs `codex` as a .cmd on Windows, which only a shell runs. The shell looks in the current
    // folder first there, so that is Codex's own folder and never the project's.
    const child = spawn('codex app-server', { shell: true, cwd: paths.codexHome, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const finish = (settle, value) => {
      clearTimeout(timer);
      // Closing its input is how the app-server is told to stop; this process does not wait for it.
      child.stdin.end();
      child.stdout.unref();
      child.unref();
      settle(value);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error(NO_ANSWER));
      child.kill();
    }, waitMs);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

    child.on('error', () => finish(reject, new Error(NO_ANSWER)));
    child.on('exit', () => finish(reject, new Error(NO_ANSWER)));
    // A program that ended before reading: its exit says so.
    child.stdin.on('error', () => {});
    readLines(child.stdout, (line) => {
      const message = parseLine(line);
      if (message?.id === 1 && message.result) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read' });
      } else if (message?.id === 1 || message?.id === 2) {
        const reading = parseCodex(message.result);
        if (reading) finish(resolve, reading);
        else finish(reject, new Error(NO_ANSWER));
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'cc-account', title: 'cc-account', version } } });
  });
}

/**
 * The Codex account's last reading, asked again when it is over three minutes old: `{ plan, windows,
 * allowed, freeResets, readAt, triedAt, problem }`, or null when Codex was never used on this computer.
 * Never throws: `problem` says why there is no newer reading.
 */
export async function refreshCodex(paths, { now = Math.floor(Date.now() / 1000), waitMs = ANSWER_WITHIN_MS } = {}) {
  if (!fs.existsSync(path.join(paths.codexHome, 'sessions'))) return null;
  const last = readJsonOr(paths.codex, null);
  if (last && now - last.triedAt < READ_EVERY_SECS) return last;

  const lock = `${paths.codex}.lock`;
  try {
    fs.mkdirSync(path.dirname(paths.codex), { recursive: true, mode: 0o700 });
    if (!takeLock(lock, LOCK_STALE_MS)) return last;
  } catch {
    return last;
  }
  try {
    const record = await askCodex(paths, waitMs).then(
      (reading) => ({ ...reading, readAt: now, triedAt: now, problem: null }),
      (error) => ({ ...last, triedAt: now, problem: error.message }),
    );
    writeJsonAtomic(paths.codex, record);
    return record;
  } catch {
    return last;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * The fastest steady use of the account's longest limit that lasts until it resets, as `{ rate, until,
 * minutes }` in percent per hour, or null when that says nothing: not started, used up, or about to reset.
 */
export function codexPace(reading, now) {
  const [longest] = (reading.windows ?? []).filter(({ limit, resets }) => limit === null && resets > now).sort((a, b) => b.minutes - a.minutes);
  if (!longest || longest.used <= 0 || longest.used >= 100 || longest.resets - now < 3600) return null;
  return { rate: ((100 - longest.used) * 3600) / (longest.resets - now), until: longest.resets, minutes: longest.minutes };
}
