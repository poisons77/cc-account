import { EXPIRY_URGENT_MS } from './accounts.js';
import { barOf, inRotation, LAST_SECS, modeOf, windowRooms } from './bars.js';
import { RESET_BAR } from './fuel.js';
import { fuelReport } from './fuelReport.js';
import { readJsonOr, writeJsonAtomic } from './jsonFile.js';
import { WEEKLY_RESET } from './offers.js';
import { readLineConfig } from './rotationConfig.js';
import { computePace } from './statusline/pace.js';
import { ledgerOf, outlook, promptHistoryPath, readActivity, simulate, workedHours } from './statusline/pool.js';
import { hasLanes, readUsage, refreshUsage } from './usage.js';

/**
 * What the readings say about the accounts together: which to use next, and how long they last. Made
 * after each reading and kept in `paths.outlook`, so the status line, the alerts, `rotate` and `list`
 * show one judgement, with or without a status line. Internal: no other program reads it.
 */
const WEEK = 7 * 86400;
// A reading older than this says little about an account other programs may be using.
export const FRESH_SECS = 15 * 60;

/**
 * Every account in rotation, best first: the usable ones, those read lately before the rest, in the
 * order the fuel plan uses them, then by room. An account never read counts as usable: assuming the
 * worst of it would strand the person on a spent one for no reason.
 */
export function rankAccounts(report, rotation, now) {
  const planned = report.stages.filter((stage) => stage.kind === 'use').map((stage) => stage.account);
  const place = (name) => (planned.includes(name) ? planned.indexOf(name) : planned.length);
  const fresh = ({ readAt }) => now - (readAt ?? 0) <= FRESH_SECS;
  return report.accounts
    .filter((account) => inRotation(rotation, account.name))
    .map(({ name, full, room, freeAt, loginEndsAt, readAt }) => {
      // Switching into a login about to end would land on an account that logs out mid-turn.
      const ending = loginEndsAt !== null && loginEndsAt - now <= EXPIRY_URGENT_MS / 1000;
      const reason = ending ? 'login' : full ? 'spent' : null;
      return { name, eligible: reason === null, reason, room, freeAt: reason === 'spent' ? freeAt : null, readAt };
    })
    .sort((a, b) => b.eligible - a.eligible || fresh(b) - fresh(a) || place(a.name) - place(b.name) || b.room - a.room);
}

/**
 * Whether the accounts in rotation, together, last at the current burn.
 *
 * `burn` is the live account's weekly pace and `sustainable` how many accounts can be drawn on: each
 * refills once a week, so N of them sustain N.0x. An account whose login is about to end is not
 * counted. `rate` is what the last hour used, all accounts together, the same pace `fuel` gives other
 * programs, or the usual burn per hour of work after an idle one; `allowed` is the most they sustain; the
 * stop and refill are played forward from them over the hours this person works, or from `burn` held around the clock while there is no work pattern yet. Unused free weekly resets count,
 * as they do in the fuel plan, and each account counts up to its switching limit, so the two never disagree on
 * whether there is room.
 *
 * `fullAt` is when each usable account reaches its weekly limit, by name: the live one is used first, the
 * others in the order of the ranking. Null for one that lasts the week, or without a work pattern.
 *
 * `ending` is what the live account has left in the last hours of its week, `{ name, left, resets }`: it is lost at
 * the reset, so slowing down before then saves nothing, whatever the rest of the week allows. Null otherwise.
 */
function forecast(report, rotation, ranked, ledger, activity, now) {
  const counted = report.accounts.filter(({ name }) => ranked.some((entry) => entry.name === name && entry.reason !== 'login'));
  const accounts = counted.map(({ name, week, offers }) => ({
    name,
    used: week ? Math.round(week.used) : null,
    resets: week?.resets ?? null,
    resetBy: offers.find((offer) => offer.kind === WEEKLY_RESET)?.until ?? null,
  }));
  const week = report.accounts.find((account) => account.active)?.week;
  const limit = week && { used_percentage: week.used, resets_at: week.resets };

  const pace = computePace(limit, WEEK, now);
  const burn = pace?.reliable ? Number(pace.ratio.toFixed(2)) : null;
  const line = ranked
    .filter(({ eligible }) => eligible)
    .map(({ name }) => report.accounts.find((account) => account.name === name))
    .filter((account) => account.week)
    .sort((a, b) => b.active - a.active);
  const rooms = line.map(({ name, week: seven_day }) => {
    const { resetBy } = accounts.find((account) => account.name === name);
    return Math.max(0, windowRooms(rotation, name, { seven_day }, now, resetBy)[0]?.room ?? 0);
  });
  const limited = accounts.map((account) => {
    const own = barOf(rotation, account.name, 'seven_day');
    return { ...account, bar: (secsLeft, freeReset) => (freeReset ? Math.max(own(secsLeft), RESET_BAR) : own(secsLeft)) };
  });
  const work = outlook({ accounts: limited, rooms, ledger, activity, limit, lastHour: report.using, windowSecs: WEEK, now });
  const flat = () => (burn > 0 ? simulate(limited, () => (burn * 100) / WEEK, WEEK, now) : { runsOutAt: null, resumesAt: null });
  const { runsOutAt, resumesAt } = work ?? flat();
  const [live] = line;
  const left = Math.round(rooms[0] ?? 0);
  const endsSoon = live?.active && live.week.resets > now && live.week.resets - now <= LAST_SECS;
  // With everything used up before that reset, slowing down does help.
  const ending = endsSoon && left > 0 && !(runsOutAt !== null && runsOutAt < live.week.resets) ? { name: live.name, left, resets: live.week.resets } : null;
  return {
    at: now,
    window: 'seven_day',
    burn,
    sustainable: accounts.length,
    rate: work?.rate ?? null,
    allowed: work?.allowed ?? null,
    accounts,
    runsOutAt,
    resumesAt,
    ending,
    fullAt: Object.fromEntries(line.map(({ name }, index) => [name, work?.usedUp[index] ?? null])),
  };
}

/** Judge the last readings and keep the answer. With the rotation off there is nothing to say. */
export function publishOutlook(paths, now = Math.floor(Date.now() / 1000)) {
  const rotation = readLineConfig(paths, null)?.rotation;
  const previous = readJsonOr(paths.outlook, {}) ?? {};
  if (modeOf(rotation) === 'off') {
    if (previous.ranking) writeJsonAtomic(paths.outlook, {});
    return;
  }
  const report = fuelReport(paths, { now });
  const ranked = rankAccounts(report, rotation, now);
  const readings = readUsage(paths);
  const ledger = ledgerOf(ranked.map(({ name }) => readings[name]?.trail ?? []));
  const activity = workedSoFar(paths, previous.activity, ledger, now);
  writeJsonAtomic(paths.outlook, {
    ranking: { at: now, accounts: ranked },
    forecast: forecast(report, rotation, ranked, ledger, activity, now),
    activity,
  });
}

/**
 * The hours worked in the last two weeks: those with a prompt, and those the accounts were used in, which
 * headless work fills without one. They are kept here, since the readings go back one week only.
 */
function workedSoFar(paths, known, ledger, now) {
  // Before the first outlook, the status line's own record of two weeks is where they are.
  const before = known ?? { hours: Object.keys(readJsonOr(paths.lineState, {})?.ledger?.hours ?? {}).map(Number) };
  const activity = readActivity(before, promptHistoryPath(), now);
  const oldest = now / 3600 - 14 * 24;
  return { ...activity, hours: [...workedHours(activity, ledger)].filter((hour) => hour >= oldest).sort((a, b) => a - b) };
}

/**
 * Bring the readings up to date. Without `asked`, nobody is waiting for the answer by name, and
 * Anthropic is asked only where a lane was made for it; the status line's readings always count.
 */
export const refreshReadings = (paths, now) => refreshUsage(paths, now, { ask: hasLanes(paths) });

/** Up-to-date readings and their outlook, for a command that shows or follows it. Never throws. */
export async function takeStock(paths) {
  try {
    await refreshReadings(paths);
    publishOutlook(paths);
  } catch {
    // Settings that do not parse, say: the command works on what was last published.
  }
}
