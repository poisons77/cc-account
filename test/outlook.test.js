import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { alerts } from '../src/alerts.js';
import { fuelReport } from '../src/fuelReport.js';
import { publishOutlook } from '../src/outlook.js';
import { rotationOutlook } from '../src/rotationConfig.js';
import { updateRotationState } from '../src/rotationState.js';
import { forecastLine } from '../src/texts.js';
import { sandbox } from './helpers.js';

const DAY = 86400;

let box;
let paths;
let now;

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

/** Accounts as `{ name: [weekly percent, seconds to its reset, seconds since it was read] }`. */
function accounts(byName, trails = {}) {
  const usage = {};
  for (const [name, [used, left, ago = 0]] of Object.entries(byName)) {
    write(path.join(paths.store, name, 'meta.json'), { email: `${name}@example.com` });
    write(path.join(paths.store, name, '.credentials.json'), {});
    if (used !== null) usage[name] = { windows: { seven_day: { used, resets: now + left } }, models: [], readAt: now - ago, trail: trails[name] ?? [] };
  }
  write(paths.usage, { accounts: usage });
}

const ranked = () => rotationOutlook(paths, now).accounts;

beforeEach(() => {
  box = sandbox();
  paths = box.paths;
  now = Math.floor(Date.now() / 1000);
  write(paths.lineConfig, { rotation: { accounts: ['work', 'home', 'spare'], buckets: { seven_day: 90 } } });
  updateRotationState(paths, { active: 'work', email: 'work@example.com' });
});

afterEach(() => box.restore());

test('the usable accounts come first, in the order that wastes nothing, and a spent one says when it frees', () => {
  accounts({ work: [95, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] });
  publishOutlook(paths, now);
  assert.deepEqual(
    ranked().map(({ name, eligible, reason, freeAt }) => ({ name, eligible, reason, freeAt })),
    [
      { name: 'spare', eligible: true, reason: null, freeAt: null },
      { name: 'home', eligible: true, reason: null, freeAt: null },
      { name: 'work', eligible: false, reason: 'spent', freeAt: now + 3 * DAY },
    ],
  );
});

test('an account read lately comes before one read long ago, and one never read is still usable', () => {
  accounts({ work: [95, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY, 2 * DAY + 60] });
  publishOutlook(paths, now);
  assert.deepEqual(ranked().map(({ name }) => name), ['home', 'spare', 'work']);

  accounts({ work: [95, 3 * DAY], home: [null], spare: [95, 2 * DAY] });
  publishOutlook(paths, now);
  assert.deepEqual([ranked()[0].name, ranked()[0].eligible], ['home', true]);
});

test('with every account spent, all sessions are told which one frees first', () => {
  accounts({ work: [95, 3 * DAY], home: [92, 5 * DAY], spare: [91, 2 * DAY] });
  publishOutlook(paths, now);
  assert.deepEqual(alerts(paths, now * 1000).hold, { next: { name: 'spare', at: now + 2 * DAY }, renew: [] });
});

test('the forecast counts what every account spent, and leaves out a login about to end', () => {
  // Two accounts used at once for four hours, one percent an hour each, as headless runs do.
  const hours = [4, 3, 2, 1, 0].map((ago) => now - ago * 3600);
  const climb = (from) => hours.map((at, index) => [at, from + index]);
  accounts({ work: [50, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] }, { work: climb(46), home: climb(16) });
  write(path.join(paths.store, 'spare', '.credentials.json'), { claudeAiOauth: { refreshTokenExpiresAt: (now + 1800) * 1000 } });
  publishOutlook(paths, now);

  const { forecast } = rotationOutlook(paths, now);
  assert.equal(forecast.sustainable, 2);
  assert.ok(Math.abs(forecast.rate - 2) < 0.3, `${forecast.rate}% an hour together`);
  assert.deepEqual(forecast.accounts.map(({ name }) => name).sort(), ['home', 'work']);
});

test('the forecast goes by the last hour, as fuel does, and by the usual pace after an idle one', () => {
  const forecastOf = (readings) => {
    accounts({ work: [50, 3 * DAY], home: [20, 5 * DAY] }, { work: readings.map(([ago, used]) => [now - ago * 3600, used]) });
    publishOutlook(paths, now);
    return rotationOutlook(paths, now).forecast;
  };
  const slowed = forecastOf([[4, 24], [3, 33], [2, 42], [1, 49], [0, 50]]);
  assert.equal(slowed.rate, fuelReport(paths, { now }).using);
  assert.equal(slowed.rate, 1);
  assert.equal(slowed.runsOutAt, null, 'the busy hours before it do not call a stop');
  assert.ok(slowed.fullAt.work < now + 3 * DAY, 'the mails follow the usual pace');

  const idle = forecastOf([[4, 23], [3, 32], [2, 41], [1, 50], [0, 50]]);
  assert.ok(idle.rate > 3, `${idle.rate}% an hour`);
});

test('in the last hours of the live week the forecast says what is left to use, up to 99%', () => {
  const endingOf = (work, home = [20, 5 * DAY]) => {
    const [used] = work;
    accounts({ work, home }, { work: [[now - 3600, used - 4], [now, used]] });
    publishOutlook(paths, now);
    return rotationOutlook(paths, now).forecast.ending;
  };
  assert.deepEqual(endingOf([93, 7200]), { name: 'work', left: 6, resets: now + 7200 });
  assert.match(forecastLine(rotationOutlook(paths, now).forecast), /'work' has 6% left to use by .+: slowing down before then saves nothing\.$/);
  assert.equal(endingOf([80, 6 * 3600]), null, 'more than five hours away');
  assert.equal(endingOf([99, 7200]), null, 'nothing left to use');
  assert.equal(endingOf([97, 4 * 3600], [95, 5 * DAY]), null, 'everything runs out before the reset');
});

test('a free weekly reset not used yet raises what the forecast allows', () => {
  const hours = [4, 3, 2, 1, 0].map((ago) => now - ago * 3600);
  accounts({ work: [80, 5 * DAY], home: [80, 6 * DAY] }, { work: hours.map((at, index) => [at, 72 + 2 * index]) });
  const allowed = () => {
    publishOutlook(paths, now);
    return rotationOutlook(paths, now).forecast.allowed;
  };
  const without = allowed();
  write(paths.offers, [{ account: 'work', kind: 'weekly-reset', until: now + 2 * DAY }]);
  assert.ok(allowed() > without, `more than ${without}% an hour`);
});

test('the forecast counts each account up to its switching limit', () => {
  const hours = [4, 3, 2, 1, 0].map((ago) => now - ago * 3600);
  accounts({ work: [60, 5 * DAY], home: [60, 6 * DAY] }, { work: hours.map((at, index) => [at, 52 + 2 * index]) });
  const allowedAt = (seven_day) => {
    write(paths.lineConfig, { rotation: { accounts: ['work', 'home'], buckets: { seven_day } } });
    publishOutlook(paths, now);
    return rotationOutlook(paths, now).forecast.allowed;
  };
  assert.ok(allowedAt(70) < allowedAt(99));
});

test('hours worked are remembered from the line, the prompts and the readings', () => {
  const hour = Math.floor(now / 3600);
  accounts({ work: [50, 3 * DAY], home: [20, 5 * DAY] }, { work: [[now - 7200, 48], [now - 3600, 50]] });
  write(paths.lineState, { ledger: { hours: { [hour - 200]: 3, [hour - 14 * 24 - 1]: 3 } } });
  publishOutlook(paths, now);
  const kept = () => JSON.parse(fs.readFileSync(paths.outlook, 'utf8')).activity.hours;
  assert.ok(kept().includes(hour - 200) && kept().includes(hour - 2));
  assert.ok(!kept().includes(hour - 14 * 24 - 1), 'two weeks are enough');

  accounts({ work: [50, 3 * DAY], home: [20, 5 * DAY] });
  publishOutlook(paths, now);
  assert.ok(kept().includes(hour - 2), 'kept once the readings no longer reach back');
});

test('switched off, the rotation has no outlook', () => {
  accounts({ work: [95, 3 * DAY], home: [92, 5 * DAY] });
  publishOutlook(paths, now);
  write(paths.lineConfig, { rotation: { enabled: false, accounts: ['work', 'home'] } });
  publishOutlook(paths, now);
  assert.equal(rotationOutlook(paths, now), null);
});
