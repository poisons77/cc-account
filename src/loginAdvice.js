import { EXPIRY_WARNING_MS } from './accounts.js';
import { isNight } from './resetAdvice.js';
import { when } from './when.js';

/**
 * When to write to the person about a login that ends, which only they can sign in again, and in which
 * words. Pure: src/resetMail.js reads the files and sends.
 */
const HOUR = 3600;
const LAST_DAY_SECS = 24 * HOUR;
// In the night a mail waits for the morning, unless the login may not live to see it.
const NIGHT_MARGIN_SECS = 13 * HOUR;
const KNOWN_SECS = EXPIRY_WARNING_MS / 1000;

/** What a login's mails are filed under: signed in again, it ends at another moment and is another one. */
const keyOf = ({ name, lane }, until) => `login ${lane ? 'lane ' : ''}${name} ${until}`;

/**
 * The mails due now as `{ key, stage, subject, body }`, for `logins`, each `{ name, lane, expiresAt }` in
 * epoch milliseconds: one three days before the end, one on the last day. `sent` is `{ [key]: { [stage]:
 * seconds } }`. One that ended longer ago than that was left to end. Without `canRenew` (macOS), a login is
 * renewed inside Claude Code.
 */
export function dueLoginMails({ logins, canRenew = true, sent, now }) {
  return logins.flatMap((login) => {
    const until = Math.floor(login.expiresAt / 1000);
    const left = until - now;
    if (left > KNOWN_SECS || left < -KNOWN_SECS || (isNight(now) && left > NIGHT_MARGIN_SECS)) return [];
    const key = keyOf(login, until);
    const told = sent[key] ?? {};
    const stage = left <= LAST_DAY_SECS ? 'last' : 'ahead';
    return told.last || told[stage] ? [] : [{ key, stage, ...mailOf(login, canRenew, until, left) }];
  });
}

/** No web address, as in the mails about resets: see `mailOf` in src/resetAdvice.js. */
function mailOf({ name, lane }, canRenew, until, left) {
  const what = lane ? `the second login of ${name}` : `the login of ${name}`;
  const ends = left <= 0 ? 'has ended' : `ends ${when(until)}`;
  return {
    subject: `cc-account: ${what} ${ends}, sign in again`,
    body: [
      lane
        ? `Without it, the connectors of '${name}' and the work other programs run on it stop.`
        : `Without it, cc-account cannot use '${name}', and the work goes to the other accounts.`,
      ...(canRenew
        ? [`On the computer with cc-account, run this in a terminal: cc-account ${lane ? 'lane' : 'renew'} ${name}`, `A browser opens: sign in as '${name}'.`]
        : [`On the computer with cc-account, sign in as '${name}' with /login in Claude Code, then run: cc-account save ${name}`]),
      'It lasts about 30 days.',
    ].join('\n'),
  };
}
