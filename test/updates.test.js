import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';

import { applySetting, describeSettings } from '../src/settings.js';
import { warningsOf } from '../src/statusReport.js';
import { isNewer, newestRelease, setUpdateMode, update, updateDue, updateMode, updateNews } from '../src/updates.js';
import { installShim, login, readFile, readJson, sandbox } from './helpers.js';
import { connect } from './mcpClient.js';

const fakeNpm = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-npm.js');
const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
const before = (ms) => new Date(NOW - ms).toISOString();

let box;
let paths;
let npm;

const put = (file, text) => fs.writeFileSync(path.join(npm, file), text);
const installs = () => (fs.existsSync(path.join(npm, 'log')) ? readFile(path.join(npm, 'log')).trim().split('\n') : []);
const look = (options) => update(paths, { install: true, now: NOW, ...options });

beforeEach(() => {
  box = sandbox();
  // The setting decides here, and the npm behind it is the fake one.
  paths = { ...box.paths, updates: null };
  npm = path.join(box.root, 'npm');
  fs.mkdirSync(npm);
  installShim(box.binDir, 'npm', fakeNpm);
  process.env.FAKE_NPM = npm;
  spawnSync('npm install -g cc-account@1.0.0', { shell: true });
  fs.rmSync(path.join(npm, 'log'));
  put('times.json', JSON.stringify({ created: before(9 * DAY), '1.0.0': before(9 * DAY), '1.1.0': before(2 * DAY), '1.2.0': before(DAY / 2), '2.0.0-beta.1': before(3 * DAY) }, null, 2));
});

afterEach(() => {
  delete process.env.FAKE_NPM;
  box.restore();
});

test('versions are compared by number, and only a finished release counts', () => {
  assert.deepEqual([isNewer('0.10.0', '0.9.9'), isNewer('1.0.0', '1.0.0'), isNewer('1.0.1', '1.1.0')], [true, false, false]);
  const times = { modified: before(0), '0.9.0': before(DAY), '0.10.0': before(DAY), '1.0.0-rc.1': before(DAY) };
  assert.equal(newestRelease(times, '0.8.0', { waitMs: 0, now: NOW }), '0.10.0');
  assert.equal(newestRelease(times, '0.10.0', { waitMs: 0, now: NOW }), null);
});

test('a version is installed by itself once it is a day old, and the person is told afterwards', () => {
  setUpdateMode(paths, 'auto');
  assert.deepEqual(look(), { installed: '1.1.0', previous: '1.0.0', available: null });
  assert.deepEqual(installs(), ['1.1.0']);
  assert.deepEqual(updateNews(paths, NOW + 1000), { state: 'installed', version: '1.1.0', text: 'cc-account is now 1.1.0; it was 1.0.0.' });
  assert.equal(updateNews(paths, NOW + DAY), null);
  assert.deepEqual(look(), { installed: '1.1.0', previous: null, available: null });
});

test('a person who asks gets the newest at once', () => {
  assert.equal(look({ asked: true }).installed, '1.2.0');
});

test('a version that does not start is taken back, and not tried again by itself', () => {
  setUpdateMode(paths, 'auto');
  put('broken', '1.1.0');
  assert.throws(() => look(), /1\.1\.0 could not be installed\. 1\.0\.0 is still in use/);
  assert.deepEqual(installs(), ['1.1.0', '1.0.0']);
  assert.equal(readJson(path.join(npm, 'root', 'cc-account', 'package.json')).version, '1.0.0');
  assert.match(updateNews(paths, NOW).text, /1\.1\.0 could not be installed/);
  assert.equal(look().installed, '1.0.0');
  assert.equal(installs().length, 2);
  assert.equal(fs.existsSync(`${paths.updateState}.lock`), false);
});

test('an install npm refuses leaves the version there is', () => {
  put('refused', '1.1.0');
  assert.throws(() => look(), /1\.0\.0 is still in use/);
  assert.deepEqual(installs(), ['1.1.0']);
});

test('by default the person is asked, and nothing is installed', () => {
  assert.equal(updateMode(paths), 'ask');
  assert.equal(look({ install: false }).available, '1.1.0');
  assert.deepEqual(installs(), []);
  assert.match(updateNews(paths, NOW).text, /1\.1\.0 is out\. Ask the person/);
  login(paths, 'work@example.com');
  const [warning, ...others] = warningsOf(paths, Math.floor(NOW / 1000));
  assert.deepEqual([warning.id, warning.level, warning.action, others], ['update:1.1.0:available', 'info', { tool: 'update', arguments: {} }, []]);
});

test('the setting is one of three, and off looks for nothing', () => {
  const row = () => describeSettings(paths).find(({ key }) => key === 'updates');
  assert.deepEqual([row().value, row().options.map(({ value }) => value)], ['ask', ['auto', 'ask', 'off']]);
  look({ install: false });
  applySetting(paths, 'updates', 'off');
  assert.equal(row().value, 'off');
  assert.equal(updateNews(paths, NOW), null);
  updateDue({ ...paths, cliOnPath: [fakeNpm] });
  assert.equal(fs.existsSync(paths.updateTried), false);
  assert.equal(updateMode({ ...paths, updates: 'auto' }), 'auto', 'the environment goes first');
});

test('an agent installs it when asked, and hears why it did not work', async () => {
  let outcome;
  const run = (argv) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    setImmediate(() => {
      child[outcome.stream].emit('data', `${argv.join(' ')}: ${outcome.text}\n`);
      child.emit('close', outcome.code);
    });
    return child;
  };
  const client = connect(paths, { run });
  outcome = { stream: 'stdout', text: 'cc-account is now 1.2.0', code: 0 };
  assert.deepEqual((await client.tool('update', {})).structuredContent, { text: 'update: cc-account is now 1.2.0' });
  outcome = { stream: 'stderr', text: 'could not be installed', code: 1 };
  const refused = await client.tool('update', {});
  assert.deepEqual([refused.isError, refused.content[0].text], [true, 'update: could not be installed']);
  await client.close();
});
