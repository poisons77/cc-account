import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handOver, rotationText } from '../../src/statusline/rotation.js';

const NOW = 1_000_000;
const DAY = 86400;
const peers = { accounts: ['A', 'B'], buckets: { seven_day: 90 } };
const pair = { primary: 'A', fallback: 'B', buckets: { seven_day: 90 }, returnGraceSeconds: 60 };
const spent = (name, freeAt) => ({ name, eligible: false, reason: 'spent', freeAt });
const free = (name) => ({ name, eligible: true, reason: null, freeAt: null });

const text = (rotation, live, ranking = [free('A'), free('B')]) => rotationText(rotation, { live: { active: 'A', ...live }, ranking }, NOW);

test('with nothing to say the rotation takes no room on the line', () => {
  assert.equal(text(peers, {}), null);
  assert.equal(text(peers, {}, []), null, 'before the first outlook');
});

test('a switch is confirmed for two minutes, and only while it is still true', () => {
  const moved = { from: 'B', to: 'A', back: false, at: NOW - 60 };
  assert.equal(text(peers, { moved }), '✓ on A');
  assert.equal(text(peers, { moved: { ...moved, back: true } }), '✓ back on A');
  assert.equal(text({ ...peers, ascii: true }, { moved }), 'ok on A');
  assert.equal(text(peers, { active: 'B', moved }), null, 'left again by hand');
  assert.equal(text(peers, { moved: { ...moved, at: NOW - 120 } }), null);
});

test('a switch that failed is said for five minutes', () => {
  assert.equal(text(peers, { failed: { target: 'B', at: NOW - 200 } }), '! switch to B failed');
  assert.equal(text(peers, { failed: { target: 'B', at: NOW - 300 } }), null);
});

test('a question stands on the account it was asked on', () => {
  assert.equal(text(peers, { ask: { reason: 'spent', on: 'A', name: 'A', used: 96 } }), '! A already at 96% · pick an account');
  assert.equal(text(peers, { ask: { reason: 'unread', on: 'A', name: 'B', readAt: NOW - 2 * DAY } }), '! B last read 2d0h ago · switch?');
  assert.equal(text(peers, { ask: { reason: 'unread', on: 'A', name: 'B', readAt: null } }), '! B never read · switch?');
  assert.equal(text(peers, { active: 'B', ask: { reason: 'spent', on: 'A', name: 'A', used: 96 } }), null);
});

test('with no account left, the first to free is counted down to', () => {
  assert.equal(text(peers, {}, [spent('A', NOW + 3 * DAY), spent('B', NOW + 7500)]), '! all limited · B in 2h5m');
  assert.equal(text(peers, {}, [spent('A', NOW + 3 * DAY), spent('B', NOW - 1)]), null, 'B is free again');
});

test('on the fallback, the return to the primary is counted down to', () => {
  assert.equal(text(pair, { active: 'B' }, [free('B'), spent('A', NOW + 4 * DAY)]), '↩ A in 4d0h');
  assert.equal(text({ ...pair, ascii: true }, { active: 'B' }, [free('B'), spent('A', NOW + 4 * DAY)]), '<- A in 4d0h');
  assert.equal(text(pair, { active: 'A' }, [free('B'), spent('A', NOW + 4 * DAY)]), null);
});

test('each render files its reading and wakes the check, sooner at the limit, never sooner while it waits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-line-hand-'));
  const paths = { lineState: join(dir, 'rotation-state.json'), lineConfig: join(dir, 'config.json') };
  const woken = [];
  const render = (used, now, live = {}, ranking = [free('B')]) =>
    handOver(paths, peers, { live: { active: 'A', ...live }, ranking }, {
      limits: { seven_day: { used_percentage: used, resets_at: NOW + 3 * DAY } },
      session: 's',
      now,
      start: (_, everyMs) => woken.push(everyMs / 1000),
    });

  render(50, NOW);
  assert.equal(JSON.parse(readFileSync(paths.lineState, 'utf8')).seen.A.buckets.seven_day.used, 50);
  render(90, NOW + 60);
  render(90, NOW + 120, { resets: { A: NOW + DAY } });
  render(90, NOW + 180, { ask: { on: 'A' } });
  render(90, NOW + 240, {}, [spent('A', NOW + 3 * DAY), spent('B', NOW + DAY)]);
  render(90, NOW + 300, { active: null });
  render(90, NOW + 360, {}, [{ ...free('A'), readAt: NOW + 350 }, free('B')]);
  render(90, NOW + 420, {}, [{ ...free('A'), readAt: NOW + 30 }, free('B')]);
  render(95, NOW + 480, { active: 'C' });
  assert.deepEqual(woken, [300, 30, 300, 300, 300, 300, 30, 300]);
});
