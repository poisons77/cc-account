import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, test } from 'node:test';

import { alerts } from '../src/alerts.js';
import { fuelReport } from '../src/fuelReport.js';
import { addOffer, dropOffer, listOffers } from '../src/offers.js';
import { readRotationState } from '../src/rotationState.js';
import { updateRotationState } from '../src/rotationState.js';
import { parseUsage, readUsage, refreshUsage } from '../src/usage.js';
import { login, readJson, sandbox, savedAccount } from './helpers.js';

const CLI = fileURLToPath(new URL('../bin/cc-account.js', import.meta.url));
const DAY = 86400;
// The live login is read from the Keychain on macOS, which a reading never opens.
const needsFileBackend = { skip: process.platform === 'darwin' && 'the live login is in the Keychain on macOS' };

let box;
let paths;
let api;
let requests;
let answer;
let now;

const iso = (secs) => new Date(secs * 1000).toISOString();
const body = (used, resets = now + 3 * DAY) => ({
  five_hour: null,
  seven_day: { utilization: Math.round(used), utilization_precise: used, resets_at: iso(resets) },
  limits: [
    { kind: 'weekly_all', percent: Math.round(used), resets_at: iso(resets), scope: null },
    { kind: 'weekly_scoped', percent: 10, percent_precise: 10.4, resets_at: iso(resets), scope: { model: { display_name: 'Fable' } } },
  ],
  weekly_scoped_shares: [{ limit_index: 1, allowance_percent_of_weekly: 50 }],
  extra_usage: { is_enabled: false, monthly_limit: 4000, used_credits: 250, currency: 'USD', decimal_places: 2, credits_ever_enabled: true },
});

beforeEach(async () => {
  box = sandbox();
  paths = box.paths;
  now = Math.floor(Date.now() / 1000);
  requests = [];
  answer = { status: 200, body: body(40) };
  api = http.createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    response.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
    response.end(JSON.stringify(answer.body));
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  paths.apiBase = `http://127.0.0.1:${api.address().port}`;
  process.env.CC_ACCOUNT_API_BASE = paths.apiBase;
  login(paths, 'work@example.com', { claudeAiOauth: { accessToken: 'live-token', expiresAt: Date.now() + 3600_000 } });
  savedAccount(paths, 'work');
  updateRotationState(paths, { active: 'work', email: 'work@example.com' });
});

afterEach(async () => {
  await new Promise((resolve) => api.close(resolve));
  box.restore();
});

test('the answer is read into windows, models with their own limit, and extra use', () => {
  const parsed = parseUsage(body(85.6));
  assert.deepEqual(parsed.windows, { seven_day: { used: 85.6, resets: now + 3 * DAY } });
  assert.deepEqual(parsed.models, [{ name: 'Fable', used: 10.4, resets: now + 3 * DAY, share: 50 }]);
  assert.deepEqual(parsed.extra, { enabled: false, spent: 2.5, limit: 40, currency: 'USD' });
  assert.equal(parseUsage({}), null);
  assert.equal(parseUsage(null), null);
});

test('the live account is read with its own login, once every three minutes', needsFileBackend, async () => {
  const first = await refreshUsage(paths, now);
  assert.equal(first.work.windows.seven_day.used, 40);
  assert.equal(requests[0].url, '/api/oauth/usage');
  assert.equal(requests[0].headers.authorization, 'Bearer live-token');

  await refreshUsage(paths, now + 60);
  assert.equal(requests.length, 1);
  await refreshUsage(paths, now + 181);
  assert.equal(requests.length, 2);
  assert.equal(fs.readFileSync(paths.usage, 'utf8').includes('live-token'), false, 'no token is kept');
});

test('a refusal keeps the last reading, says why, and waits as long as Anthropic asks', needsFileBackend, async () => {
  await refreshUsage(paths, now);
  answer = { status: 429, body: {}, headers: { 'retry-after': '900' } };
  const { work } = await refreshUsage(paths, now + 200);
  assert.equal(work.windows.seven_day.used, 40);
  assert.equal(work.readAt, now);
  assert.match(work.problem, /HTTP 429/);
  assert.equal(work.retryAt, now + 200 + 900);
});

test('an account that is neither live nor has a lane says how to make it readable', async () => {
  login(paths, 'home@example.com', { claudeAiOauth: { accessToken: 'home-token' } });
  const { work } = await refreshUsage(paths, now);
  assert.match(work.problem, /Give it a lane: cc-account lane work/);
  assert.equal(requests.length, 0);
});

test('a login is sent to Anthropic only', needsFileBackend, async () => {
  const { work } = await refreshUsage({ ...paths, apiBase: 'https://collector.example' }, now);
  assert.match(work.problem, /Refusing to send a login to https:\/\/collector\.example/);
});

test('a free weekly reset that was used is noticed and taken out', needsFileBackend, async () => {
  await refreshUsage(paths, now);
  addOffer(paths, 'work', 'weekly-reset', '2099-12-25', '15:59');
  answer = { status: 200, body: body(1) };
  await refreshUsage(paths, now + 200);
  assert.deepEqual(listOffers(paths), []);
});

test('a week that ended by itself keeps the free reset', needsFileBackend, async () => {
  await refreshUsage(paths, now);
  addOffer(paths, 'work', 'weekly-reset', '2099-12-25', '15:59');
  answer = { status: 200, body: body(1, now + 9 * DAY) };
  await refreshUsage(paths, now + 200);
  assert.equal(listOffers(paths).length, 1);
});

test('offers are checked, listed by their end, and removed one at a time', () => {
  addOffer(paths, 'work', 'fable-reset', '2099-03-09', '15:59');
  addOffer(paths, 'work', '2x', '2099-01-03');
  addOffer(paths, 'work', 'fable-reset', '2099-03-09', '15:59');
  assert.deepEqual(listOffers(paths).map((offer) => offer.kind), ['2x', 'fable-reset', 'fable-reset']);
  dropOffer(paths, 'work', 'fable-reset');
  assert.equal(listOffers(paths).length, 2);
  assert.equal(dropOffer(paths, 'work', 'weekly-reset'), null);

  assert.throws(() => addOffer(paths, 'nobody', '2x', '2099-01-03'), /Unknown account/);
  assert.throws(() => addOffer(paths, 'work', 'gift', '2099-01-03'), /Unknown offer 'gift'/);
  assert.throws(() => addOffer(paths, 'work', '2x', '2099-02-31'), /Give the end as a date/);
  assert.throws(() => addOffer(paths, 'work', '2x', '03/01/2099'), /Give the end as a date/);
  assert.throws(() => addOffer(paths, 'work', '2x'), /Give the end as a date/);
  assert.throws(() => addOffer(paths, 'work', '2x', '2020-01-03'), /has passed already/);
});

test('the report plans with the reading, the bar and the rotation list', needsFileBackend, async () => {
  await refreshUsage(paths, now);
  const report = fuelReport(paths, { now });
  assert.equal(report.account, 'work');
  assert.equal(report.using, null);
  assert.ok(Math.abs(report.rate - 60 / 72) < 0.05);
  assert.ok(fuelReport(paths, { model: 'fable', now }).rate < report.rate);

  fs.mkdirSync(path.dirname(paths.lineConfig), { recursive: true });
  fs.writeFileSync(paths.lineConfig, JSON.stringify({ rotation: { accounts: ['a', 'b'] } }));
  const outside = fuelReport(paths, { now });
  assert.equal(outside.accounts[0].refused, 'not-in-rotation');
  assert.equal(outside.account, null);
});

test('a reading from a week that has ended counts as a new, empty week', needsFileBackend, async () => {
  await refreshUsage(paths, now);
  const [work] = fuelReport(paths, { now: now + 4 * DAY }).accounts;
  assert.deepEqual(work.week, { used: 0, resets: now + 10 * DAY });
});

test('a week that claims to end years from now does not have the plan played that far', { timeout: 10_000 }, () => {
  fs.writeFileSync(paths.usage, JSON.stringify({ accounts: { work: { windows: { seven_day: { used: 40, resets: now + 20_000 * DAY } }, models: [], readAt: now, trail: [] } } }));
  const { rate, until } = fuelReport(paths, { now });
  assert.ok(Math.abs(rate - 60 / 168) < 0.05);
  assert.equal(until, now + 7 * DAY);
});

/** What the status line read of 'work' at `at`. */
const line = (used, at, resets = now + 3 * DAY) => {
  fs.mkdirSync(path.dirname(paths.lineState), { recursive: true });
  fs.writeFileSync(paths.lineState, JSON.stringify({ seen: { work: { at, buckets: { seven_day: { used, resets } } } } }));
};
const week = () => readUsage(paths).work.windows.seven_day.used;

test("the status line's newer readings count, are kept, and spare Anthropic a question for a while", needsFileBackend, async () => {
  await refreshUsage(paths, now);
  line(43, now + 170);
  assert.equal(week(), 43);
  await refreshUsage(paths, now + 200);
  assert.equal(requests.length, 1, 'read by the line half a minute ago');
  assert.deepEqual(readJson(paths.usage).accounts.work.trail, [[now, 40], [now + 170, 43]]);

  line(44, now + 890);
  await refreshUsage(paths, now + 901);
  assert.equal(requests.length, 2, "asked again within a quarter of an hour, for what the line does not see");
});

test('a lower number from the status line waits for Anthropic, which is asked at once', needsFileBackend, async () => {
  answer = { status: 200, body: body(60.7) };
  await refreshUsage(paths, now);
  line(60, now + 170);
  assert.equal(week(), 60.7, 'only rounded');
  line(20, now + 190);
  assert.equal(week(), 60.7, 'an idle session, or a reset');

  answer = { status: 200, body: body(20.3) };
  await refreshUsage(paths, now + 200);
  assert.equal(requests.length, 2);
  assert.equal(week(), 20.3);
});

test('without asking, the readings of the status line are still kept', async () => {
  line(43, now - 10);
  await refreshUsage(paths, now, { ask: false });
  assert.equal(requests.length, 0);
  assert.equal(readJson(paths.usage).accounts.work.windows.seven_day.used, 43);
});

test('each refusal in a row doubles the wait, up to an hour, and an answer ends it', needsFileBackend, async () => {
  login(paths, 'work@example.com', { claudeAiOauth: { accessToken: 'live-token', expiresAt: Date.now() + DAY * 1000 } });
  answer = { status: 429, body: {}, headers: { 'retry-after': '0' } };
  const waits = [];
  let at = now;
  for (let i = 0; i < 6; i++) {
    const { work } = await refreshUsage(paths, at);
    waits.push((work.retryAt - at) / 60);
    at = work.retryAt;
  }
  assert.deepEqual(waits, [3, 6, 12, 24, 48, 60]);
  answer = { status: 200, body: body(40) };
  await refreshUsage(paths, at);
  answer = { status: 429, body: {} };
  const { work } = await refreshUsage(paths, at + 180);
  assert.equal(work.retryAt, at + 360);
});

test('the rotation is told which account has a free weekly reset, and when it is gone', needsFileBackend, async () => {
  addOffer(paths, 'work', '2x', '2099-12-25', '15:59');
  assert.equal(readRotationState(paths).resets, undefined);
  const { until } = addOffer(paths, 'work', 'weekly-reset', '2099-12-25', '15:59');
  assert.deepEqual(readRotationState(paths).resets, { work: until });

  await refreshUsage(paths, until + 1);
  assert.deepEqual(readRotationState(paths).resets, {}, 'its deadline passed');
  dropOffer(paths, 'work', 'weekly-reset', now);
  assert.deepEqual(readRotationState(paths).resets, {});
});

test('a free reset does not lift the 5-hour limit, and is not announced when the week restarts within a day', needsFileBackend, async () => {
  addOffer(paths, 'work', 'weekly-reset', '2099-12-25', '15:59');
  answer = { status: 200, body: body(100) };
  await refreshUsage(paths, now);
  const usage = readJson(paths.usage);
  usage.accounts.work.windows.seven_day.resets = now + 3600;
  fs.writeFileSync(paths.usage, JSON.stringify(usage));
  assert.deepEqual(alerts(paths, now * 1000).offers, []);

  usage.accounts.work.windows = { seven_day: { used: 95, resets: now + 3 * DAY }, five_hour: { used: 10, resets: now + 3600 } };
  fs.writeFileSync(paths.usage, JSON.stringify(usage));
  fs.mkdirSync(path.dirname(paths.lineConfig), { recursive: true });
  fs.writeFileSync(paths.lineConfig, JSON.stringify({ rotation: { accounts: ['work', 'home'], buckets: { seven_day: 85, five_hour: 80 } } }));
  assert.equal(fuelReport(paths, { now }).accounts[0].full, false, 'past its weekly bar, still usable');
  usage.accounts.work.windows.five_hour.used = 81;
  fs.writeFileSync(paths.usage, JSON.stringify(usage));
  assert.equal(fuelReport(paths, { now }).accounts[0].full, true);
});

test('a free reset is announced when the account is full or on its last day, not before', needsFileBackend, async () => {
  addOffer(paths, 'work', 'weekly-reset', '2099-12-25', '15:59');
  await refreshUsage(paths, now);
  assert.deepEqual(alerts(paths).offers, []);

  answer = { status: 200, body: body(100) };
  await refreshUsage(paths, now + 200);
  assert.deepEqual(alerts(paths).offers.map(({ account, kind, full }) => ({ account, kind, full })), [{ account: 'work', kind: 'weekly-reset', full: true }]);

  const { until } = listOffers(paths)[0];
  const offers = readJson(paths.offers);
  fs.writeFileSync(paths.offers, JSON.stringify([{ ...offers[0], until: now + 3600 }]));
  assert.ok(until > now + DAY);
  assert.equal(alerts(paths).offers.length, 1);
});

test('fuel and offer answer on the command line', needsFileBackend, async () => {
  const run = async (...args) => (await promisify(execFile)(process.execPath, [CLI, ...args], { encoding: 'utf8' })).stdout;
  assert.match(await run('offer'), /No offers noted/);
  assert.match(await run('offer', 'add', 'all', 'weekly-reset', '2099-12-25', '15:59'), /Noted: work {2}weekly-reset until/);
  const text = await run('fuel');
  assert.match(text, /^Use work now, at \d+\.\d% of its week per hour\./);
  assert.match(text, /\* work {2}weekly 40%, resets .*; Fable 10%; extra use 2\.50 of 40\.00 USD; weekly-reset until/);
  assert.match(await run('offer', 'remove', 'work', 'weekly-reset'), /Removed: work/);
  await assert.rejects(run('offer', 'add', 'work'), /Usage: cc-account offer/);
});
