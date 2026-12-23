import { WEEKLY_RESET } from './offers.js';
import { when } from './when.js';

/**
 * When to tell the person to press a free weekly reset, which only they can do on claude.ai, and in
 * which words. Pure: src/resetMail.js reads the files and sends.
 */
const HOUR = 3600;
const DAY = 24 * HOUR;
const LEAD_SECS = 5 * HOUR;
const NIGHT_FROM = 20;
const NIGHT_UNTIL = 8;
// The last hour of the evening before in which news about the night still finds people awake.
const EVENING = 19;

const hourOf = (secs) => new Date(secs * 1000).getHours();
const isNight = (secs) => hourOf(secs) >= NIGHT_FROM || hourOf(secs) < NIGHT_UNTIL;

/** `hour` o'clock on the day of `secs`, or on the one before. */
function clockOf(secs, hour, daysBefore = 0) {
  const day = new Date(secs * 1000);
  day.setDate(day.getDate() - daysBefore);
  day.setHours(hour, 0, 0, 0);
  return Math.floor(day.getTime() / 1000);
}

/** When to write about something at `at`: five hours ahead, and never for the first time in the night. */
export function writeAt(at) {
  if (!isNight(at)) return Math.max(at - LEAD_SECS, clockOf(at, NIGHT_UNTIL));
  return Math.min(at - LEAD_SECS, clockOf(at, EVENING, hourOf(at) < NIGHT_UNTIL ? 1 : 0));
}

/**
 * The resets to write about now, each `{ account, stage, used, at, until, night, moves }`:
 *
 * - `soon`: the account is expected to be full at `at`, some hours from now.
 * - `now`: it is full. In the night only when nothing was written before, since nobody is waiting then.
 * - `last`: the reset itself ends at `at`, used up or not.
 *
 * `accounts` are the fuel report's, `outlook` what src/outlook.js published or null, `sent` the stages
 * already written about, `{ [stage]: seconds }` by `keyOf`. `moves` is whether another account can take the work.
 */
export function dueAdvice({ accounts, outlook, sent, now }) {
  const fullAt = outlook?.forecast?.fullAt ?? {};
  return accounts.flatMap(({ name, week, weekFull: full, offers }) => {
    const offer = offers.find(({ kind }) => kind === WEEKLY_RESET);
    // A week not used yet, or about to start again by itself, gets nothing back.
    if (!offer || !week || week.used <= 0) return [];
    const { until } = offer;
    if (until <= now || (week.resets < until && week.resets - now <= DAY)) return [];

    const told = sent[keyOf(name, until)] ?? {};
    const expected = fullAt[name] ?? null;
    const advice = (stage, at) => {
      const moves = (outlook?.ranking ?? []).some((other) => other.eligible && other.name !== name && (fullAt[other.name] ?? Infinity) > at);
      return [{ account: name, stage, used: Math.floor(week.used), at, until, night: isNight(at), moves }];
    };
    if (full && !told.now && !(isNight(now) && told.soon)) return advice('now', now);
    if (now >= writeAt(until) && !told.last && !(now - told.now < LEAD_SECS)) return advice('last', until);
    if (!full && !told.soon && expected !== null && expected < until && now >= writeAt(expected)) return advice('soon', expected);
    return [];
  });
}

/** What a reset's mails are filed under: a second reset of the same account is another one. */
export const keyOf = (account, until) => `${account} ${until}`;

function headline({ account, stage, at, until }) {
  if (stage === 'now') return `${account} is full: press its free reset now`;
  if (stage === 'last') return `${account}: last hours to press the free reset, it ends ${when(until)}`;
  return `${account}: press the free reset about ${when(at)}`;
}

function paragraphs({ account, stage, used, at, until, night, moves }) {
  const elsewhere = moves
    ? 'At 99% cc-account moves the work to another account by itself, without waiting for you.'
    : 'No other account has room then, so work stops until you press it.';
  const text = {
    soon: [
      `'${account}' is at ${used}% of its week. At the present pace it is full about ${when(at)}.`,
      'Press its free weekly reset then, not sooner: it gives back only what was used.',
      ...(night
        ? [`This happens in the night. If you cannot press it then, ${moves ? 'you need do nothing' : 'press it before you go to sleep'}. ${elsewhere} Press it when you are back.`]
        : [elsewhere]),
    ],
    now: [
      `'${account}' is at ${used}% of its week. Press its free weekly reset now.`,
      moves ? 'Work goes on with another account meanwhile.' : 'No other account has room, so work waits for it.',
    ],
    last: [
      `The free weekly reset of '${account}' ends ${when(until)} and is not used yet. After that it is lost.`,
      `The account is at ${used}% of its week. Press it as late as you safely can: it gives back only what was used.`,
    ],
  }[stage];
  return [
    ...text,
    ...(stage === 'last' ? [] : [`Last moment: ${when(until)}. After that the reset is lost.`]),
    `Where: claude.ai, signed in as '${account}', Settings > Usage.`,
    `Once pressed, tell cc-account: /cc-account offer remove ${account} ${WEEKLY_RESET}`,
  ].join('\n');
}

/** One mail for all of `advice`: `{ subject, body }`. */
export function mailOf(advice) {
  return {
    subject: advice.length === 1 ? headline(advice[0]) : `${advice.length} free resets to press: ${advice.map(({ account }) => account).join(', ')}`,
    body: [
      ...advice.map(paragraphs),
      'If you forget to tell it, cc-account sees most resets by itself within minutes.',
    ].join('\n\n'),
  };
}
