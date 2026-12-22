import { spawn } from 'node:child_process';

import { readJson } from './jsonFile.js';
import { parseLine, readLines } from './jsonLines.js';

const { version } = readJson(new URL('../package.json', import.meta.url));

/** The part of Codex's answer cc-account uses, or null when it holds no limit. */
export function parseCodex(answer) {
  const main = answer?.rateLimits;
  if (!main) return null;
  const others = Object.values(answer.rateLimitsByLimitId ?? {}).filter((limit) => limit && limit.limitId !== main.limitId);
  const windows = [main, ...others].flatMap((limit) =>
    [limit.primary, limit.secondary]
      .filter((window) => typeof window?.usedPercent === 'number')
      .map(({ usedPercent, windowDurationMins, resetsAt }) => ({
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

/** Ask Codex once, over the app-server it offers to other programs. Rejects when it is missing, signed out or silent. */
export function askCodex(folder, waitMs) {
  return new Promise((resolve, reject) => {
    // npm installs `codex` as a .cmd on Windows, which only a shell runs.
    const child = spawn('codex app-server', { shell: true, cwd: folder, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const finish = (settle, value) => {
      clearTimeout(timer);
      // Closing its input is how the app-server is told to stop; this process does not wait for it.
      child.stdin.end();
      child.stdout.unref();
      child.unref();
      settle(value);
    };
    const fail = () => finish(reject, new Error('Codex gave no limits.'));
    const timer = setTimeout(() => {
      fail();
      child.kill();
    }, waitMs);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

    child.on('error', fail);
    child.on('exit', fail);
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
        else fail();
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'cc-account', title: 'cc-account', version } } });
  });
}
