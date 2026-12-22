import { expiringAccounts, expiryLevel } from './accounts.js';
import { fuelReport } from './fuelReport.js';
import { expiringLanes } from './lanes.js';
import { WEEKLY_RESET } from './offers.js';
import { holdOf, paceOutlook, paceQuestion, readPaceConfig } from './paceRotation.js';
import { readRotationState } from './rotationState.js';
import { barOf, sessionNotices } from './settings.js';

const DAY_SECS = 86400;

function dueOffers(paths, now) {
  let rotation;
  let accounts;
  try {
    rotation = readPaceConfig(paths, null)?.rotation;
    accounts = fuelReport(paths, { now }).accounts;
  } catch {
    // An unreadable cc-pace config is reported by the commands that need it, not every minute.
    return [];
  }
  return accounts.flatMap(({ name, week, models, offers }) =>
    offers.flatMap(({ kind, until }) => {
      if (!week || !kind.endsWith('-reset')) return [];
      const model = models.find((entry) => `${entry.name.toLowerCase()}-reset` === kind);
      const used = kind === WEEKLY_RESET ? week.used : (model?.used ?? 0);
      const bar = kind === WEEKLY_RESET ? barOf(rotation, name, 'seven_day')(week.resets - now) : 100;
      const full = used >= bar;
      return used > 0 && (full || until - now <= DAY_SECS) ? [{ account: name, kind, until, full }] : [];
    }),
  );
}

/**
 * Everything a session should be told, in one read cheap enough to repeat every minute: no
 * `claude` process is started, so the live account is the one last published to cc-pace.
 *
 * - `logins`: each login within three days of its end, with its `meta` and level (see `expiryLevel`);
 *   a lane's login is marked `lane: true`.
 * - `hold`: when no account can take work, which frees up first; null otherwise, and always null
 *   without cc-pace, which is the only one that knows usage.
 * - `forecast`: cc-pace's forecast for all accounts together, passed on as published, or null.
 * - `question`: what cc-pace's rotation stopped to ask (see `paceQuestion`), or null.
 * - `offers`: each free reset to take now: in its last day, or with the account's week `full`. One
 *   that would give nothing back, its week or its model's limit still unused, is left out.
 * - `notices`: whether sessions are told about `hold` at all.
 */
export function alerts(paths, now = Date.now()) {
  const outlook = paceOutlook(paths, Math.floor(now / 1000));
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
    question: paceQuestion(paths, live.active ?? null),
    notices: sessionNotices(paths),
  };
}
