import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, test } from 'node:test';

import { saveAccount } from '../src/accounts.js';
import { laneDir } from '../src/lanes.js';
import { boostNow, dollarsPerPercent, endLease, estimatedDollars, noteTake, readLeases, renewLease, takeLease } from '../src/leases.js';
import { runMcpServer } from '../src/mcpServer.js';
import { updateRotationState } from '../src/rotationState.js';
import { login, readJson, sandbox } from './helpers.js';

const DAY = 86400;
const SESSION = '62e5edf8-aa47-4aa5-8da4-3182b72f004e';
const needsFileBackend = { skip: process.platform === 'darwin' && 'snapshots go through the Keychain on macOS' };

let box;
let paths;
let now;

/** A saved account with a signed-in lane. */
function account(name) {
  const email = `${name}@example.com`;
  login(paths, email);
  saveAccount(paths, name);
  const dir = laneDir(paths, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'secret-token' } }));
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email } }));
}

/** Readings as Anthropic would have given them a moment ago: `{ name: [used, seconds to its reset] }`. */
function readings(byName) {
  const accounts = Object.fromEntries(
    Object.entries(byName).map(([name, [used, left]]) => [
      name,
      { windows: { seven_day: { used, resets: now + left } }, models: [], extra: null, readAt: now, triedAt: now, retryAt: now + 9 * DAY, problem: null, trail: [[now, used]] },
    ]),
  );
  fs.writeFileSync(paths.usage, JSON.stringify({ accounts }));
}

beforeEach(() => {
  if (needsFileBackend.skip) return;
  box = sandbox();
  paths = box.paths;
  now = Math.floor(Date.now() / 1000);
  account('home');
  account('work');
  updateRotationState(paths, { active: 'work', email: 'work@example.com' });
  readings({ work: [20, DAY], home: [20, 5 * DAY] });
});

afterEach(() => {
  if (!needsFileBackend.skip) box.restore();
});

const ask = (turn, extra = {}) => takeLease(paths, { program: 'kakka', work: 'ticket-1', turn, ...extra }, now);

test('a turn gets the account the plan puts first, and its config dir', needsFileBackend, async () => {
  const lease = await ask('t1');
  assert.deepEqual(lease, { granted: true, account: 'work', configDir: laneDir(paths, 'work'), endsAt: now + 300, allowAccountSwitch: false });
  assert.equal(fs.readFileSync(paths.leases, 'utf8').includes('secret-token'), false);
});

test('the same work and turn get the same lease back, whatever changed since', needsFileBackend, async () => {
  await ask('t1');
  readings({ work: [100, DAY], home: [20, 5 * DAY] });
  assert.equal((await ask('t1')).account, 'work');
  assert.equal(readLeases(paths, now).leases.length, 1);
});

test('work stays on its account until that is full, then moves', needsFileBackend, async () => {
  await ask('t1');
  readings({ work: [20, 5 * DAY], home: [20, DAY] });
  assert.equal((await ask('t2')).account, 'work', 'the plan prefers home now, the work stays');
  assert.equal((await takeLease(paths, { program: 'kakka', work: 'ticket-2', turn: 't1' }, now)).account, 'home');
  readings({ work: [100, 5 * DAY], home: [20, DAY] });
  assert.equal((await ask('t3')).account, 'home');
});

test('a named account is given past its bar, refused only when truly full or unknown, and does not move the work', needsFileBackend, async () => {
  fs.mkdirSync(path.dirname(paths.lineConfig), { recursive: true });
  fs.writeFileSync(paths.lineConfig, JSON.stringify({ rotation: { accounts: ['work', 'home'], buckets: { seven_day: 80 } } }));
  await ask('t1');
  readings({ work: [20, DAY], home: [95, 5 * DAY] });
  assert.equal((await ask('t2', { account: 'home' })).account, 'home');
  assert.equal((await ask('t3')).account, 'work');
  readings({ work: [20, DAY], home: [100, 5 * DAY] });
  const full = await ask('t4', { account: 'home' });
  assert.deepEqual([full.granted, full.refused, full.freeAt], [false, 'full', now + 5 * DAY]);
  assert.equal((await ask('t5', { account: 'nobody' })).refused, 'not-saved');
});

test('refusals carry a fixed code: nothing free, no lane, a lane shut', needsFileBackend, async () => {
  readings({ work: [100, DAY], home: [100, 5 * DAY] });
  const none = await ask('t1');
  assert.deepEqual([none.refused, none.freeAt], ['nothing-free', now + DAY]);

  readings({ work: [20, DAY], home: [100, 5 * DAY] });
  fs.writeFileSync(path.join(laneDir(paths, 'work'), '.signing-in'), '');
  assert.equal((await ask('t2')).refused, 'lane-shut');
  fs.rmSync(laneDir(paths, 'work'), { recursive: true });
  assert.equal((await ask('t3')).refused, 'no-lane');
});

test('a lease ends by itself, is renewed, and is given back with its cost', needsFileBackend, async () => {
  await ask('t1');
  const key = { work: 'ticket-1', turn: 't1' };
  assert.equal((await renewLease(paths, key, now + 200)).endsAt, now + 500);
  assert.equal((await renewLease(paths, key, now + 501)).refused, 'no-lease');
  await ask('t2');
  assert.deepEqual(await endLease(paths, { work: 'ticket-1', turn: 't2', costUsd: 1.5 }, now), { ended: true, account: 'work' });
  assert.deepEqual(readLeases(paths, now), { ...readLeases(paths, now), leases: [], costs: [{ at: now, account: 'work', usd: 1.5 }] });
  assert.equal((await endLease(paths, { work: 'ticket-1', turn: 't2' }, now)).refused, 'no-lease');
});

test('a conversation follows the work to its new account', needsFileBackend, async () => {
  const from = path.join(laneDir(paths, 'work'), 'projects', 'C--repo');
  fs.mkdirSync(path.join(from, SESSION, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(from, `${SESSION}.jsonl`), 'talk');
  fs.writeFileSync(path.join(from, SESSION, 'subagents', 'a.jsonl'), 'sub');

  assert.equal((await ask('t1', { session: SESSION })).allowAccountSwitch, false, 'already there');
  const moved = await ask('t2', { session: SESSION, account: 'home' });
  assert.equal(moved.allowAccountSwitch, true);
  const to = path.join(laneDir(paths, 'home'), 'projects', 'C--repo');
  assert.equal(fs.readFileSync(path.join(to, `${SESSION}.jsonl`), 'utf8'), 'talk');
  assert.equal(fs.readFileSync(path.join(to, SESSION, 'subagents', 'a.jsonl'), 'utf8'), 'sub');
  await assert.rejects(ask('t3', { session: '../../secret' }), /A session is given by its id/);
});

test('a turn on a lent account has the rules, notes and skills of the person', needsFileBackend, async () => {
  const put = (dir, file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
  const lane = laneDir(paths, 'work');
  const notes = path.join('projects', 'C--repo', 'memory');
  put(paths.configDir, 'CLAUDE.md', 'rules');
  put(paths.configDir, path.join(notes, 'MEMORY.md'), 'note');
  put(paths.configDir, 'skills/mine/SKILL.md', 'skill');
  put(paths.configDir, 'skills/synced/other/SKILL.md', 'of the live account');
  put(paths.configDir, 'agents/helper.md', 'agent');
  put(paths.configDir, 'settings.json', '{"permissions":{"allow":["Bash"]}}');
  put(lane, 'skills/synced/own/SKILL.md', 'of this account');
  put(lane, 'projects/C--new/memory/MEMORY.md', 'written on the lane');

  await ask('t1');
  assert.equal(read(lane, 'CLAUDE.md'), 'rules');
  assert.equal(read(lane, path.join(notes, 'MEMORY.md')), 'note');
  assert.equal(read(lane, 'skills/mine/SKILL.md'), 'skill');
  assert.equal(read(lane, 'agents/helper.md'), 'agent');
  assert.deepEqual(fs.readdirSync(path.join(lane, 'skills/synced')), ['own']);
  assert.equal(fs.existsSync(path.join(lane, 'settings.json')), false, 'permissions are the program\'s to give');

  put(lane, path.join(notes, 'more.md'), 'from the turn');
  assert.equal(read(paths.configDir, path.join(notes, 'more.md')), 'from the turn');
  for (const dir of [paths.configDir, lane]) assert.equal(read(dir, 'projects/C--new/memory/MEMORY.md'), 'written on the lane');

  put(paths.configDir, 'CLAUDE.md', 'new rules');
  await ask('t2');
  assert.equal(read(lane, 'CLAUDE.md'), 'new rules');

  fs.rmSync(lane, { recursive: true });
  assert.equal(read(paths.configDir, path.join(notes, 'MEMORY.md')), 'note', 'a removed lane takes no notes with it');
});

test('notes both sides wrote on one project are left as they are', needsFileBackend, async () => {
  const lane = laneDir(paths, 'work');
  for (const dir of [paths.configDir, lane]) {
    fs.mkdirSync(path.join(dir, 'projects/C--repo/memory'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'projects/C--repo/memory/MEMORY.md'), dir);
  }
  await ask('t1');
  for (const dir of [paths.configDir, lane]) assert.equal(fs.readFileSync(path.join(dir, 'projects/C--repo/memory/MEMORY.md'), 'utf8'), dir);
});

test('programs changing the file together all keep their lease', needsFileBackend, async () => {
  const works = Array.from({ length: 12 }, (_, index) => `ticket-${index}`);
  await Promise.all(works.map((work) => takeLease(paths, { program: 'kakka', work, turn: 't' }, now)));
  assert.equal(readLeases(paths, now).leases.length, 12);
});

test('the price of one percent is learned from what turns cost, and only once enough is known', () => {
  const at = 1_800_000_000;
  const costs = [{ account: 'work', at, usd: 70 }, { account: 'work', at: at + 3600, usd: 70 }];
  assert.equal(dollarsPerPercent(costs, { work: { trail: [[at, 10], [at + 3600, 20]] } }), 14);
  assert.equal(dollarsPerPercent(costs, { work: { trail: [[at, 10], [at + 3600, 12]] } }), null);
  assert.equal(dollarsPerPercent([], {}), null);
});

test('before anything was learned, one percent is priced by the size of the plan', needsFileBackend, () => {
  const tier = (name, organizationRateLimitTier) => {
    const file = path.join(paths.store, name, 'oauthAccount.json');
    fs.writeFileSync(file, JSON.stringify({ ...readJson(file), organizationRateLimitTier }));
  };
  assert.equal(estimatedDollars(paths), 0.875, 'an unknown plan counts as the smallest');
  tier('work', 'default_claude_max_20x');
  tier('home', 'default_claude_max_20x');
  assert.equal(estimatedDollars(paths), 17.5);
  tier('home', 'default_claude_max_5x');
  assert.equal(estimatedDollars(paths), 4.375);
});

test('one percent buys more while every account has a boost, and what turns cost is kept without it', needsFileBackend, async () => {
  const offer = (account, kind, until) => ({ account, kind, until });
  fs.writeFileSync(paths.offers, JSON.stringify([offer('work', '2x', now + DAY)]));
  assert.equal(boostNow(paths, now), 1, 'home has none');
  fs.writeFileSync(paths.offers, JSON.stringify([offer('work', '2x', now + DAY), offer('home', '2x', now + 2 * DAY), offer('home', 'weekly-reset', now + DAY)]));
  assert.equal(boostNow(paths, now), 2);
  assert.equal(boostNow(paths, now + DAY + 1), 1, 'over for one of them');

  await ask('t1');
  await endLease(paths, { work: 'ticket-1', turn: 't1', costUsd: 10 }, now);
  assert.equal(readLeases(paths, now).costs[0].usd, 5);
});

/** A client of the server: `call` sends a request and gives its answer, `heard` holds the notifications. */
function connect(options = {}) {
  const [input, output] = [new PassThrough(), new PassThrough()];
  const waiting = new Map();
  const heard = [];
  let buffer = '';
  output.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const message of lines.map((line) => JSON.parse(line))) {
      if (message.id === undefined) heard.push(message);
      else waiting.get(message.id)?.(message);
    }
  });
  const closed = runMcpServer(paths, { input, output, ...options });
  let id = 0;
  const call = (method, params) =>
    new Promise((resolve) => {
      id += 1;
      waiting.set(id, resolve);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const tool = async (name, args) => (await call('tools/call', { name, arguments: args })).result;
  return { call, tool, heard, close: () => (input.end(), closed) };
}

test('over MCP a program takes an account, reports, and sees what others take left out', needsFileBackend, async () => {
  const client = connect();
  const { result } = await client.call('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(result.serverInfo.version, readJson(new URL('../package.json', import.meta.url)).version);
  assert.equal(result.protocolVersion, '2025-06-18');
  for (const { inputSchema, outputSchema } of (await client.call('tools/list')).result.tools) {
    assert.equal(inputSchema.type, 'object');
    assert.equal(outputSchema.type, 'object');
  }

  const before = (await client.tool('fuel', {})).structuredContent;
  assert.deepEqual(Object.keys(before).sort(), ['estimated', 'free', 'freeAt', 'most', 'pool', 'push', 'target', 'using', 'version'], 'no account in the answer');
  assert.deepEqual([before.free, before.using, before.push], [null, null, null], 'the last hour is not measured yet');
  assert.equal(before.estimated, true);
  const after = (await client.tool('fuel', { program: 'other', taking: 1, share: 0.5 })).structuredContent;
  assert.ok(Math.abs(after.free - (after.target - 1) / 2) < 1e-6);
  assert.ok(Math.abs(after.push - after.target) < 1e-6);

  const key = { work: 'ticket-9', turn: 'a' };
  assert.equal((await client.tool('take_account', { program: 'kakka', ...key })).structuredContent.account, 'work');
  assert.equal((await client.tool('renew_account', key)).structuredContent.granted, true);
  assert.equal((await client.tool('give_back_account', { ...key, costUsd: 0.4 })).structuredContent.ended, true);
  await client.close();
});

test('the pool is the same wherever the same accounts are, under any name, and names none', needsFileBackend, async () => {
  const client = connect();
  const pool = async () => (await client.tool('fuel', {})).structuredContent.pool;
  const first = await pool();
  assert.match(first, /^[0-9a-f]{16}$/);
  fs.renameSync(path.join(paths.store, 'home'), path.join(paths.store, 'zeta'));
  assert.equal(await pool(), first);
  fs.rmSync(path.join(paths.store, 'zeta'), { recursive: true });
  assert.notEqual(await pool(), first);
  await client.close();
});

test('over MCP a wrong request is refused in words, and the server goes on', needsFileBackend, async () => {
  const client = connect();
  assert.match((await client.tool('take_account', { program: 'kakka' })).content[0].text, /'work' is missing/);
  assert.match((await client.tool('fuel', { taking: 1 })).content[0].text, /'taking' needs 'program'/);
  assert.match((await client.tool('fuel', { share: 2 })).content[0].text, /'share' is out of range/);
  assert.match((await client.tool('fuel', { colour: 'red' })).content[0].text, /not an argument/);
  assert.equal((await client.call('tools/call', { name: 'nope' })).error.code, -32602);
  assert.equal((await client.call('server/discover')).error.code, -32601);
  assert.equal((await client.call('toString')).error.code, -32601);
  assert.deepEqual((await client.call('ping')).result, {});
  await client.close();
});

test('a subscribed program is told when the amount changes', needsFileBackend, async () => {
  const client = connect({ lookEveryMs: 20 });
  await client.call('resources/subscribe', { uri: 'cc-account://fuel' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(client.heard, []);
  readings({ work: [100, DAY], home: [80, 5 * DAY] });
  for (let tries = 0; tries < 100 && client.heard.length === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(client.heard[0], { jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri: 'cc-account://fuel' } });
  await client.close();
});

test('a pace declared by a program counts for ten minutes', needsFileBackend, async () => {
  await noteTake(paths, 'kakka', 2, now);
  assert.equal(readLeases(paths, now + 599).takes.kakka.perHour, 2);
  assert.deepEqual(readLeases(paths, now + 601).takes, {});
});
