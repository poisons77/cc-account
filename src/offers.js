import { requireSnapshot } from './accounts.js';
import { readJsonOr, writeJsonAtomic } from './jsonFile.js';
import { readRotationState, updateRotationState } from './rotationState.js';

/**
 * What Anthropic gives an account for a while and shows only on claude.ai, typed in by the person:
 * a free reset of the week, a free reset of one model's limit, or a boost such as 2x use. Each is
 * `{ account, kind, until }`, `until` in unix seconds; two of a kind are two entries.
 */
export const WEEKLY_RESET = 'weekly-reset';
const KIND = /^(?:[a-z0-9.]+-reset|\d+(?:\.\d+)?x)$/;
const BOOST = /^\d+(?:\.\d+)?x$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}$/;

const unixNow = () => Math.floor(Date.now() / 1000);

const readAll = (paths) => {
  const offers = readJsonOr(paths.offers, []);
  return Array.isArray(offers) ? offers : [];
};

/** The offers still running, the one that ends first on top. */
export const listOffers = (paths, now = unixNow()) =>
  readAll(paths).filter((offer) => offer.until > now).sort((a, b) => a.until - b.until);

/** Until when the last of an account's boosts runs, or null. */
export const boostEnd = (offers) => offers.filter(({ kind }) => BOOST.test(kind)).reduce((end, { until }) => Math.max(end, until), 0) || null;

/** How many times the usual work an account's running offers give: 2 for `2x`, 1 without a boost. */
export const boostOf = (offers) => offers.filter(({ kind }) => BOOST.test(kind)).reduce((most, { kind }) => Math.max(most, Number.parseFloat(kind)), 0) || 1;

/**
 * Tell the rotation which accounts have a free weekly reset, and until when: it uses such an account past
 * its switching limit. Writes only when something changed.
 */
export function publishResets(paths, now = unixNow()) {
  const resets = {};
  for (const { account, kind, until } of listOffers(paths, now)) if (kind === WEEKLY_RESET) resets[account] = until;
  if (JSON.stringify(readRotationState(paths).resets ?? {}) !== JSON.stringify(resets)) updateRotationState(paths, { resets });
}

/** `2026-12-25` and `15:59` in the local time zone, as unix seconds. */
function parseUntil(date, time = '23:59') {
  const moment = new Date(`${date}T${time}`);
  // A day the month does not have rolls over into the next one instead of failing.
  const real = DATE.test(date ?? '') && TIME.test(time) && moment.getDate() === Number(date.slice(8));
  if (!real) throw new Error('Give the end as a date and a time: 2026-12-25 15:59');
  return Math.floor(moment.getTime() / 1000);
}

export function addOffer(paths, account, kind, date, time, now = unixNow()) {
  requireSnapshot(paths, account);
  if (!KIND.test(kind ?? '')) {
    throw new Error(`Unknown offer '${kind}'. Use weekly-reset, fable-reset (any model's name), or a boost such as 2x.`);
  }
  const until = parseUntil(date, time);
  if (until <= now) throw new Error('That moment has passed already.');
  const offer = { account, kind, until };
  writeJsonAtomic(paths.offers, [...listOffers(paths, now), offer]);
  publishResets(paths, now);
  return offer;
}

/** Take out the account's offer of that kind that ends first. Returns it, or null when it has none. */
export function dropOffer(paths, account, kind, now = unixNow()) {
  const offers = listOffers(paths, now);
  const at = offers.findIndex((offer) => offer.account === account && offer.kind === kind);
  if (at < 0) return null;
  writeJsonAtomic(paths.offers, offers.toSpliced(at, 1));
  publishResets(paths, now);
  return offers[at];
}
