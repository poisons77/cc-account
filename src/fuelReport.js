import { createHash } from 'node:crypto';
import path from 'node:path';

import { accountDir, accountsWithExpiry } from './accounts.js';
import { fuelPlan, pace } from './fuel.js';
import { readJsonOr } from './jsonFile.js';
import { listOffers, WEEKLY_RESET } from './offers.js';
import { readPaceConfig } from './paceRotation.js';
import { readRotationState } from './rotationState.js';
import { barOf, inRotation } from './settings.js';
import { readUsage } from './usage.js';

const WEEK = 7 * 86400;

/** A window as it stands at `now`: one whose reset has passed since the reading is empty again. */
function current(window, now) {
  if (window.resets > now) return window;
  const weeks = Math.floor((now - window.resets) / WEEK) + 1;
  return { ...window, used: 0, resets: window.resets + weeks * WEEK };
}

/** The same short id on every machine that holds the account, whatever its name there. */
function stableId(paths, { name, meta }) {
  const uuid = readJsonOr(path.join(accountDir(paths, name), 'oauthAccount.json'), {})?.accountUuid ?? meta.email ?? name;
  return createHash('sha256').update(uuid).digest('hex').slice(0, 16);
}

/** Whether a window stands at the limit the account may be used up to. */
const atBar = (rotation, name, key, window, now) => Boolean(window) && window.used >= barOf(rotation, name, key)(window.resets - now);

/** Why the account cannot be used at all, as a fixed code, or null. */
function refusal(rotation, { name, expiresAt }, reading, now) {
  if (!inRotation(rotation, name)) return 'not-in-rotation';
  if (expiresAt !== null && expiresAt <= now * 1000) return 'login-ended';
  return reading?.windows ? null : 'not-read';
}

/**
 * How much to use now and with which account, from the last readings, the offers typed in and the
 * switching limits. With `model`, the plan is for that model where it has a limit of its own.
 * Rates are percent of one account's week per hour, all accounts together.
 *
 * - `rate` and `most`: see `fuelPlan`. `using`: the pace of the last hour, null when not known yet.
 * - `free`: `rate` less `using`: above zero there is more to use, below zero use is too fast.
 * - `account`: the one to use now, or null; `freeAt` then says when one is free again.
 * - `accounts`: each account's reading, with `refused` a fixed code when it cannot be used, and `full`
 *   when it stands at a switching limit now.
 */
export function fuelReport(paths, { model = null, now = Math.floor(Date.now() / 1000) } = {}) {
  const rotation = readPaceConfig(paths, null)?.rotation;
  const live = readRotationState(paths);
  const readings = readUsage(paths);
  const offers = listOffers(paths, now);

  const accounts = accountsWithExpiry(paths, live.email ?? null).map((account) => {
    const reading = readings[account.name];
    const week = reading?.windows && current(reading.windows.seven_day, now);
    const fiveHour = reading?.windows?.five_hour?.resets > now ? reading.windows.five_hour : null;
    return {
      name: account.name,
      id: stableId(paths, account),
      active: account.active,
      refused: refusal(rotation, account, reading, now),
      full: atBar(rotation, account.name, 'seven_day', week, now) || atBar(rotation, account.name, 'five_hour', fiveHour, now),
      week: week ?? null,
      fiveHour,
      models: (reading?.models ?? []).map((entry) => current(entry, now)),
      extra: reading?.extra ?? null,
      offers: offers.filter((offer) => offer.account === account.name).map(({ kind, until }) => ({ kind, until })),
      loginEndsAt: account.expiresAt === null ? null : Math.floor(account.expiresAt / 1000),
      readAt: reading?.readAt ?? null,
      problem: reading?.problem ?? null,
    };
  });

  const usable = accounts.filter((account) => !account.refused);
  const plan = fuelPlan(
    usable.map(({ name, week, fiveHour, models, offers: own }) => {
      const limited = model && models.find((entry) => entry.name.toLowerCase() === model.toLowerCase());
      return {
        name,
        used: week.used,
        resets: week.resets,
        bar: barOf(rotation, name, 'seven_day'),
        resetBy: own.find((offer) => offer.kind === WEEKLY_RESET)?.until ?? null,
        blockedUntil: atBar(rotation, name, 'five_hour', fiveHour, now) ? fiveHour.resets : null,
        model: limited ? { left: ((100 - limited.used) * limited.share) / 100, share: limited.share } : null,
      };
    }),
    now,
  );
  const using = pace(usable.map(({ name }) => readings[name].trail ?? []), now);
  return {
    model,
    ...plan,
    using,
    free: using === null ? null : plan.rate - using,
    account: plan.stages.find((stage) => stage.kind === 'use')?.account ?? null,
    accounts,
  };
}
