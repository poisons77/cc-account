import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, test } from 'node:test';

import { authStatus, saveAccount, useAccount } from '../src/accounts.js';
import { alerts } from '../src/alerts.js';
import { switchIfDue } from '../src/autoSwitch.js';
import { runMcpServer } from '../src/mcpServer.js';
import { readRotationState, updateRotationState } from '../src/rotationState.js';
import { login, sandbox } from './helpers.js';

const DAY = 86400;
const options = { skip: process.platform === 'darwin' && 'switching goes through the Keychain on macOS' };

let box;
let paths;
let now;

/** Readings of `{ name: [used, seconds to its reset] }`, made `ago` seconds ago. */
function readings(byName, ago = 0) {
  const accounts = Object.fromEntries(
    Object.entries(byName).map(([name, [used, left]]) => [
      name,
      { windows: { seven_day: { used, resets: now + left } }, models: [], extra: null, readAt: now - ago, retryAt: now + DAY, problem: null, trail: [] },
    ]),
  );
  fs.writeFileSync(paths.usage, JSON.stringify({ accounts }));
}

function rotation(block) {
  fs.mkdirSync(path.dirname(paths.lineConfig), { recursive: true });
  fs.writeFileSync(paths.lineConfig, JSON.stringify({ rotation: block }));
}

const live = () => authStatus().email;

beforeEach(() => {
  if (options.skip) return;
  box = sandbox();
  paths = box.paths;
  now = Math.floor(Date.now() / 1000);
  for (const name of ['spare', 'home', 'work']) {
    login(paths, `${name}@example.com`);
    saveAccount(paths, name);
  }
  updateRotationState(paths, { active: 'work', email: 'work@example.com', switchedAt: now - 600 });
  // The write above dates the switch as now.
  const state = path.join(paths.store, 'rotation-state.json');
  fs.writeFileSync(state, JSON.stringify({ ...readRotationState(paths), switchedAt: now - 600 }));
  rotation({ accounts: ['work', 'home', 'spare'], buckets: { seven_day: 90 } });
});

afterEach(() => {
  if (!options.skip) box.restore();
});

test('at its limit the live account is left for the one the plan uses next, and sessions are told', options, () => {
  readings({ work: [89, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] });
  assert.equal(switchIfDue(paths, now), null, 'under its limit');

  readings({ work: [90, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] });
  assert.deepEqual(switchIfDue(paths, now), { from: 'work', to: 'spare', back: false, at: now });
  assert.equal(live(), 'spare@example.com');
  assert.equal(readRotationState(paths).active, 'spare');
  assert.equal(alerts(paths, now * 1000).moved.to, 'spare');
  assert.equal(alerts(paths, (now + 600) * 1000).moved, null);
});

test('an account whose week starts again is left for the one that ends first, once', options, () => {
  // The last switch was 600 seconds ago.
  const restarted = 7 * DAY - 300;
  readings({ work: [0, 7 * DAY - 900], home: [20, 5 * DAY], spare: [1, 2 * DAY] });
  assert.equal(switchIfDue(paths, now), null, 'chosen after its week had started');
  readings({ work: [0, restarted], home: [95, 5 * DAY], spare: [95, 2 * DAY] });
  assert.equal(switchIfDue(paths, now), null, 'the others are full');
  readings({ work: [0, restarted], home: [20, 5 * DAY], spare: [1, 2 * DAY] }, 3600);
  assert.equal(switchIfDue(paths, now), null, 'the others were read too long ago');

  readings({ work: [0, restarted], home: [20, 5 * DAY], spare: [1, 2 * DAY] });
  assert.deepEqual(switchIfDue(paths, now), { from: 'work', to: 'spare', back: false, at: now });
  assert.equal(readRotationState(paths).moved.newWeek, true);
  assert.equal(live(), 'spare@example.com');

  useAccount(paths, 'work');
  now += 600;
  readings({ work: [2, restarted - 600], home: [20, 5 * DAY], spare: [1, 2 * DAY] });
  assert.equal(switchIfDue(paths, now), null, 'chosen by hand since');
});

test('nothing moves with the rotation off or unset, or right after a switch', options, () => {
  readings({ work: [95, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] });
  rotation({ enabled: false, accounts: ['work', 'home'], buckets: { seven_day: 90 } });
  assert.equal(switchIfDue(paths, now), null);
  fs.rmSync(paths.lineConfig);
  assert.equal(switchIfDue(paths, now), null);

  rotation({ accounts: ['work', 'home', 'spare'], buckets: { seven_day: 90 } });
  assert.equal(switchIfDue(paths, now - 500), null, 'switched 100 seconds before');
  assert.equal(live(), 'work@example.com');
});

const ask = () => readRotationState(paths).ask;

test('a question the rotation stopped on is left for the person, until the account has room again', options, () => {
  readings({ work: [95, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] });
  updateRotationState(paths, { ask: { reason: 'spent', on: 'work', name: 'work', used: 95, at: now } });
  assert.equal(switchIfDue(paths, now), null);
  assert.equal(ask().on, 'work');

  readings({ work: [2, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] });
  assert.equal(switchIfDue(paths, now), null);
  assert.equal(ask(), null);
});

test('without a lane, the other accounts are chosen on what the status line last read of them', options, () => {
  const week = (used, left, ago) => ({ at: now - ago, buckets: { seven_day: { used, resets: now + left } } });
  fs.mkdirSync(path.dirname(paths.lineState), { recursive: true });
  fs.writeFileSync(paths.lineState, JSON.stringify({ seen: { work: week(95, 3 * DAY, 10), home: week(93, 5 * DAY, 2 * DAY), spare: week(30, 2 * DAY, DAY) } }));
  assert.equal(switchIfDue(paths, now).to, 'spare');
});

test('an account chosen on an old reading and already full stops the rotation, one with room carries on', options, () => {
  readings({ work: [95, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] }, 3600);
  assert.equal(switchIfDue(paths, now).to, 'spare');

  now += 300;
  readings({ work: [95, 3 * DAY], home: [20, 5 * DAY], spare: [96, 2 * DAY] });
  assert.equal(switchIfDue(paths, now), null);
  assert.deepEqual(ask(), { reason: 'spent', on: 'spare', name: 'spare', used: 96, at: now });
  assert.equal(alerts(paths, now * 1000).question.name, 'spare');

  // The same landing with room: checked once, and a later limit is an ordinary one.
  updateRotationState(paths, { ask: null });
  readings({ work: [95, 3 * DAY], home: [20, 5 * DAY], spare: [40, 2 * DAY] });
  assert.equal(switchIfDue(paths, now), null);
  readings({ work: [95, 3 * DAY], home: [20, 5 * DAY], spare: [96, 2 * DAY] });
  assert.equal(switchIfDue(paths, now).to, 'home');
});

test('an account read too long ago is asked about when that is set, and the question ends once it is read', options, () => {
  rotation({ accounts: ['work', 'spare'], buckets: { seven_day: 90 }, askIfUnreadSecs: 12 * 3600 });
  const old = JSON.stringify({ seen: { work: { at: now, buckets: { seven_day: { used: 95, resets: now + 3 * DAY } } }, spare: { at: now - DAY, buckets: { seven_day: { used: 20, resets: now + 2 * DAY } } } } });
  fs.writeFileSync(paths.lineState, old);
  assert.equal(switchIfDue(paths, now), null);
  assert.deepEqual(ask(), { reason: 'unread', on: 'work', name: 'spare', readAt: now - DAY, at: now });

  now += 60;
  readings({ work: [95, 3 * DAY], spare: [20, 2 * DAY] });
  assert.equal(switchIfDue(paths, now).to, 'spare');
});

test('an account with a free weekly reset is used to its last percent', options, () => {
  updateRotationState(paths, { resets: { work: now + DAY } });
  fs.writeFileSync(paths.offers, JSON.stringify([{ account: 'work', kind: 'weekly-reset', until: now + DAY }]));
  readings({ work: [98, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] });
  assert.equal(switchIfDue(paths, now), null);
  readings({ work: [99, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] });
  assert.equal(switchIfDue(paths, now).to, 'spare');
});

test('an account that could not be switched into is left alone for five minutes, and every event is logged', options, () => {
  readings({ work: [95, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] });
  fs.rmSync(path.join(paths.store, 'spare', '.credentials.json'));
  assert.equal(switchIfDue(paths, now), null);
  assert.deepEqual(readRotationState(paths).failed, { target: 'spare', at: now });
  assert.equal(live(), 'work@example.com');

  assert.equal(switchIfDue(paths, now).to, 'home', 'the next best one');
  assert.equal(readRotationState(paths).failed, null);
  const log = fs.readFileSync(path.join(path.dirname(paths.lineConfig), 'rotate.log'), 'utf8').trim().split('\n');
  assert.match(log[0], / fail from=work to=spare why=/);
  assert.match(log[1], / switch from=work to=home read=seven_day:95%$/);
});

test('a program that only asks how much to push keeps the switching going', options, async () => {
  readings({ work: [95, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] });
  const [input, output] = [new PassThrough(), new PassThrough()];
  const ended = runMcpServer(paths, { input, output });
  input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fuel', arguments: {} } })}\n`);
  await ended;
  assert.equal(JSON.parse(output.read().toString()).result.isError, undefined);
  assert.equal(live(), 'spare@example.com');
});

test('switches made at the same moment never file one account under another', options, async () => {
  const names = ['home', 'spare', 'home', 'spare', 'home'];
  const code = (name) => `import('${new URL('../src/accounts.js', import.meta.url)}').then(async (a) => a.useAccount((await import('${new URL('../src/paths.js', import.meta.url)}')).resolvePaths(), '${name}'))`;
  const ended = await Promise.all(
    names.map((name) => new Promise((resolve) => spawn(process.execPath, ['--input-type=module', '-e', code(name)], { env: process.env }).on('close', resolve))),
  );
  assert.deepEqual(ended, [0, 0, 0, 0, 0]);
  for (const name of ['work', 'home', 'spare']) {
    const blob = JSON.parse(fs.readFileSync(path.join(paths.store, name, '.credentials.json'), 'utf8'));
    assert.equal(blob.email, `${name}@example.com`);
  }
  assert.equal(fs.existsSync(paths.switching), false);
});

test('a lock released at the same moment another process asks for it is never an error', async () => {
  const lock = path.join(os.tmpdir(), `cc-account-lock-${process.pid}`);
  const code = `const { takeLock } = await import('${new URL('../src/lock.js', import.meta.url)}'); const fs = await import('node:fs');
    for (const end = Date.now() + 1500; Date.now() < end; ) if (takeLock(${JSON.stringify(lock)}, 30000)) fs.rmSync(${JSON.stringify(lock)}, { force: true });`;
  const run = () => new Promise((resolve) => spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' }).on('close', resolve));
  assert.deepEqual(await Promise.all([run(), run(), run()]), [0, 0, 0]);
  fs.rmSync(lock, { force: true });
});

test('an account that is full, outside the rotation or with a login about to end is never the target', options, () => {
  rotation({ accounts: ['work', 'home'], buckets: { seven_day: 90 } });
  readings({ work: [95, 3 * DAY], home: [91, 5 * DAY], spare: [0, 2 * DAY] });
  assert.equal(switchIfDue(paths, now), null);

  readings({ work: [95, 3 * DAY], home: [10, 5 * DAY], spare: [0, 2 * DAY] });
  const file = path.join(paths.store, 'home', '.credentials.json');
  fs.writeFileSync(file, JSON.stringify({ email: 'home@example.com', claudeAiOauth: { refreshTokenExpiresAt: (now + 1800) * 1000 } }));
  assert.equal(switchIfDue(paths, now), null);
});

test('an account signed in by hand since the last switch is left alone', options, () => {
  readings({ work: [95, 3 * DAY], home: [20, 5 * DAY], spare: [20, 2 * DAY] });
  login(paths, 'other@example.com');
  assert.equal(switchIfDue(paths, now), null);
  assert.equal(live(), 'other@example.com');
});

test('a fallback is used while the primary is full, and left once it is free again', options, () => {
  rotation({ primary: 'work', fallback: 'home', buckets: { seven_day: 90 } });
  readings({ work: [95, 3 * DAY], home: [20, 5 * DAY] });
  assert.equal(switchIfDue(paths, now).to, 'home');
  readings({ work: [95, 3 * DAY], home: [20, 5 * DAY] });
  now += 600;
  readings({ work: [95, 3 * DAY], home: [30, 5 * DAY] });
  assert.equal(switchIfDue(paths, now), null);
  readings({ work: [0, 7 * DAY], home: [30, 5 * DAY] });
  assert.deepEqual(switchIfDue(paths, now), { from: 'home', to: 'work', back: true, at: now });
});

test('a primary left ahead of its limit is not returned to before its window resets', options, () => {
  rotation({ primary: 'work', fallback: 'home', buckets: { seven_day: 98 }, switchAheadSecs: 900 });
  const resets = now + 3 * DAY;
  const burn = [0, 300, 600].map((t) => ({ t: now - 600 + t, u: 80 + t / 60, r: resets }));
  fs.writeFileSync(path.join(path.dirname(paths.lineConfig), 'burn-history.json'), JSON.stringify({ seven_day: burn }));
  readings({ work: [90, 3 * DAY], home: [20, 5 * DAY] });
  assert.equal(switchIfDue(paths, now).to, 'home');

  now += 600;
  readings({ work: [90, resets - now], home: [30, 5 * DAY] });
  assert.equal(switchIfDue(paths, now), null, 'it still shows room');
  readings({ work: [90, resets - now], home: [98, 5 * DAY] });
  assert.equal(switchIfDue(paths, now).to, 'work', 'the fallback is full');
});

test('a fallback found full does not stop to ask: it goes back once the primary is free', options, () => {
  rotation({ primary: 'work', fallback: 'home', buckets: { seven_day: 90 } });
  readings({ work: [95, 3 * DAY], home: [20, 5 * DAY] }, 3600);
  assert.equal(switchIfDue(paths, now).to, 'home');
  now += 600;
  readings({ work: [95, 3 * DAY], home: [96, 5 * DAY] });
  assert.equal(switchIfDue(paths, now), null);
  assert.equal(ask() ?? null, null);
  readings({ work: [0, 7 * DAY], home: [96, 5 * DAY] });
  assert.equal(switchIfDue(paths, now).to, 'work');
});

test('a switch made by hand while an automatic one waits its turn wins', options, () => {
  assert.deepEqual(useAccount(paths, 'spare', { onlyFrom: 'home@example.com' }), { superseded: true });
  assert.equal(live(), 'work@example.com');
});

test('in the last hours of its week the live account is left at 99%, not at its limit', options, () => {
  const others = { home: [20, 5 * DAY], spare: [20, 2 * DAY] };
  readings({ work: [98, 4 * 3600], ...others });
  assert.equal(switchIfDue(paths, now), null);
  readings({ work: [99, 4 * 3600], ...others });
  assert.equal(switchIfDue(paths, now).from, 'work');
  assert.notEqual(live(), 'work@example.com');
});

test('the return to the primary waits out its grace, and never undoes a choice made by hand', options, () => {
  rotation({ primary: 'work', fallback: 'home', buckets: { seven_day: 90 }, returnGraceSeconds: 300 });
  readings({ work: [99, 500], home: [20, 5 * DAY] });
  assert.equal(switchIfDue(paths, now).to, 'home');
  assert.equal(switchIfDue(paths, now + 600), null, 'its week restarted 100 seconds ago');
  assert.equal(switchIfDue(paths, now + 900).to, 'work');

  // Chosen by hand: the live account changed at a moment no automatic switch was made.
  readings({ work: [10, 3 * DAY], home: [20, 5 * DAY] });
  useAccount(paths, 'home');
  const state = path.join(paths.store, 'rotation-state.json');
  fs.writeFileSync(state, JSON.stringify({ ...readRotationState(paths), switchedAt: now - 600 }));
  assert.equal(switchIfDue(paths, now), null);
});
