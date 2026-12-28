import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { alerts } from '../src/alerts.js';
import { mailFailure, sendDueMails, resetEmail, sendTestMail, setResetEmail, startMails } from '../src/resetMail.js';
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
const readMailsSent = () => fs.existsSync(paths.resetMails) && !fs.existsSync(`${paths.resetMails}.lock`);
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
  sendDueMails(paths, NOON);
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
  sendDueMails(paths, NOON);
  sendDueMails(paths, NOON + 300);
  assert.deepEqual(mails().map(({ subject }) => subject), ['cc-account: work is at 99%, time to press its weekly reset']);
  assert.match(mails()[0].body, /Work goes on with another account until you press it/);
});

test('where one Gmail does not send, the next one does at once', () => {
  setUp(week(99));
  setResetEmail(paths, TO);
  process.env.FAKE_MAIL_FAILS = 'gmail-personal';
  sendDueMails(paths, NOON);
  assert.equal(mails().length, 1);
  assert.equal(mailFailure(paths), null);
});

test('a mail no Gmail sent is tried again after three minutes, and what went wrong is kept', () => {
  setUp(week(99));
  setResetEmail(paths, TO);
  process.env.FAKE_MAIL_FAILS = 'gmail-personal gmail-work';
  sendDueMails(paths, NOON);
  assert.match(mailFailure(paths).why, /gmail-personal did not send it\. It said: Not sent\. gmail-work did not send it/);
  delete process.env.FAKE_MAIL_FAILS;
  sendDueMails(paths, NOON + 60);
  assert.deepEqual(mails(), []);
  sendDueMails(paths, NOON + 181);
  assert.equal(mails().length, 1);
  assert.deepEqual(readJson(paths.resetMails).failed, null);
});

test('a due mail is sent by a process of its own, and nothing starts when none is due', async () => {
  const now = Math.floor(Date.now() / 1000);
  setUp(week(99));
  assert.equal(startMails(paths, NOON), false, 'no address');
  setResetEmail(paths, TO);
  write(paths.offers, [{ account: 'work', kind: 'weekly-reset', until: now + 2 * DAY }]);
  write(paths.usage, { accounts: { work: { windows: { seven_day: { used: 99, resets: now + 4 * DAY } }, models: [], readAt: now, trail: [] } } });
  assert.equal(startMails(paths, now), true);
  for (let tries = 0; tries < 100 && !readMailsSent(); tries += 1) await sleep(100);
  assert.equal(mails().length, 1);
  assert.equal(startMails(paths, now), false, 'sent already');
});

test('a login about to end is written about once', { skip: process.platform === 'darwin' && 'the live login is in the Keychain on macOS' }, () => {
  setUp(week(40));
  setResetEmail(paths, TO);
  write(path.join(paths.store, 'personal', '.credentials.json'), { claudeAiOauth: { refreshTokenExpiresAt: (NOON + 2 * DAY) * 1000 } });
  sendDueMails(paths, NOON);
  sendDueMails(paths, NOON + 300);
  assert.equal(mails().length, 1);
  assert.match(mails()[0].subject, /the login of personal ends/);
});

test('a full 5-hour window asks for no weekly reset', () => {
  setUp({ five_hour: { used: 97, resets: NOON + 3600 }, ...week(40) });
  setResetEmail(paths, TO);
  sendDueMails(paths, NOON);
  assert.deepEqual(mails(), []);
  assert.deepEqual(alerts(paths, NOON * 1000).offers, []);
});
