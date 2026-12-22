import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fuelPlan, pace } from '../src/fuel.js';

const HOUR = 3600;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000;
const near = (actual, expected, within) => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not within ${within} of ${expected}`);
const account = (name, used, resetsIn, extra = {}) => ({ name, used, resets: NOW + resetsIn, bar: () => 100, resetBy: null, blockedUntil: null, model: null, ...extra });
const uses = (plan) => plan.stages.filter((stage) => stage.kind === 'use').map((stage) => stage.account);

test('one account is spread over the hours left in its week', () => {
  const plan = fuelPlan([account('work', 50, 50 * HOUR)], NOW);
  near(plan.rate, 1, 0.05);
  near(plan.most, 1, 0.05);
  assert.deepEqual(uses(plan), ['work']);
  assert.equal(plan.freeAt, null);
});

test('the account whose week ends first goes first', () => {
  const plan = fuelPlan([account('late', 0, 5 * DAY), account('soon', 40, 2 * DAY)], NOW);
  assert.equal(uses(plan)[0], 'soon');
  assert.equal(plan.stages[0].reason, 'week-ends-first');
});

test('a free reset sends work first where it gains most, and is taken before its deadline', () => {
  const resetBy = NOW + 2 * DAY;
  const plan = fuelPlan([account('full', 86, 5 * DAY, { resetBy, bar: () => 85 }), account('empty', 6, 4 * DAY, { resetBy }), account('none', 6, 3 * DAY)], NOW);
  assert.equal(uses(plan)[0], 'empty');
  assert.equal(plan.stages[0].reason, 'free-reset');
  const resets = plan.stages.filter((stage) => stage.kind === 'reset');
  assert.deepEqual(resets.map((stage) => stage.account).sort(), ['empty', 'full']);
  for (const stage of resets) assert.ok(stage.from < resetBy);
});

test('an account with a free reset is used past its bar, and only up to it once the reset is taken', () => {
  const resetBy = NOW + 2 * DAY;
  const withReset = fuelPlan([account('work', 90, 4 * DAY, { resetBy, bar: () => 90 })], NOW);
  assert.equal(withReset.stages[0].kind, 'use');
  // 9 up to the last percent, then a new week up to 90.
  near(withReset.most, (9 + 90) / 96, 0.03);
  assert.equal(fuelPlan([account('work', 90, 4 * DAY, { bar: () => 90 })], NOW).most, 0);
});

test('a free reset with a far deadline does not jump ahead of a week about to end', () => {
  const plan = fuelPlan([account('far', 20, 6 * DAY, { resetBy: NOW + 60 * DAY }), account('soon', 20, DAY)], NOW);
  assert.equal(uses(plan)[0], 'soon');
});

test('the account is used only up to its bar, which can rise near the end of its week', () => {
  const steady = fuelPlan([account('work', 50, 40 * HOUR, { bar: () => 90 })], NOW);
  near(steady.rate, 1, 0.05);
  const rising = fuelPlan([account('work', 90, 40 * HOUR, { bar: (left) => (left <= 20 * HOUR ? 95 : 90) })], NOW);
  assert.equal(rising.rate, 0, 'at its bar now, so there is nothing to use now');
});

test('with every account full, the plan says when one is free again', () => {
  const plan = fuelPlan([account('work', 100, 3 * DAY), account('home', 100, DAY)], NOW);
  assert.equal(plan.rate, 0);
  assert.deepEqual(plan.stages, []);
  assert.equal(plan.freeAt, NOW + DAY);
});

test('a spent 5-hour window blocks the account until it resets', () => {
  const blockedUntil = NOW + 2 * HOUR;
  assert.equal(fuelPlan([account('work', 10, DAY, { blockedUntil })], NOW).freeAt, blockedUntil);
  assert.equal(uses(fuelPlan([account('work', 10, DAY, { blockedUntil }), account('home', 10, 2 * DAY)], NOW))[0], 'home');
});

test('a full account with a free reset has something to use now', () => {
  const plan = fuelPlan([account('work', 100, 4 * DAY, { resetBy: NOW + 10 * DAY })], NOW);
  assert.equal(plan.stages[0].kind, 'reset');
  near(plan.rate, 100 / 96, 0.05);
});

test('a model with a limit of its own is planned within that limit', () => {
  const plan = fuelPlan([account('work', 0, 100 * HOUR, { model: { left: 25, share: 50 } })], NOW);
  near(plan.rate, 0.25, 0.02);
});

test('no account gives no plan', () => {
  assert.deepEqual(fuelPlan([], NOW), { rate: 0, most: 0, stages: [], until: null, freeAt: null });
});

test('the pace adds up what every account used in the last hour, across a reset too', () => {
  const at = (minutes, used) => [NOW - minutes * 60, used];
  assert.equal(pace([], NOW), null);
  assert.equal(pace([[at(10, 5), at(0, 6)]], NOW), null, 'an hour is not covered yet');
  near(pace([[at(60, 5), at(30, 6), at(0, 7)]], NOW), 2, 0.01);
  near(pace([[at(60, 5), at(0, 7)], [at(60, 90), at(30, 0), at(0, 1)]], NOW), 3, 0.01);
});
