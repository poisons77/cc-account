import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fileReadings } from '../../src/statusline/readings.js';

const NOW = 1_000_000;
const DAY = 86400;

/** A state file of its own, holding `seen`, and a render of the account `active` against it. */
function home(seen, { active = 'A', switchedAt = 0, moved } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cc-line-readings-'));
  const file = join(dir, 'rotation-state.json');
  if (seen) writeFileSync(file, JSON.stringify({ seen }));
  const live = { active, switchedAt, moved };
  const rotation = { accounts: ['A', 'B', 'C'], buckets: { seven_day: 95 } };
  return {
    dir,
    file,
    live,
    render: (limits, now, session = 's', transcript) => fileReadings(file, { limits, rotation, live, now, session, transcript }),
    seen: () => JSON.parse(readFileSync(file, 'utf8')).seen,
    week: (name) => JSON.parse(readFileSync(file, 'utf8')).seen[name].buckets.seven_day,
  };
}

const weekly = (used, resets) => ({ seven_day: { used_percentage: used, resets_at: resets } });
const saved = (used, resets, at = NOW - 600) => ({ at, buckets: { seven_day: { used, resets } } });

test('the live account is filed with every window its plan has, watched or not', () => {
  const box = home();
  box.render({ five_hour: { used_percentage: 20, resets_at: NOW + 3600 }, ...weekly(60, NOW + DAY), other: { used_percentage: 5, resets_at: NOW + 60 } }, NOW);
  assert.deepEqual(box.seen().A, {
    at: NOW,
    buckets: { five_hour: { used: 20, resets: NOW + 3600 }, seven_day: { used: 60, resets: NOW + DAY } },
  });
});

test('a reading too soon after a switch, or with no known live account, is not filed', () => {
  const settling = home(null, { switchedAt: NOW - 30 });
  settling.render(weekly(97, NOW + DAY), NOW);
  assert.equal(existsSync(settling.file), false);

  const unknown = home(null, { active: null });
  unknown.render(weekly(97, NOW + DAY), NOW);
  assert.equal(existsSync(unknown.file), false);
});

test('a state file caught mid-write is left alone, never replaced by a fresh one', () => {
  const box = home();
  writeFileSync(box.file, '{"seen":{"B"');
  box.render(weekly(50, NOW + DAY), NOW);
  assert.equal(readFileSync(box.file, 'utf8'), '{"seen":{"B"');

  writeFileSync(box.file, '{}');
  box.render(weekly(50, NOW + DAY), NOW);
  assert.equal(box.week('A').used, 50);
  assert.deepEqual(readdirSync(box.dir), ['rotation-state.json'], 'no temporary file is left behind');
});

test("a session idle since a switch, still holding another account's numbers, is not taken as the live one's", () => {
  const seen = { A: saved(90, NOW + 4 * DAY), B: saved(95, NOW + 1200, NOW - 5 * DAY) };
  const box = home(seen);
  box.render(weekly(96, NOW + 1200), NOW);
  assert.deepEqual(box.seen(), seen);

  box.render(weekly(96, NOW + 4 * DAY), NOW + 60);
  assert.equal(box.week('A').used, 96, "a reply of A's own climbs");
});

test("only a session's new reply moves a saved window, up or down; a repeat never does", () => {
  const resets = NOW + 3 * DAY;
  const box = home();
  box.render(weekly(80, resets), NOW, 'working');
  box.render(weekly(12, resets), NOW + 60, 'working');
  assert.deepEqual(box.week('A'), { used: 12, resets }, 'the server lowered the week');

  box.render(weekly(98, resets), NOW + 120, 'idle');
  box.render(weekly(98, resets), NOW + 180, 'idle');
  assert.equal(box.week('A').used, 12, 'neither a first sight nor a repeat is news');

  box.render(weekly(10, NOW), NOW + 300, 'working');
  assert.equal(box.week('A').used, 12, 'a window already gone describes nothing now');

  box.render(weekly(97, resets), NOW + 360, 'idle');
  assert.equal(box.week('A').used, 97, "the idle session's first new reply is news like any other");
});

test('a reply landed while a switch settles is read after it, and a new week replaces the saved one', () => {
  const old = NOW + 2 * DAY;
  const other = NOW + 4 * DAY;
  const box = home({ A: saved(100, old), B: saved(13, other) }, { active: 'B', switchedAt: NOW - 3600 });
  box.render(weekly(13, other), NOW - 60);

  box.live.active = 'A';
  box.live.switchedAt = NOW;
  box.render(weekly(0, old), NOW + 30);
  box.render(weekly(0, old), NOW + 180);
  assert.deepEqual(box.week('A'), { used: 0, resets: old });

  box.render(weekly(1, NOW + 7 * DAY), NOW + 240, 'new');
  assert.deepEqual(box.week('A'), { used: 1, resets: NOW + 7 * DAY });
});

test("a session's new reply from another account is filed under that account, down as well as up", () => {
  const seen = { A: saved(13, NOW + 4 * DAY), B: saved(100, NOW + 2 * DAY) };
  const box = home(seen, { switchedAt: NOW - 3600 });
  box.render(weekly(100, NOW + 2 * DAY), NOW, 'other');
  box.render(weekly(0, NOW + 2 * DAY), NOW + 60, 'other');
  assert.equal(box.week('B').used, 0);
  assert.deepEqual(box.seen().A, seen.A);
});

test('a reading in the window of two other accounts names neither', () => {
  const seen = { A: saved(13, NOW + 4 * DAY), B: saved(50, NOW + 2 * DAY), C: saved(60, NOW + 2 * DAY) };
  const box = home(seen);
  box.render(weekly(70, NOW + 2 * DAY), NOW);
  box.render(weekly(71, NOW + 2 * DAY), NOW + 60);
  assert.deepEqual(box.seen(), seen);
});

test('the first reading after an automatic switch waits while it could be the account just left', () => {
  // A's own week has ended, so nothing of A's says whose this reading is.
  const seen = { A: saved(40, NOW - 10), B: saved(95, NOW + 2 * DAY) };
  const automatic = home(seen, { switchedAt: NOW - 200, moved: { to: 'A', at: NOW - 200 } });
  automatic.render(weekly(95, NOW + 2 * DAY), NOW);
  assert.deepEqual(automatic.seen(), seen);
  automatic.render(weekly(2, NOW + 6 * DAY), NOW + 60);
  assert.equal(automatic.week('A').used, 2);
});

test('a turn stopped on a limit files the live account at 100% of that window', () => {
  const resets = NOW + 2 * DAY;
  const box = home({ A: saved(90, resets), B: saved(40, NOW + 3 * DAY) }, { switchedAt: NOW - 3600 });
  const transcript = join(box.dir, 'session.jsonl');
  const stop = (at) =>
    writeFileSync(
      transcript,
      `{"type":"user"}\n${JSON.stringify({
        type: 'assistant',
        timestamp: new Date(at * 1000).toISOString(),
        apiError: 'usage_limit_reached',
        apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: resets, rateLimitType: 'seven_day' } },
      })}\n`,
    );

  stop(NOW - 7200);
  box.render(weekly(90, resets), NOW, 's', transcript);
  assert.equal(box.week('A').used, 90, 'a stop from before the switch is the account before');
  stop(NOW + 30);
  box.render(weekly(90, resets), NOW + 60, 's', transcript);
  assert.deepEqual(box.week('A'), { used: 100, resets });
});

test("a reply written before the switch is the account before it, even in a window nobody's saved", () => {
  const seen = { A: saved(85, NOW + 5 * DAY), B: saved(83, NOW - DAY, NOW - 3 * DAY) };
  const box = home(seen, { switchedAt: NOW - 600 });
  const transcript = join(box.dir, 'session.jsonl');
  const reply = (at) => writeFileSync(transcript, `{"type":"user"}\n${JSON.stringify({ type: 'assistant', timestamp: new Date(at * 1000).toISOString(), message: {} })}\n`);

  reply(NOW - 900);
  box.render(weekly(100, NOW + DAY), NOW, 's', transcript);
  assert.deepEqual(box.seen().A, seen.A);
  reply(NOW + 30);
  box.render(weekly(86, NOW + 5 * DAY), NOW + 60, 's', transcript);
  assert.equal(box.week('A').used, 86);
});
