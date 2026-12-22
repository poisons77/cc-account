import assert from 'node:assert/strict';
import { test } from 'node:test';

import { barOf, inRotation, windowRooms, windowsOf, windowsOver } from '../src/bars.js';

const NOW = 1_000_000;
const DAY = 86400;
const week = (used, left = 4 * DAY) => ({ seven_day: { used, resets: NOW + left } });
const over = (rotation, name, windows, extra) => windowsOver(rotation, name, windows, { now: NOW, ...extra }).map(({ key }) => key);

test('watched windows accept every config shape', () => {
  assert.deepEqual(windowsOf({ buckets: { five_hour: 95, seven_day: 99 } }), { five_hour: { at: 95 }, seven_day: { at: 99 } });
  assert.deepEqual(windowsOf({ buckets: ['five_hour'], at: 90 }), { five_hour: { at: 90 } });
  assert.deepEqual(windowsOf({ bucket: 'seven_day', at: 80 }), { seven_day: { at: 80 } });
  assert.deepEqual(windowsOf({}), { five_hour: { at: 95 } });
});

test("an account's own bar wins, and a shared late bar still applies near the reset", () => {
  const rotation = { accounts: ['a', 'b'], buckets: { seven_day: { at: 90, lateAt: 95, lateWithinSecs: 100 } }, perAccount: { a: { seven_day: 85 } } };
  assert.equal(barOf(rotation, 'a', 'seven_day')(1000), 85);
  assert.equal(barOf(rotation, 'a', 'seven_day')(50), 95);
  assert.equal(barOf(rotation, 'b', 'seven_day')(1000), 90);
  assert.equal(barOf(rotation, 'b', 'five_hour')(50), 100);
  assert.equal(barOf(undefined, 'b', 'seven_day')(50), 100);
  assert.equal(inRotation(rotation, 'c'), false);
  assert.equal(inRotation({ ...rotation, enabled: false }, 'c'), true);
});

test('an account can have no late bar of its own', () => {
  const rotation = { accounts: ['a', 'b'], buckets: { seven_day: { at: 90, lateAt: 95, lateWithinSecs: 100 } }, perAccount: { a: { seven_day: { lateAt: false } } } };
  assert.equal(barOf(rotation, 'a', 'seven_day')(50), 90);
});

test('each window is judged by its own bar, and one already reset by none', () => {
  const rotation = { accounts: ['a', 'b'], buckets: { five_hour: 95, seven_day: 99 } };
  const windows = (fiveHour, seven) => ({ five_hour: { used: fiveHour, resets: NOW + 3600 }, ...week(seven) });
  assert.deepEqual(over(rotation, 'a', windows(20, 98)), []);
  assert.deepEqual(over(rotation, 'a', windows(20, 99)), ['seven_day']);
  assert.deepEqual(over(rotation, 'a', windows(95, 50)), ['five_hour']);
  assert.deepEqual(over(rotation, 'a', week(99, -10)), []);
});

test('a free weekly reset lifts the weekly bar alone, until it ends', () => {
  const rotation = { accounts: ['a', 'b'], buckets: { five_hour: 90, seven_day: 80 } };
  assert.equal(windowRooms(rotation, 'a', week(90), NOW, NOW + DAY)[0].room, 9);
  assert.deepEqual(over(rotation, 'a', week(99), { resetUntil: NOW + DAY }), ['seven_day'], 'the last percent stays');
  assert.deepEqual(over(rotation, 'a', week(90), { resetUntil: NOW - 1 }), ['seven_day'], 'it has ended');
  assert.deepEqual(over(rotation, 'a', { ...week(90), five_hour: { used: 91, resets: NOW + 60 } }, { resetUntil: NOW + DAY }), ['five_hour']);
});

test('a burn that reaches 100% within the time set counts as over, only when that is set', () => {
  const rotation = { accounts: ['a', 'b'], buckets: { seven_day: 98 }, switchAheadSecs: 900 };
  // Ten percent in ten minutes, five left.
  const series = [0, 300, 600].map((t) => ({ t: NOW - 600 + t, u: 85 + t / 60, r: NOW + 4 * DAY }));
  const history = { seven_day: series };
  assert.deepEqual(over(rotation, 'a', week(95), { history }), ['seven_day']);
  assert.deepEqual(over({ ...rotation, switchAheadSecs: undefined }, 'a', week(95), { history }), []);
  assert.deepEqual(over({ ...rotation, switchAheadSecs: 60 }, 'a', week(95), { history }), []);
  const other = { seven_day: series.map((sample) => ({ ...sample, r: NOW + 5 * DAY })) };
  assert.deepEqual(over(rotation, 'a', week(95), { history: other }), [], 'the burn of the account before a switch');
});
