import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';

import { lastingPace, refreshAgents } from '../src/agents.js';
import { parseAntigravity } from '../src/antigravity.js';
import { parseCodex } from '../src/codex.js';
import { fakeAntigravity, fakeCodex, installShim, readFile, sandbox, savedAccount } from './helpers.js';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cc-account.js');
const HOUR = 3600;
const now = Math.floor(Date.now() / 1000);

let box;

beforeEach(() => {
  box = sandbox();
  installShim(box.binDir, 'codex', fakeCodex);
  installShim(box.binDir, 'agy', fakeAntigravity);
});

afterEach(async () => {
  // Windows keeps a folder while a program started in it is closing, which it does once this process
  // is free to close its input: hence a removal that waits without blocking.
  await fs.promises.rm(box.paths.codexHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  box.restore();
});

const window = (usedPercent, windowDurationMins, resetsIn) => ({ usedPercent, windowDurationMins, resetsAt: now + resetsIn });
const PLUS = {
  accountId: 'acct-secret',
  ordinaryUsageAllowed: true,
  rateLimits: { limitId: 'codex', planType: 'plus', primary: window(12, 300, 2 * HOUR), secondary: window(40, 10080, 50 * HOUR) },
  rateLimitsByLimitId: {
    codex: { limitId: 'codex', planType: 'plus', primary: window(12, 300, 2 * HOUR), secondary: window(40, 10080, 50 * HOUR) },
    mini: { limitId: 'mini', limitName: 'Mini', primary: window(5, 10080, 50 * HOUR), secondary: null },
  },
  rateLimitResetCredits: {
    availableCount: 2,
    credits: [
      { id: 'a', status: 'available', expiresAt: now + 90 * HOUR },
      { id: 'b', status: 'available', expiresAt: now + 30 * HOUR },
      { id: 'c', status: 'redeemed', expiresAt: now + HOUR },
    ],
  },
};
const bucket = (remaining_fraction, resetsIn) => ({ window: 'weekly', remaining_fraction, reset_time: new Date((now + resetsIn) * 1000).toISOString() });
const usage = (...groups) => ({ status: 'SUCCESS', num_turns: 0, command: { name: 'usage', data: { groups } } });
const GEMINI = usage({ name: 'Gemini Models', buckets: [bucket(0.7, 100 * HOUR)] });

const used = (folder, inside) => fs.mkdirSync(path.join(folder, inside), { recursive: true });
/** Codex used on this computer, answering `answer`. */
function useCodex(answer) {
  used(box.paths.codexHome, 'sessions');
  process.env.FAKE_CODEX = typeof answer === 'string' ? answer : JSON.stringify(answer);
}
/** The same for Antigravity; with no answer it is signed out. */
function useAntigravity(answer) {
  used(box.paths.antigravity, 'conversations');
  if (answer) process.env.FAKE_ANTIGRAVITY = JSON.stringify(answer);
  else delete process.env.FAKE_ANTIGRAVITY;
}
const starts = () => readFile(path.join(box.paths.codexHome, 'starts')).trim().split(/\r?\n/);

test('Codex: every limit is read once, with the free resets and when the first one ends', () => {
  const reading = parseCodex(PLUS);
  assert.deepEqual(reading.windows.map((entry) => [entry.limit, entry.minutes, entry.used]), [[null, 300, 12], [null, 10080, 40], ['Mini', 10080, 5]]);
  assert.deepEqual([reading.plan, reading.allowed, reading.freeResets], ['plus', true, { count: 2, firstEnds: now + 30 * HOUR }]);
});

test('Codex: an answer without limits is no reading, and missing parts are unknown', () => {
  assert.equal(parseCodex(undefined), null);
  assert.equal(parseCodex({ rateLimits: { primary: null, secondary: null } }), null);
  assert.deepEqual(parseCodex({ rateLimits: { primary: { usedPercent: 3 } } }), {
    plan: null,
    windows: [{ limit: null, minutes: null, used: 3, resets: null }],
    allowed: null,
    freeResets: { count: 0, firstEnds: null },
  });
});

test('Antigravity: what is left becomes what is used, and groups are named only when there are several', () => {
  assert.deepEqual(parseAntigravity(GEMINI).windows, [{ limit: null, minutes: 10080, used: 30, resets: now + 100 * HOUR }]);
  const two = parseAntigravity(usage({ name: 'Gemini Models', buckets: [bucket(1, HOUR)] }, { name: 'Other Models', buckets: [bucket(0, HOUR)] }));
  assert.deepEqual(two.windows.map((entry) => [entry.limit, entry.used]), [['Gemini Models', 0], ['Other Models', 100]]);
});

test('Antigravity: a limit it cannot tell is left out, never shown as used up', () => {
  assert.equal(parseAntigravity(usage({ name: 'Gemini Models', buckets: [{ window: 'weekly' }] })), null);
  assert.equal(parseAntigravity(usage({ name: 'Shared pool' })), null);
  assert.equal(parseAntigravity({ status: 'SUCCESS', response: 'a model answered' }), null);
  assert.equal(parseAntigravity(null), null);
});

test('an agent is asked once in three minutes, and what is kept does not say whose account it is', async () => {
  useCodex(PLUS);
  useAntigravity(GEMINI);
  const first = await refreshAgents(box.paths, { now });
  assert.deepEqual(first.map(({ name, problem }) => [name, problem]), [['Codex', null], ['Antigravity', null]]);
  assert.deepEqual(await refreshAgents(box.paths, { now: now + 179 }), first);
  assert.deepEqual(starts(), ['app-server']);
  assert.equal((await refreshAgents(box.paths, { now: now + 180 }))[0].readAt, now + 180);
  assert.equal(starts().length, 2);
  assert.doesNotMatch(readFile(box.paths.agents), /acct-secret/);
});

test('an agent never used here is not started', async () => {
  assert.deepEqual(await refreshAgents(box.paths, { now }), []);
  assert.ok(!fs.existsSync(box.paths.agents));
});

test('signed out or silent, the last reading of that agent stays, with why, and the other is read', async () => {
  useCodex(PLUS);
  useAntigravity(GEMINI);
  await refreshAgents(box.paths, { now });

  useCodex('signed-out');
  const [out, other] = await refreshAgents(box.paths, { now: now + 200 });
  assert.deepEqual([out.windows[0].used, out.readAt], [12, now]);
  assert.match(out.problem, /^Codex did not give its limits/);
  assert.deepEqual([other.readAt, other.problem], [now + 200, null]);

  useCodex('silent');
  useAntigravity(null);
  const [silent, failed] = await refreshAgents(box.paths, { now: now + 400, waitMs: 3000 });
  assert.deepEqual([silent.windows[0].used, silent.triedAt], [12, now + 400]);
  assert.match(silent.problem, /did not give its limits/);
  assert.deepEqual([failed.windows[0].used, failed.readAt], [30, now + 200]);
  assert.match(failed.problem, /^Antigravity did not give its limits/);
  assert.doesNotMatch(readFile(box.paths.agents), /secret@/);
});

test('the pace follows the longest limit of the account, and is left out when it says nothing', () => {
  assert.deepEqual(lastingPace(parseCodex(PLUS), now), { rate: 1.2, until: now + 50 * HOUR, minutes: 10080 });
  const daily = (percent, resetsIn) => lastingPace(parseCodex({ rateLimits: { primary: window(percent, 1440, resetsIn) } }), now);
  assert.equal(daily(0, 24 * HOUR), null);
  assert.equal(daily(100, 5 * HOUR), null);
  assert.equal(daily(50, HOUR / 2), null);
  assert.equal(daily(50, -HOUR), null);
});

test('fuel and status show the other agents below the Claude accounts, and fuel for a Claude model does not', () => {
  savedAccount(box.paths, 'work');
  useCodex(PLUS);
  useAntigravity(GEMINI);
  const run = (...args) => execFileSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
  const codex = /\nCodex \[plus\] {2}5-hour 12%, resets .+; weekly 40%, resets .+; Mini weekly 5%, resets .+; free resets: 2, first ends .+\n {2}Up to 1\.2% of its weekly limit per hour lasts until /;
  const antigravity = /\nAntigravity {2}weekly 30%, resets .+\n {2}Up to 0\.7% of its weekly limit per hour lasts until /;
  for (const text of [run('fuel'), run('status')]) {
    assert.match(text, codex);
    assert.match(text, antigravity);
  }
  assert.doesNotMatch(run('fuel', 'fable'), /Codex|Antigravity/);
  assert.equal(starts().length, 1);
});
