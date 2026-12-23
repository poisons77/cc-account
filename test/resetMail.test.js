import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { alerts } from '../src/alerts.js';
import { mailFailure, mailResets, resetEmail, sendTestMail, setResetEmail } from '../src/resetMail.js';
import { publishOutlook } from '../src/outlook.js';
import { updateRotationState } from '../src/rotationState.js';
import { readJson, sandbox, savedAccount } from './helpers.js';

const DAY = 86400;
const NOON = Math.floor(new Date(2026, 11, 23, 12).getTime() / 1000);
const TO = 'owner@example.com';

let box;
let paths;
let log;

const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
const mails = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
const gmail = (name) => ({ type: 'http', url: 'http://127.0.0.1:9', headersHelper: `cc-account header ${name}` });

/** Two accounts; 'work' is live, with a free weekly reset and its windows as given. */
function setUp(windows) {
  savedAccount(paths, 'work', TO);
  savedAccount(paths, 'personal');
  write(paths.configJson, { mcpServers: { 'gmail-work': gmail('work'), 'gmail-personal': gmail('personal') } });
  write(paths.lineConfig, { rotation: { accounts: ['work', 'personal'], buckets: { five_hour: 95, seven_day: 90 } } });
  updateRotationState(paths, { active: 'work', email: TO });
  write(paths.offers, [{ account: 'work', kind: 'weekly-reset', until: NOON + 2 * DAY }]);
  const reading = (value) => ({ windows: value, models: [], readAt: NOON, trail: [] });
  write(paths.usage, { accounts: { work: reading(windows), personal: reading({ seven_day: { used: 10, resets: NOON + 4 * DAY } }) } });
  publishOutlook(paths, NOON);
}
const week = (used) => ({ seven_day: { used, resets: NOON + 4 * DAY } });

beforeEach(() => {
  box = sandbox();
  paths = box.paths;
  log = path.join(box.root, 'mails.log');
  process.env.FAKE_MAIL_LOG = log;
});

afterEach(() => {
  delete process.env.FAKE_MAIL_LOG;
  delete process.env.FAKE_MAIL_FAILS;
  box.restore();
});

test('without an address nothing is sent', () => {
  setUp(week(99));
  mailResets(paths, NOON);
  assert.deepEqual(mails(), []);
});

test('an address needs a connected Gmail, and one of another address sends', () => {
  setUp(week(50));
  assert.throws(() => setResetEmail(paths, 'not an address'), /not one email address/);
  setResetEmail(paths, TO);
  assert.equal(sendTestMail(paths), 'gmail-personal');
  assert.deepEqual(mails().map(({ to }) => to), [[TO]]);

  setResetEmail(paths, '');
  assert.equal(resetEmail(paths), null);
  write(paths.configJson, {});
  assert.throws(() => setResetEmail(paths, TO), /Connect one first/);
});

test('a full account is mailed about once', () => {
  setUp(week(99));
  setResetEmail(paths, TO);
  mailResets(paths, NOON);
  mailResets(paths, NOON + 300);
  assert.deepEqual(mails().map(({ subject }) => subject), ['work is at 99%: press its free reset now']);
  assert.match(mails()[0].body, /Work goes on with another account until you press it/);
});

test('a mail that did not go out is tried again after ten minutes, with the other Gmail', () => {
  setUp(week(99));
  setResetEmail(paths, TO);
  process.env.FAKE_MAIL_FAILS = 'gmail-personal';
  mailResets(paths, NOON);
  assert.match(mailFailure(paths).why, /gmail-personal did not send it/);
  mailResets(paths, NOON + 60);
  assert.deepEqual(mails(), []);
  mailResets(paths, NOON + 601);
  assert.equal(mails().length, 1);
  assert.deepEqual(readJson(paths.resetMails).failed, null);
});

test('a full 5-hour window asks for no weekly reset', () => {
  setUp({ five_hour: { used: 97, resets: NOON + 3600 }, ...week(40) });
  setResetEmail(paths, TO);
  mailResets(paths, NOON);
  assert.deepEqual(mails(), []);
  assert.deepEqual(alerts(paths, NOON * 1000).offers, []);
});
