import { WEEKLY_RESET } from './offers.js';
import { when } from './when.js';

/**
 * When to tell the person to press a free weekly reset, which only they can do on claude.ai, and in
 * which words. Pure: src/resetMail.js reads the files and sends.
 */
const HOUR = 3600;
const DAY = 24 * HOUR;
const LEAD_SECS = 5 * HOUR;
const CALL_SECS = HOUR / 2;
const NIGHT_FROM = 20;
const NIGHT_UNTIL = 8;
// The last hour of the evening before in which news about the night still finds people awake.
const EVENING = 19;
// A reset that ends is worth a mail from this much of the week on.
const WORTH_PERCENT = 10;

const hourOf = (secs) => new Date(secs * 1000).getHours();
/** Whether people sleep at this moment. */
export const isNight = (secs) => hourOf(secs) >= NIGHT_FROM || hourOf(secs) < NIGHT_UNTIL;

/** `hour` o'clock on the day of `secs`, or on the one before. */
function clockOf(secs, hour, daysBefore = 0) {
  const day = new Date(secs * 1000);
  day.setDate(day.getDate() - daysBefore);
  day.setHours(hour, 0, 0, 0);
  return Math.floor(day.getTime() / 1000);
}

/** When to announce something at `at`: five hours ahead, and never for the first time in the night. */
export function announceAt(at) {
  if (!isNight(at)) return Math.max(at - LEAD_SECS, clockOf(at, NIGHT_UNTIL));
  return Math.min(at - LEAD_SECS, clockOf(at, EVENING, hourOf(at) < NIGHT_UNTIL ? 1 : 0));
}

/**
 * The resets to write about now, each `{ account, stage, used, at, until, night, moves }`. An account
 * gets three mails on the way to its limit: `ahead`, some hours before it is full at `at`; `call`, half an
 * hour before; `full`, when it is. One whose reset ends at `at` first, or is still not pressed then, gets
 * `endAhead` and `endCall`.
 *
 * `accounts` are the fuel report's, `outlook` what src/outlook.js published or null, `sent` the stages
 * already written about, `{ [stage]: seconds }` by `keyOf`. `moves` is whether another account can take the work.
 */
export function dueAdvice({ accounts, outlook, sent, now }) {
  const fullAt = outlook?.forecast?.fullAt ?? {};
  return accounts.flatMap(({ name, week, weekFull, offers }) => {
    const offer = offers.find(({ kind }) => kind === WEEKLY_RESET);
    // A week not used yet, or about to start again by itself, gets nothing back.
    if (!offer || !week || week.used <= 0) return [];
    const { until } = offer;
    if (until <= now || (week.resets < until && week.resets - now <= DAY)) return [];

    const told = sent[keyOf(name, until)] ?? {};
    const advice = (stage, at) => {
      const moves = (outlook?.ranking ?? []).some((other) => other.eligible && other.name !== name && (fullAt[other.name] ?? Infinity) > at);
      return [{ account: name, stage, used: Math.floor(week.used), at, until, night: isNight(at), moves }];
    };
    if (weekFull && !told.full) return advice('full', now);
    const expected = weekFull ? null : (fullAt[name] ?? null);
    if (expected !== null && expected < until) {
      if (expected - now <= CALL_SECS && !told.call) return advice('call', expected);
      if (now >= announceAt(expected) && !told.ahead && !told.call) return advice('ahead', expected);
    }
    if (week.used < WORTH_PERCENT) return [];
    const lastTold = Math.max(0, ...Object.values(told));
    if (until - now <= CALL_SECS && !told.endCall && now - lastTold >= CALL_SECS / 2) return advice('endCall', until);
    if (now >= announceAt(until) && !told.endAhead && !told.endCall && now - lastTold >= LEAD_SECS) return advice('endAhead', until);
    return [];
  });
}

/** What a reset's mails are filed under: a second reset of the same account is another one. */
export const keyOf = (account, until) => `${account} ${until}`;

/** The time left as a person says it: `about 5 hours`, `about 30 minutes`. */
function timeLeft(secs) {
  const hours = Math.round(secs / HOUR);
  if (secs >= 1.5 * HOUR) return `about ${hours} hours`;
  if (secs >= 50 * 60) return 'about 1 hour';
  return `about ${Math.max(5, Math.round(secs / 300) * 5)} minutes`;
}

/**
 * The mail for one reset: `{ subject, body }`. No web address in it: Gmail turns one into a link through a
 * redirect of its own, and with words such as "free" and "now" in the subject the mail reads as a trick
 * and lands in spam.
 */
export function mailOf({ account, stage, used, at, until, night, moves }, now) {
  const left = timeLeft(at - now);
  const how = [
    `Where: the Claude website, signed in as '${account}', Settings > Usage.`,
    'Nothing else to do: cc-account sees by itself, within some minutes, that you pressed it.',
  ];
  const elsewhere = moves
    ? 'At 99% cc-account moves the work to another account by itself, without waiting for you.'
    : 'No other account has room then, so work stops until you press it.';
  const mails = {
    ahead: {
      subject: `cc-account: ${account} needs its weekly reset in ${left}`,
      lines: [
        `Nothing to do now. '${account}' is at ${used}% of its week and will be full about ${when(at)}.`,
        'You get a mail 30 minutes before, and one when it is time to press its weekly reset.',
        ...(night ? [`This happens in the night. If you cannot press it then, ${moves ? 'leave it' : 'press it before you go to sleep'}. ${elsewhere}`] : []),
        ...(night && moves ? ['Press it when you are back.'] : []),
      ],
    },
    call: {
      subject: `cc-account: ${account} is full in ${left}, be ready to press its weekly reset`,
      lines: [`'${account}' is at ${used}% of its week. Be ready: one more mail comes at 99%, and then you press.`, ...how],
    },
    full: {
      subject: `cc-account: ${account} is at ${used}%, time to press its weekly reset`,
      lines: [moves ? 'Work goes on with another account until you press it.' : 'No other account has room, so work waits for it.', ...how, `The reset ends ${when(until)}.`],
    },
    endAhead: {
      subject: `cc-account: the weekly reset of ${account} ends in ${left}`,
      lines: [`It is not used yet, and '${account}' is at ${used}% of its week. You get one more mail 30 minutes before it ends, ${when(until)}.`],
    },
    endCall: {
      subject: `cc-account: time to press the weekly reset of ${account}, it ends in ${left}`,
      lines: [`After ${when(until)} it is lost. '${account}' is at ${used}% of its week, which you get back.`, ...how],
    },
  };
  const { subject, lines } = mails[stage];
  return { subject, body: lines.join('\n') };
}
