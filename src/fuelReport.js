import { accountsWithExpiry } from './accounts.js';
import { barOf, inRotation, windowRooms } from './bars.js';
import { fuelPlan, pace } from './fuel.js';
import { boostEnd, listOffers, WEEKLY_RESET } from './offers.js';
import { readLineConfig } from './rotationConfig.js';
import { readRotationState } from './rotationState.js';
import { readUsage } from './usage.js';

const WEEK = 7 * 86400;

/** A weekly window as it stands at `now`: one whose reset has passed since the reading is empty again. */
function current(window, now) {
  if (window.resets > now) return window;
  const weeks = Math.floor((now - window.resets) / WEEK) + 1;
  return { ...window, used: 0, resets: window.resets + weeks * WEEK };
}

/** Why the account cannot be used at all, as a fixed code, or null. */
function refusal(rotation, { name, expiresAt }, reading, now) {
  if (!inRotation(rotation, name)) return 'not-in-rotation';
  if (expiresAt !== null && expiresAt <= now * 1000) return 'login-ended';
  return reading?.windows?.seven_day ? null : 'not-read';
}

/**
 * How much to use now and with which account, from the last readings, the offers typed in and the
 * switching limits. With `model`, the plan is for that model where it has a limit of its own.
 * Rates are percent of one account's week per hour, all accounts together.
 *
 * - `rate` and `most`: see `fuelPlan`. `using`: the pace of the last hour, null when not known yet.
 * - `free`: `rate` less `using`: above zero there is more to use, below zero use is too fast.
 * - `account`: the one to use now, or null; `freeAt` then says when one is free again.
 * - `accounts`: each account's reading, with `refused` a fixed code when it cannot be used, `room` the
 *   percent left under its tightest switching limit, `full` when there is none, `weekFull` when the week
 *   is what is full, and `freeAt` when the last window holding it resets.
 */
export function fuelReport(paths, { model = null, now = Math.floor(Date.now() / 1000) } = {}) {
  const rotation = readLineConfig(paths, null)?.rotation;
  const live = readRotationState(paths);
  const readings = readUsage(paths);
  const offers = listOffers(paths, now);

  const accounts = accountsWithExpiry(paths, live.email ?? null).map((account) => {
    const reading = readings[account.name];
    const own = offers.filter((offer) => offer.account === account.name).map(({ kind, until }) => ({ kind, until }));
    const week = reading?.windows?.seven_day ? current(reading.windows.seven_day, now) : null;
    const fiveHour = reading?.windows?.five_hour?.resets > now ? reading.windows.five_hour : null;
    const rooms = windowRooms(
      rotation,
      account.name,
      { ...reading?.windows, seven_day: week },
      now,
      own.find((offer) => offer.kind === WEEKLY_RESET)?.until,
    );
    const over = rooms.filter(({ room }) => room <= 0);
    return {
      name: account.name,
      active: account.active,
      refused: refusal(rotation, account, reading, now),
      full: over.length > 0,
      weekFull: over.some(({ key }) => key === 'seven_day'),
      room: Math.round(Math.min(100, ...rooms.map(({ room }) => room))),
      freeAt: over.length > 0 ? Math.max(...over.map(({ resets }) => resets)) : null,
      blockedUntil: over.find(({ key }) => key === 'five_hour')?.resets ?? null,
      week,
      fiveHour,
      models: (reading?.models ?? []).map((entry) => current(entry, now)),
      extra: reading?.extra ?? null,
      offers: own,
      loginEndsAt: account.expiresAt === null ? null : Math.floor(account.expiresAt / 1000),
      readAt: reading?.readAt ?? null,
      problem: reading?.problem ?? null,
    };
  });

  const usable = accounts.filter((account) => !account.refused);
  const plan = fuelPlan(
    usable.map(({ name, week, blockedUntil, models, offers: own }) => {
      const limited = model && models.find((entry) => entry.name.toLowerCase() === model.toLowerCase());
      return {
        name,
        used: week.used,
        // No week ends later than that: a damaged date must not have the plan played years ahead.
        resets: Math.min(week.resets, now + WEEK),
        bar: barOf(rotation, name, 'seven_day'),
        resetBy: own.find((offer) => offer.kind === WEEKLY_RESET)?.until ?? null,
        boostUntil: boostEnd(own),
        blockedUntil,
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
