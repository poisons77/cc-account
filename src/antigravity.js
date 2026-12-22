import { exec } from 'node:child_process';

import { parseLine } from './jsonLines.js';

const MINUTES = { weekly: 7 * 1440, daily: 1440 };

/** The part of the `/usage` answer cc-account uses, or null when it holds no limit. */
export function parseAntigravity(answer) {
  const groups = answer?.command?.name === 'usage' ? (answer.command.data?.groups ?? []) : [];
  const windows = groups.flatMap(({ name, buckets }) =>
    (buckets ?? [])
      .filter((bucket) => typeof bucket?.remaining_fraction === 'number')
      .map(({ window, remaining_fraction, reset_time }) => ({
        // Models share a limit by group; the only group there is, is the account's own limit.
        limit: groups.length === 1 ? null : name,
        minutes: MINUTES[window] ?? null,
        // A fraction less another leaves dust behind, such as 39.99999.
        used: Math.round((1 - remaining_fraction) * 1e4) / 100,
        resets: Date.parse(reset_time) ? Math.floor(Date.parse(reset_time) / 1000) : null,
      })),
  );
  return windows.length === 0 ? null : { plan: null, windows, allowed: null, freeResets: null };
}

/** Ask Antigravity once, with the command it answers without a model. Rejects when it is missing or fails. */
export function askAntigravity(folder, waitMs) {
  return new Promise((resolve, reject) => {
    // Its own limit ends it first: stopping the shell would leave the program behind on Windows.
    const command = `agy -p "/usage" --output-format json --print-timeout ${Math.max(1, Math.floor(waitMs / 1000) - 2)}s`;
    const child = exec(command, { cwd: folder, timeout: waitMs, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(parseAntigravity(parseLine(stdout.trim())));
    });
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}
