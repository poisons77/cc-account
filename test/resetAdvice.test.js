import assert from 'node:assert/strict';
import { test } from 'node:test';

import { dueAdvice, keyOf, mailOf, writeAt } from '../src/resetAdvice.js';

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
const due = (accounts, now, fullAt = {}, sent = {}) => dueAdvice({ accounts, outlook: { ranking, forecast: { fullAt } }, sent, now });
const stages = (...args) => due(...args).map(({ stage }) => stage);

test('the news comes five hours ahead, in the evening before for the night, and never before eight', () => {
  assert.equal(writeAt(at(23, 17)), at(23, 12));
  assert.equal(writeAt(at(23, 10)), at(23, 8));
  assert.equal(writeAt(at(23, 22)), at(23, 17));
  assert.equal(writeAt(at(24, 2)), at(23, 19));
  assert.equal(writeAt(at(24, 7, 30)), at(23, 19));
});

test('an account about to be full is written about once', () => {
  const fullAt = { work: at(23, 17) };
  assert.deepEqual(stages([account('work', 80)], at(23, 11, 59), fullAt), []);
  assert.deepEqual(stages([account('work', 80)], at(23, 12), fullAt), ['soon']);
  assert.deepEqual(stages([account('work', 85)], at(23, 14), fullAt, { [keyOf('work', UNTIL)]: { soon: at(23, 12) } }), []);
});

test('in the night the mail says so, and that the work moves on without the person', () => {
  const [advice] = due([account('work', 88)], at(23, 19), { work: at(24, 2) });
  assert.equal(advice.night, true);
  const { subject, body } = mailOf([advice]);
  assert.equal(subject, 'work: press the free reset about Thu 24 Dec 02:00');
  assert.match(body, /happens in the night\. If you cannot press it then, you need do nothing\. At 99% cc-account moves the work to another account by itself/);
  assert.match(body, /offer remove work weekly-reset/);

  const [alone] = due([account('work', 88)], at(23, 19), { work: at(24, 2), personal: at(23, 23) });
  assert.match(mailOf([alone]).body, /press it before you go to sleep\. No other account has room then/);
  assert.doesNotMatch(mailOf(due([account('work', 80)], at(23, 12), { work: at(23, 17) })).body, /night/);
});

test('a full account is written about, in the night only when nothing was said before', () => {
  const told = { [keyOf('work', UNTIL)]: { soon: at(23, 19) } };
  assert.deepEqual(stages([account('work', 99)], at(24, 2), {}, told), []);
  assert.deepEqual(stages([account('work', 99)], at(24, 8), {}, told), ['now']);
  assert.deepEqual(stages([account('work', 99)], at(24, 2)), ['now']);
});

test('a reset about to end is written about too, unless it was just asked for', () => {
  assert.deepEqual(stages([account('work', 5)], at(25, 10)), []);
  assert.deepEqual(stages([account('work', 5), account('personal', 30)], at(25, 11)), ['last', 'last']);
  assert.deepEqual(stages([account('work', 99)], at(25, 11), {}, { [keyOf('work', UNTIL)]: { now: at(25, 9) } }), []);
  assert.deepEqual(stages([account('work', 99)], at(25, 11), {}, { [keyOf('work', UNTIL)]: { now: at(24, 9) } }), ['last']);
});

test('nothing is written about a reset that would give nothing back', () => {
  assert.deepEqual(stages([account('work', 0)], at(25, 11)), []);
  assert.deepEqual(stages([account('work', 99, { offers: [] })], at(24, 10)), []);
  assert.deepEqual(stages([account('work', 99, { week: { used: 99, resets: UNTIL - 1 } })], UNTIL - DAY + 1), []);
  assert.deepEqual(stages([account('work', 50)], at(25, 16)), [], 'over already');
});

test('several resets share one mail', () => {
  const { subject, body } = mailOf(due([account('work', 5), account('personal', 30)], at(25, 11)));
  assert.equal(subject, '2 free resets to press: work, personal');
  assert.match(body, /'work'[^]*'personal'/);
});
