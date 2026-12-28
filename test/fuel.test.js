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

test('the plan looks past today\'s weeks, and a week to come does not raise the pace before it', () => {
  const plan = fuelPlan([account('work', 50, 50 * HOUR)], NOW);
  assert.equal(plan.paces.length, 2);
  assert.deepEqual([plan.paces[0].from, plan.paces[0].until], [NOW, NOW + 50 * HOUR]);
  near(plan.paces[1].rate, 100 / 168, 0.01);
  assert.equal(plan.paces[1].until, NOW + 50 * HOUR + 7 * DAY);
});

test('a used-up account takes its free reset at once, not at the deadline', () => {
  const plan = fuelPlan([account('work', 89, 5 * DAY, { resetBy: NOW + 3 * DAY }), account('home', 0, 5 * DAY, { resetBy: NOW + 3 * DAY })], NOW);
  const reset = plan.stages.find((stage) => stage.kind === 'reset');
  assert.equal(reset.account, 'work');
  assert.ok(reset.from < NOW + DAY);
});

test('every percent of the coming weeks fits in the paces', () => {
  const resetBy = NOW + 3 * DAY;
  const plan = fuelPlan([account('a', 17, 5 * DAY, { resetBy }), account('b', 86, 4 * DAY, { resetBy }), account('c', 100, 2 * HOUR, { resetBy })], NOW);
  const total = plan.paces.reduce((sum, { from, until, rate }) => sum + (rate * (until - from)) / HOUR, 0);
  // Before the resets 83 + 14 + 100, after them 3 x 100, and the next whole weeks of a and b.
  near(total, 83 + 14 + 100 + 300 + 200, 1);
  assert.ok(plan.stages.some((stage) => stage.kind === 'week' && stage.account === 'c' && stage.from === NOW + 2 * HOUR));
});

test('a week a boost mostly covers is used up before the boost ends, one begun late is not rushed', () => {
  const boostUntil = NOW + 40 * HOUR;
  near(fuelPlan([account('work', 20, 60 * HOUR, { boostUntil })], NOW).rate, 80 / 60, 0.05);
  const covered = fuelPlan([account('work', 40, 60 * HOUR, { boostUntil }), account('home', 0, 6 * DAY)], NOW);
  near(covered.rate, 1.5, 0.05);
  assert.equal(covered.stages[0].reason, 'boost-ends-first');
  const late = fuelPlan([account('work', 0, 6 * DAY, { boostUntil })], NOW);
  near(late.rate, 100 / 144, 0.02);
});

test('quota a reset is about to take away is used in time, though that pace could not last the week', () => {
  const plan = fuelPlan([account('soon', 40, 20 * HOUR), account('late', 0, 6 * DAY)], NOW);
  near(plan.rate, 60 / 20, 0.05);
  near(plan.most, 60 / 20, 0.05);
  assert.ok(plan.paces[1].rate < 2, 'slower once it is used');
  assert.deepEqual([plan.stages[1].kind, plan.stages[1].account], ['week', 'soon']);
});

test('a boost that ends before the week takes nothing away, so it does not leave the account dry', () => {
  const boosted = fuelPlan([account('work', 20, 60 * HOUR, { boostUntil: NOW + 40 * HOUR }), account('home', 100, 59 * HOUR)], NOW);
  near(boosted.rate, 80 / 59, 0.05);
});

test('what is lost within the hour is asked for as if over a whole one', () => {
  const plan = fuelPlan([account('soon', 90, HOUR / 4), account('late', 0, 6 * DAY)], NOW);
  near(plan.rate, 10, 0.1);
});

test('a limit that rises only later is not run into before it does', () => {
  const plan = fuelPlan([account('work', 80, 60 * HOUR, { bar: (left) => (left <= 20 * HOUR ? 99 : 90) })], NOW);
  near(plan.rate, 10 / 40, 0.03);
});

test('no account gives no plan', () => {
  assert.deepEqual(fuelPlan([], NOW), { rate: 0, most: 0, paces: [], stages: [], until: null, freeAt: null });
});

test('the pace adds up what every account used in the last hour, across a reset too', () => {
  const at = (minutes, used) => [NOW - minutes * 60, used];
  assert.equal(pace([], NOW), null);
  assert.equal(pace([[at(10, 5), at(0, 6)]], NOW), null, 'an hour is not covered yet');
  near(pace([[at(60, 5), at(30, 6), at(0, 7)]], NOW), 2, 0.01);
  near(pace([[at(60, 5), at(0, 7)], [at(60, 90), at(30, 0), at(0, 1)]], NOW), 3, 0.01);
});
