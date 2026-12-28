import assert from 'node:assert/strict';
import { test } from 'node:test';

import { dueLoginMails } from '../src/loginAdvice.js';

const HOUR = 3600;
const DAY = 24 * HOUR;
const at = (day, hour) => Math.floor(new Date(2026, 11, day, hour).getTime() / 1000);
const END = at(24, 15);
const login = { name: 'work', expiresAt: END * 1000 };
const stages = (now, sent = {}, one = login) => dueLoginMails({ logins: [one], sent, now }).map(({ stage }) => stage);

test('a login that ends is written about three days before and on its last day, once each', () => {
  assert.deepEqual(stages(END - 3 * DAY - 60), []);
  const [first] = dueLoginMails({ logins: [login], sent: {}, now: at(22, 12) });
  assert.equal(first.stage, 'ahead');
  assert.match(first.subject, /^cc-account: the login of work ends .+, sign in again$/);
  assert.match(first.body, /cc-account renew work/);
  const told = { [first.key]: { ahead: at(22, 12) } };
  assert.deepEqual(stages(at(22, 13), told), []);
  assert.deepEqual(stages(at(23, 16), told), ['last']);
  assert.deepEqual(stages(at(23, 17), { [first.key]: { ahead: 1, last: 2 } }), []);
  assert.deepEqual(stages(at(23, 16)), ['last'], 'the first one missed: only the last');
});

test('in the night it waits for the morning, unless the login may be gone by then', () => {
  assert.deepEqual(stages(at(22, 23)), []);
  assert.deepEqual(stages(at(23, 8)), ['ahead']);
  assert.deepEqual(stages(at(23, 20), {}, { name: 'work', expiresAt: at(24, 6) * 1000 }), ['last']);
});

test('one that has ended says so, and one left to end long ago is not written about', () => {
  assert.match(dueLoginMails({ logins: [login], sent: {}, now: at(25, 12) })[0].subject, /the login of work has ended/);
  assert.deepEqual(stages(at(28, 12)), []);
});

test('a lane and an account that end together are two mails, each with its own command', () => {
  const mails = dueLoginMails({ logins: [login, { ...login, lane: true }], sent: {}, now: at(23, 16) });
  assert.equal(new Set(mails.map(({ key }) => key)).size, 2);
  assert.match(mails[1].body, /cc-account lane work/);
  assert.match(dueLoginMails({ logins: [login], canRenew: false, sent: {}, now: at(23, 16) })[0].body, /cc-account save work/);
});
