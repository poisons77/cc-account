import { usesKeychain } from './credentials.js';
import { WEEKLY_RESET } from './offers.js';
import { when } from './when.js';

/** What cc-account tells a person, in the same words on the command line, in the plugin and over MCP. */
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// `renew` cannot run on macOS, where the login it starts would reach the shared Keychain.
export const canRenew = !usesKeychain();

export function expiryLabel(expiresAt) {
  const left = expiresAt - Date.now();
  if (left <= 0) return 'login expired';
  // Rounded up, as Claude Code's own banner counts: 2d16h left reads as 3d.
  const span = left > DAY_MS ? `${Math.ceil(left / DAY_MS)}d` : `${Math.ceil(left / HOUR_MS)}h`;
  return `login expires in ${span}`;
}

export const expiryNotice = (account) =>
  `${account.lane ? `The lane of '${account.name}'` : `'${account.name}'`} ${expiryLabel(account.expiresAt)}`;

/** The command that renews a login: a lane's own, or the account's. */
const renewCommand = (account) => `cc-account ${account.lane ? 'lane' : 'renew'} ${account.name}`;

export const expiryWarning = (account) =>
  `${expiryNotice(account)}. ` +
  (canRenew
    ? `Renew: ${renewCommand(account)}`
    : `Sign in as ${account.meta.email} with /login, then: cc-account save ${account.name}`);

/** How long ago, coarsely: `just now`, `25m ago`, `3h ago`, `2d ago`. */
export function ago(secs) {
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

/** The reminder of an offer about to be lost, or of a reset worth taking now. */
function offerText({ account, kind, until, full }) {
  const what = kind === WEEKLY_RESET ? 'free weekly reset' : `free ${kind.replace('-', ' ')}`;
  const why = full ? `'${account}' is full` : `The ${what} of '${account}' ends ${when(until)}`;
  return `${why}: ${full ? `use its ${what}` : 'use it'} on claude.ai, Settings > Usage.`;
}

/** What the last automatic switch did, and why. */
function movedText({ from, to, back, newWeek }) {
  if (newWeek) return `Switched to '${to}': its quota ends first, and '${from}' has started a new week.`;
  return `Switched to '${to}': '${from}' ${back ? 'was the fallback' : 'reached its limit'}.`;
}

/** How fast the quota goes and how fast it may, or null before anything measured it. */
function paceText({ rate, allowed, burn, sustainable }) {
  // What all accounts spend together is what the stop is worked out from; `burn` is the live account's alone.
  if (rate > 0 && typeof allowed === 'number') {
    return `All accounts together: ${rate}% of an account per hour of work; ${allowed}% lasts.`;
  }
  if (typeof burn !== 'number') return null;
  return `Burning ${burn.toFixed(2)}x; ${sustainable} accounts sustain ${sustainable.toFixed(1)}x.`;
}

/** The rotation's forecast for all accounts together, in one line. */
export function forecastLine(forecast) {
  if (!forecast) return null;
  const pace = paceText(forecast);
  if (pace === null) return `${forecast.sustainable} accounts in rotation; the current burn is not measured yet.`;
  if (forecast.ending?.resets > Date.now() / 1000) {
    const { name, left, resets } = forecast.ending;
    return `${pace} '${name}' has ${left}% left to use by ${when(resets)}: slowing down before then saves nothing.`;
  }
  if (!forecast.runsOutAt) return `${pace} At this pace the quota lasts until the resets.`;
  const back = forecast.resumesAt ? `, back ${when(forecast.resumesAt)}` : '';
  return `${pace} At this pace every account runs out ${when(forecast.runsOutAt)}${back}.`;
}

/** Why the rotation stopped to ask. */
export function questionReason({ reason, name: target, used, readAt }, now = Math.floor(Date.now() / 1000)) {
  if (reason === 'spent') return `Rotation stopped: '${target}' was already at ${used}% when it switched there.`;
  const age = typeof readAt === 'number' ? `was last read ${ago(now - readAt)}` : 'has never been read';
  return `Rotation stopped: '${target}' ${age}, so its use is unknown.`;
}

/** What the rotation stopped to ask, and how to answer it. */
export const questionText = (question, now) =>
  `${questionReason(question, now)} ` +
  (question.reason === 'spent'
    ? 'Pick an account with /cc-account <name>; /cc-account status compares them.'
    : `Switch anyway with /cc-account ${question.name}, or pick another; /cc-account status compares them.`);

const LIMIT_NAMES = { 300: '5-hour', 1440: 'daily', 10080: 'weekly' };

/** A limit as a person calls it, by how many minutes its window lasts. */
export const limitName = (minutes) => LIMIT_NAMES[minutes] ?? (minutes ? `${Math.round(minutes / 60)}-hour` : 'use');

export function holdText(hold) {
  const next = hold.next ? ` '${hold.next.name}' frees up ${when(hold.next.at)}.` : '';
  const renew = hold.renew.length ? ` Renew to bring back: ${hold.renew.join(', ')}.` : '';
  return `All accounts are out of quota: hold off on new work.${next}${renew}`;
}

/** The answer of `alerts` with each entry's sentence as `text`, and without the accounts' `meta`. */
export const alertTexts = (state) => ({
  ...state,
  logins: state.logins.map(({ meta, ...account }) => ({ ...account, text: expiryWarning({ meta, ...account }) })),
  hold: state.hold && { ...state.hold, text: holdText(state.hold) },
  forecast: state.forecast && { ...state.forecast, text: forecastLine(state.forecast) },
  offers: state.offers.map((offer) => ({ ...offer, text: offerText(offer) })),
  moved: state.moved && { ...state.moved, text: movedText(state.moved) },
  question: state.question && { ...state.question, text: questionText(state.question) },
});
