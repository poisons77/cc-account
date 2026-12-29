import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { loggedInEmail, authStatus } from '../src/accounts.js';
import { updateRotationState } from '../src/rotationState.js';
import { describeSettings } from '../src/settings.js';
import { expiringIn, login, sandbox, savedAccount } from './helpers.js';
import { connect } from './mcpClient.js';

const HOUR = 3600;
const DAY = 86400;
const needsFileBackend = { skip: process.platform === 'darwin' && 'snapshots go through the Keychain on macOS' };

let box;
let paths;
let now;
let client;

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

/** Readings as Anthropic would have given them a moment ago: `{ name: [used, seconds to its reset, used an hour ago] }`. */
function readings(byName) {
  const accounts = Object.fromEntries(
    Object.entries(byName).map(([name, [used, left, before = used]]) => [
      name,
      {
        windows: { seven_day: { used, resets: now + left }, five_hour: { used: 3, resets: now + HOUR } },
        models: [], extra: null, readAt: now, triedAt: now, retryAt: now + 9 * DAY, problem: null,
        trail: [[now - HOUR, before], [now, used]],
      },
    ]),
  );
  write(paths.usage, { accounts });
}

const answer = async (name, args = {}) => (await client.tool(name, args)).structuredContent;
const refusal = async (name, args) => {
  const { isError, content } = await client.tool(name, args);
  assert.equal(isError, true);
  return content[0].text;
};

beforeEach(() => {
  box = sandbox();
  paths = box.paths;
  now = Math.floor(Date.now() / 1000);
  savedAccount(paths, 'home');
  savedAccount(paths, 'work');
  login(paths, 'work@example.com');
  updateRotationState(paths, { active: 'work', email: 'work@example.com' });
  write(paths.lineConfig, { rotation: { accounts: ['work', 'home'], buckets: { seven_day: 90 } } });
  readings({ work: [58, DAY, 56], home: [9, 5 * DAY] });
});

afterEach(async () => {
  await client?.close();
  client = null;
  box.restore();
});

test('status gives any program what the status line shows, with no email and no token', async () => {
  client = connect(paths);
  const status = await answer('status');
  const [work, home] = ['work', 'home'].map((name) => status.accounts.find((account) => account.name === name));
  assert.deepEqual([work.agent, work.active, work.usable, work.reason], ['Claude', true, true, null]);
  assert.deepEqual(work.limits, [{ limit: 'weekly', used: 58, resets: now + DAY }, { limit: '5-hour', used: 3, resets: now + HOUR }]);
  assert.deepEqual([home.active, home.limits[0].used], [false, 9]);
  assert.equal(status.pace.using, 2);
  assert.ok(status.pace.lasts > 0);
  assert.match(status.summary, /^work: weekly 58%, resets .+\. All accounts together: 2% of an account per hour of work;/);
  assert.deepEqual([status.warnings, status.renewal], [[], null]);
  assert.doesNotMatch(JSON.stringify(status), /example\.com|token/);
});

test('status says what to tell the person, the most pressing first', async () => {
  write(path.join(paths.store, 'home', '.credentials.json'), { email: 'home@example.com', ...expiringIn(2 * DAY * 1000) });
  readings({ work: [100, DAY], home: [95, 5 * DAY] });
  client = connect(paths);
  const { warnings, accounts } = await answer('status');
  assert.deepEqual(warnings.map(({ kind, level, account }) => [kind, level, account]), [['no-quota', 'urgent', null], ['login', 'warn', 'home']]);
  assert.match(warnings[0].text, /^All accounts are out of quota/);
  assert.deepEqual(warnings.map(({ id }) => id), ['no-quota', 'login:home:warn']);
  const renew = process.platform === 'darwin' ? null : { tool: 'renew_login', arguments: { account: 'home', lane: false } };
  assert.deepEqual(warnings.map(({ action }) => action), [null, renew]);
  assert.deepEqual((await answer('fuel')).warnings, warnings, 'a program that only asks how much to use hears it too');
  assert.deepEqual(accounts.map(({ usable, reason }) => [usable, reason]), [[false, 'full'], [false, 'full']]);
});

test('an agent that connects is told what its person should hear, and nothing when all is well', async () => {
  client = connect(paths);
  const instructions = async () => (await client.call('initialize', {})).result.instructions;
  assert.match(await instructions(), /Use `status`/);
  assert.doesNotMatch(await instructions(), /first reply/);
  write(path.join(paths.store, 'home', '.credentials.json'), { email: 'home@example.com', ...expiringIn(2 * DAY * 1000) });
  assert.match(await instructions(), /Tell the person in your first reply:\n- 'home' login expires in 2d/);
});

test('an agent switches account, to a named one or to the best', needsFileBackend, async () => {
  client = connect(paths);
  assert.deepEqual(await answer('switch_account', { account: 'home' }), { account: 'home', switched: true });
  assert.equal(loggedInEmail(authStatus()), 'home@example.com');
  assert.deepEqual(await answer('switch_account', { account: 'home' }), { account: 'home', switched: false });
  assert.deepEqual(await answer('switch_account'), { account: 'work', switched: true });
  assert.match(await refusal('switch_account', { account: '../work' }), /Unknown account '\.\.\/work'\. Saved: home, work\./);
});

test('a renewal waits for the person beside the server, and status tells how it went', needsFileBackend, async () => {
  const started = [];
  const run = (argv) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    started.push({ argv, child });
    return child;
  };
  client = connect(paths, { run });
  assert.equal((await answer('renew_login', { account: 'home' })).started, true);
  assert.equal((await answer('status')).renewal.state, 'waiting');
  assert.equal((await answer('renew_login', { account: 'work' })).started, false, 'one browser window at a time');
  started[0].child.stderr.emit('data', 'The browser signed in another account.\n');
  started[0].child.emit('close', 1);
  assert.deepEqual((await answer('status')).renewal, { account: 'home', lane: false, state: 'failed', text: 'The browser signed in another account.' });

  assert.equal((await answer('renew_login', { account: 'home', lane: true })).started, true);
  started[1].child.emit('close', 0);
  assert.equal((await answer('status')).renewal.state, 'done');
  assert.deepEqual(started.map(({ argv }) => argv), [['renew', 'home'], ['lane', 'home']]);
  assert.match(await refusal('renew_login', { account: '--help' }), /Unknown account/);
});

test('an agent reads and changes the settings, never the command that opens a browser', async () => {
  client = connect(paths);
  const { settings } = await answer('settings');
  assert.equal(settings.find(({ key }) => key === 'seven_day').value, '90');
  assert.ok(!settings.some(({ key }) => key.startsWith('browser.')));
  assert.deepEqual(await answer('change_setting', { key: 'seven_day', value: '95' }), { key: 'seven_day', value: '95' });
  assert.match(await refusal('change_setting', { key: 'seven_day', value: '12' }), /not a choice/);
  assert.match(await refusal('change_setting', { key: 'browser.work', value: 'calc.exe' }), /in a terminal/);
  assert.equal(describeSettings(paths).find(({ key }) => key === 'browser.work').value, '');
});

test('a program that follows the status is told when a warning comes, and each resource by itself', async () => {
  client = connect(paths, { lookEveryMs: 20 });
  assert.deepEqual((await client.call('resources/list')).result.resources.map(({ uri }) => uri), ['cc-account://fuel', 'cc-account://status']);
  assert.equal((await client.call('resources/subscribe', { uri: 'cc-account://nothing' })).error.code, -32002);
  await client.call('resources/subscribe', { uri: 'cc-account://status' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(client.heard, []);
  readings({ work: [100, DAY], home: [95, 5 * DAY] });
  for (let tries = 0; tries < 100 && client.heard.length === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(client.heard[0].params, { uri: 'cc-account://status' });
  await client.call('resources/unsubscribe', { uri: 'cc-account://status' });
});

test('while a program is connected, what is due is started at once', async () => {
  let rounds = 0;
  client = connect(paths, {
    everyMinute: () => {
      rounds += 1;
      throw new Error('a file being replaced');
    },
  });
  assert.deepEqual((await client.call('ping')).result, {});
  assert.equal(rounds, 1);
});
