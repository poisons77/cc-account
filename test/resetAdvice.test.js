import assert from 'node:assert/strict';
import { test } from 'node:test';

import { announceAt, dueAdvice, keyOf, mailOf } from '../src/resetAdvice.js';

const HOUR = 3600;
const DAY = 24 * HOUR;
/** Local time, as the person lives it: day of December 2026, hour, minute. */
const at = (day, hour, minute = 0) => Math.floor(new Date(2026, 11, day, hour, minute).getTime() / 1000);
const UNTIL = at(25, 15, 59);

const account = (name, used, extra = {}) => ({
  name,
  week: { used, resets: at(27, 23) },
  weekFull: used >= 99,
  offers: [{ kind: 'weekly-reset', until: UNTIL }],
  ...extra,
});
const ranking = [{ name: 'work', eligible: true }, { name: 'personal', eligible: true }];
const due = (accounts, now, fullAt = {}, told = {}) =>
  dueAdvice({ accounts, outlook: { ranking, forecast: { fullAt } }, sent: { [keyOf('work', UNTIL)]: told }, now });
const stages = (...args) => due(...args).map(({ stage }) => stage);

test('the first news comes five hours ahead, in the evening before for the night, and never before eight', () => {
  assert.equal(announceAt(at(23, 17)), at(23, 12));
  assert.equal(announceAt(at(23, 10)), at(23, 8));
  assert.equal(announceAt(at(23, 22)), at(23, 17));
  assert.equal(announceAt(at(24, 2)), at(23, 19));
  assert.equal(announceAt(at(24, 7, 30)), at(23, 19));
});

test('an account gets three mails, each once: hours before, half an hour before, and when it is full', () => {
  const fullAt = { work: at(23, 17) };
  assert.deepEqual(stages([account('work', 80)], at(23, 11, 59), fullAt), []);
  assert.deepEqual(stages([account('work', 80)], at(23, 12), fullAt), ['ahead']);
  const ahead = { ahead: at(23, 12) };
  assert.deepEqual(stages([account('work', 90)], at(23, 16), fullAt, ahead), []);
  assert.deepEqual(stages([account('work', 97)], at(23, 16, 30), fullAt, ahead), ['call']);
  const call = { ...ahead, call: at(23, 16, 30) };
  assert.deepEqual(stages([account('work', 98)], at(23, 16, 50), fullAt, call), []);
  assert.deepEqual(stages([account('work', 99)], at(23, 17), {}, call), ['full']);
  assert.deepEqual(stages([account('work', 99)], at(23, 18), {}, { ...call, full: at(23, 17) }), []);
});

test('only the account about to be full is written about', () => {
  const advice = due([account('work', 80), account('personal', 40)], at(23, 12), { work: at(23, 17), personal: at(24, 15) });
  assert.deepEqual(advice.map(({ account: name }) => name), ['work']);
});

test('the first mail only announces, and says how the night goes', () => {
  const night = mailOf(due([account('work', 88)], at(23, 19), { work: at(24, 0) })[0], at(23, 19));
  assert.equal(night.subject, 'cc-account: work needs its weekly reset in about 5 hours');
  assert.match(night.body, /happens in the night\. If you cannot press it then, leave it\. At 99% cc-account moves the work to another account by itself/);
  assert.doesNotMatch(night.body, /Where:/);

  const alone = mailOf(due([account('work', 88)], at(23, 19), { work: at(24, 2), personal: at(23, 23) })[0], at(23, 19));
  assert.match(alone.body, /press it before you go to sleep\. No other account has room then/);
  assert.doesNotMatch(mailOf(due([account('work', 80)], at(23, 12), { work: at(23, 17) })[0], at(23, 12)).body, /night/);
});

test('the mails that call say where to press, and ask for nothing else', () => {
  const call = mailOf(due([account('work', 97)], at(23, 16, 30), { work: at(23, 17) })[0], at(23, 16, 30));
  assert.equal(call.subject, 'cc-account: work is full in about 30 minutes, be ready to press its weekly reset');
  const full = mailOf(due([account('work', 99)], at(23, 17))[0], at(23, 17));
  assert.equal(full.subject, 'cc-account: work is at 99%, time to press its weekly reset');
  for (const { body } of [call, full]) {
    assert.match(body, /the Claude website, signed in as 'work'[^]*Nothing else to do: cc-account sees by itself/);
    assert.doesNotMatch(body, /offer remove/);
    assert.doesNotMatch(body, /\w\.\w/, 'no web address, which Gmail turns into a link');
  }
});

test('a reset that ends before its account is full, or is still not pressed, is written about too', () => {
  assert.deepEqual(stages([account('work', 60)], at(25, 10)), []);
  assert.deepEqual(stages([account('work', 60)], at(25, 11)), ['endAhead']);
  assert.deepEqual(stages([account('work', 60)], at(25, 15, 29), {}, { endAhead: at(25, 11) }), ['endCall']);
  assert.deepEqual(stages([account('work', 99)], at(25, 11), {}, { full: at(25, 9) }), [], 'asked for just now');
  assert.deepEqual(stages([account('work', 99)], at(25, 11), {}, { full: at(24, 9) }), ['endAhead']);
  assert.equal(mailOf(due([account('work', 60)], at(25, 15, 29))[0], at(25, 15, 29)).subject, 'cc-account: time to press the weekly reset of work, it ends in about 30 minutes');
});

test('nothing is written about a reset that would give little or nothing back', () => {
  assert.deepEqual(stages([account('work', 0)], at(25, 11)), []);
  assert.deepEqual(stages([account('work', 9)], at(25, 11)), []);
  assert.deepEqual(stages([account('work', 99, { offers: [] })], at(24, 10)), []);
  assert.deepEqual(stages([account('work', 99, { week: { used: 99, resets: UNTIL - 1 } })], UNTIL - DAY + 1), []);
  assert.deepEqual(stages([account('work', 50)], at(25, 16)), [], 'over already');
});
