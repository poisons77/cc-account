import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';

import { codexPace, parseCodex, refreshCodex } from '../src/codex.js';
import { fakeCodex, installShim, readFile, sandbox, savedAccount } from './helpers.js';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cc-account.js');
const HOUR = 3600;
const now = Math.floor(Date.now() / 1000);

let box;

beforeEach(() => {
  box = sandbox();
  installShim(box.binDir, 'codex', fakeCodex);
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

/** Codex used on this computer, answering `answer`. */
function useCodex(answer) {
  fs.mkdirSync(path.join(box.paths.codexHome, 'sessions'), { recursive: true });
  process.env.FAKE_CODEX = typeof answer === 'string' ? answer : JSON.stringify(answer);
}
const starts = () => readFile(path.join(box.paths.codexHome, 'starts')).trim().split(/\r?\n/);

test('every limit is read once, with the free resets and when the first one ends', () => {
  const reading = parseCodex(PLUS);
  assert.deepEqual(reading.windows.map(({ limit, minutes, used }) => [limit, minutes, used]), [[null, 300, 12], [null, 10080, 40], ['Mini', 10080, 5]]);
  assert.deepEqual([reading.plan, reading.allowed, reading.freeResets], ['plus', true, { count: 2, firstEnds: now + 30 * HOUR }]);
});

test('an answer without limits is no reading, and missing parts are unknown', () => {
  assert.equal(parseCodex(undefined), null);
  assert.equal(parseCodex({ rateLimits: { primary: null, secondary: null } }), null);
  assert.deepEqual(parseCodex({ rateLimits: { primary: { usedPercent: 3 } } }), {
    plan: null,
    windows: [{ limit: null, minutes: null, used: 3, resets: null }],
    allowed: null,
    freeResets: { count: 0, firstEnds: null },
  });
});

test('Codex is asked once in three minutes, and what is kept does not say whose account it is', async () => {
  useCodex(PLUS);
  const first = await refreshCodex(box.paths, { now });
  assert.equal(first.problem, null);
  assert.equal(first.windows[1].used, 40);
  assert.deepEqual(await refreshCodex(box.paths, { now: now + 179 }), first);
  assert.deepEqual(starts(), ['app-server']);
  assert.equal((await refreshCodex(box.paths, { now: now + 180 })).readAt, now + 180);
  assert.equal(starts().length, 2);
  assert.doesNotMatch(readFile(box.paths.codex), /acct-secret/);
});

test('where Codex was never used, it is not started', async () => {
  assert.equal(await refreshCodex(box.paths, { now }), null);
  assert.ok(!fs.existsSync(box.paths.codex));
});

test('signed out or silent, the last reading stays, with why', async () => {
  useCodex(PLUS);
  await refreshCodex(box.paths, { now });
  useCodex('signed-out');
  const out = await refreshCodex(box.paths, { now: now + 200 });
  assert.deepEqual([out.windows[0].used, out.readAt], [12, now]);
  assert.match(out.problem, /check that it is signed in/);
  assert.doesNotMatch(readFile(box.paths.codex), /secret@/);

  useCodex('silent');
  const silent = await refreshCodex(box.paths, { now: now + 400, waitMs: 300 });
  assert.deepEqual([silent.windows[0].used, silent.triedAt], [12, now + 400]);
  assert.match(silent.problem, /did not give its limits/);
});

test('the pace follows the longest limit of the account, and is left out when it says nothing', () => {
  assert.deepEqual(codexPace(parseCodex(PLUS), now), { rate: 1.2, until: now + 50 * HOUR, minutes: 10080 });
  const daily = (used, resetsIn) => codexPace(parseCodex({ rateLimits: { primary: window(used, 1440, resetsIn) } }), now);
  assert.equal(daily(0, 24 * HOUR), null);
  assert.equal(daily(100, 5 * HOUR), null);
  assert.equal(daily(50, HOUR / 2), null);
  assert.equal(daily(50, -HOUR), null);
});

test('fuel and status show Codex below the Claude accounts, and fuel for a Claude model does not', () => {
  savedAccount(box.paths, 'work');
  useCodex(PLUS);
  const run = (...args) => execFileSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
  const line = /\nCodex \[plus\] {2}5-hour 12%, resets .+; weekly 40%, resets .+; Mini weekly 5%, resets .+; free resets: 2, first ends .+\n {2}Up to 1\.2% of its weekly limit per hour lasts until /;
  assert.match(run('fuel'), line);
  assert.match(run('status'), line);
  assert.doesNotMatch(run('fuel', 'fable'), /Codex/);
  assert.equal(starts().length, 1);
});
