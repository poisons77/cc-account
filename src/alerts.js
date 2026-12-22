import { expiringAccounts, expiryLevel } from './accounts.js';
import { fuelReport } from './fuelReport.js';
import { expiringLanes } from './lanes.js';
import { WEEKLY_RESET } from './offers.js';
import { holdOf, rotationOutlook, rotationQuestion } from './rotationConfig.js';
import { readRotationState } from './rotationState.js';
import { sessionNotices } from './settings.js';

const DAY_SECS = 86400;
// Long enough for every session's minute poll to see a switch once.
const MOVE_TOLD_SECS = 3 * 60;

function dueOffers(paths, now) {
  let accounts;
  try {
    accounts = fuelReport(paths, { now }).accounts;
  } catch {
    // An unreadable config is reported by the commands that need it, not every minute.
    return [];
  }
  return accounts.flatMap(({ name, week, full: weekFull, models, offers }) =>
    offers.flatMap(({ kind, until }) => {
      if (!week || !kind.endsWith('-reset')) return [];
      const model = models.find((entry) => `${entry.name.toLowerCase()}-reset` === kind);
      const used = kind === WEEKLY_RESET ? week.used : (model?.used ?? 0);
      const full = kind === WEEKLY_RESET ? weekFull : used >= 100;
      // The week starts again by itself within a day, and the reset outlives it: taking it now wastes it.
      if (week.resets < until && week.resets - now <= DAY_SECS) return [];
      return used > 0 && (full || until - now <= DAY_SECS) ? [{ account: name, kind, until, full }] : [];
    }),
  );
}

/**
 * Everything a session should be told, in one read cheap enough to repeat every minute: no
 * `claude` process is started, so the live account is the one last published.
 *
 * - `logins`: each login within three days of its end, with its `meta` and level (see `expiryLevel`);
 *   a lane's login is marked `lane: true`.
 * - `hold`: when no account can take work, which frees up first; null otherwise, and always null
 *   until the rotation has ranked the accounts, which it does as the status line renders.
 * - `forecast`: the rotation's forecast for all accounts together, passed on as published, or null.
 * - `question`: what the rotation stopped to ask (see `rotationQuestion`), or null.
 * - `offers`: each free reset to take now: in its last day, or with the account's week `full`. One
 *   that would give nothing back, its week or its model's limit still unused, is left out, and so
 *   is one whose week starts again by itself within a day.
 * - `moved`: the automatic switch of the last minutes, `{ from, to, at }`, or null.
 * - `notices`: whether sessions are told about `hold` at all.
 */
export function alerts(paths, now = Date.now()) {
  const outlook = rotationOutlook(paths, Math.floor(now / 1000));
  const live = readRotationState(paths);
  return {
    logins: [
      ...expiringAccounts(paths, live.email ?? null, now).map(({ name, meta, expiresAt }) => ({
        name,
        meta,
        expiresAt,
        level: expiryLevel(expiresAt, now),
      })),
      ...expiringLanes(paths, now),
    ],
    hold: outlook && holdOf(outlook.accounts, Math.floor(now / 1000)),
    forecast: outlook?.forecast ?? null,
    offers: dueOffers(paths, Math.floor(now / 1000)),
    question: rotationQuestion(paths, live.active ?? null),
    moved: Math.floor(now / 1000) - (live.moved?.at ?? 0) <= MOVE_TOLD_SECS ? live.moved : null,
    notices: sessionNotices(paths),
  };
}
