import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { EXPIRY_URGENT_MS, EXPIRY_WARNING_MS, expiryLevel } from '../src/accounts.js';
import { alerts } from '../src/alerts.js';
import { holdOf, RANKING_MAX_AGE_SECS } from '../src/rotationConfig.js';
import { updateRotationState } from '../src/rotationState.js';
import { applySetting } from '../src/settings.js';
import { sandbox } from './helpers.js';

let box;
let paths;

beforeEach(() => {
  box = sandbox();
  paths = box.paths;
});

afterEach(() => {
  box.restore();
});

const NOW = 1_800_000_000;
const spent = (name, freeAt) => ({ name, eligible: false, reason: 'spent', room: 0, spare: 0, freeAt });

const publishEngine = (state) => {
  fs.mkdirSync(path.dirname(paths.lineState), { recursive: true });
  fs.writeFileSync(paths.lineState, JSON.stringify(state));
};

test('a login is a warning inside three days, urgent inside its last hour, then expired', () => {
  const now = Date.now();
  assert.equal(expiryLevel(null, now), null);
  assert.equal(expiryLevel(now + EXPIRY_WARNING_MS + 1, now), null);
  assert.equal(expiryLevel(now + EXPIRY_WARNING_MS - 1, now), 'warn');
  assert.equal(expiryLevel(now + EXPIRY_URGENT_MS - 1, now), 'urgent');
  assert.equal(expiryLevel(now, now), 'expired');
});

test('a lane whose login ends soon is an alert of its own, marked as the lane', () => {
  const now = Date.now();
  const meta = { email: 'work@example.com' };
  fs.mkdirSync(path.join(paths.store, 'work', 'lane'), { recursive: true });
  fs.writeFileSync(path.join(paths.store, 'work', 'meta.json'), JSON.stringify(meta));
  fs.writeFileSync(path.join(paths.store, 'work', '.credentials.json'), JSON.stringify({}));
  const laneEnd = now + EXPIRY_URGENT_MS - 1000;
  fs.writeFileSync(
    path.join(paths.store, 'work', 'lane', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { refreshTokenExpiresAt: laneEnd } }),
  );

  assert.deepEqual(alerts(paths, now).logins, [{ name: 'work', meta, expiresAt: laneEnd, level: 'urgent', lane: true }]);
});

test('work holds only when no account is eligible, and names the first to free up', () => {
  assert.equal(holdOf([], NOW), null);
  assert.equal(holdOf([spent('work', NOW + 60), { name: 'personal', eligible: true }], NOW), null);

  const hold = holdOf(
    [spent('work', NOW + 7200), spent('personal', NOW + 3600), { name: 'third', eligible: false, reason: 'login', freeAt: null }],
    NOW,
  );
  assert.deepEqual(hold, { next: { name: 'personal', at: NOW + 3600 }, renew: ['third'] });
});

test('a spent window whose reset has passed is free now, before the engine re-ranks it', () => {
  assert.equal(holdOf([spent('work', NOW - 1), spent('personal', NOW + 3600)], NOW), null);
});

test('alerts pass on the rotation\'s hold and forecast while they are fresh, and drop them once stale', () => {
  const forecast = { at: NOW, burn: 3.5, sustainable: 2, runsOutAt: NOW + 3600, resumesAt: NOW + 7200, accounts: [] };
  publishEngine({ ranking: { at: NOW, accounts: [spent('work', NOW + 600), spent('personal', NOW + 900)] }, forecast });

  const fresh = alerts(paths, NOW * 1000);
  assert.deepEqual(fresh.hold, { next: { name: 'work', at: NOW + 600 }, renew: [] });
  assert.deepEqual(fresh.forecast, forecast);
  assert.equal(fresh.notices, true);

  const stale = alerts(paths, (NOW + RANKING_MAX_AGE_SECS + 1) * 1000);
  assert.equal(stale.hold, null);
  assert.equal(stale.forecast, null);
});

test('without a ranking there is no hold and no forecast, only logins', () => {
  assert.deepEqual(alerts(paths), { logins: [], hold: null, forecast: null, offers: [], question: null, moved: null, notices: true });
});

test('a question the rotation stopped on is passed on only while the account it was asked on is live', () => {
  const ask = { reason: 'spent', on: 'work', name: 'work', used: 99, at: NOW };
  publishEngine({ ask });
  updateRotationState(paths, { active: 'work' });
  assert.deepEqual(alerts(paths, NOW * 1000).question, ask);

  // Switched by hand: that is the answer, and the question is gone even before the line renders again.
  updateRotationState(paths, { active: 'personal' });
  assert.equal(alerts(paths, NOW * 1000).question, null);
});

test('turning session notices off is reported with the alerts', () => {
  applySetting(paths, 'sessionNotices', 'off');
  assert.equal(alerts(paths).notices, false);
});
