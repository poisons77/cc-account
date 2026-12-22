import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DEFAULTS } from '../../src/statusline/config.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '..', '..', 'bin', 'cc-account.js');
const fixture = (name) => readFileSync(join(HERE, 'fixtures', `${name}.json`), 'utf8');

// Every child inherits an empty Claude Code and an empty store: the line wakes the check that switches
// accounts, which must never find the real ones.
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'cc-line-claude-'));
process.env.CC_ACCOUNT_HOME = mkdtempSync(join(tmpdir(), 'cc-line-store-'));
process.env.CC_ACCOUNT_API_BASE = 'http://127.0.0.1:9';

// Every run gets its own config directory: the CLI writes burn history beside the config file.
function sandbox(config) {
  const dir = mkdtempSync(join(tmpdir(), 'cc-line-test-'));
  const file = join(dir, 'config.json');
  if (config !== undefined) writeFileSync(file, typeof config === 'string' ? config : JSON.stringify(config));
  return { dir, file };
}

function run(args = [], input = '', { env = {}, config } = {}) {
  const { file } = sandbox(config);
  return execFileSync(process.execPath, [BIN, 'statusline', ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', TZ: 'UTC', CC_ACCOUNT_CONFIG: file, ...env },
  });
}

test('--version prints the package version', () => {
  const pkg = JSON.parse(readFileSync(join(HERE, '..', '..', 'package.json'), 'utf8'));
  assert.equal(run(['--version']).trim(), pkg.version);
});

test('--help documents the pace ratio', () => {
  assert.match(run(['--help']), /Pace ratio is used% divided by elapsed%/);
});

test('--demo renders without stdin', () => {
  assert.match(run(['--demo']), /Week: 71%/);
});

test('--dump round-trips the payload as readable JSON', () => {
  const out = run(['--dump'], fixture('on-pace'));
  assert.equal(JSON.parse(out).rate_limits.seven_day.used_percentage, 71);
});

test('--dump does not swallow input it cannot parse', () => {
  assert.match(run(['--dump'], 'not json'), /not json/);
});

test('--json exposes machine-readable metrics', () => {
  const m = JSON.parse(run(['--json'], fixture('over-pace')));
  assert.equal(m.limits.seven_day.pace_level, 'danger');
  assert.equal(m.limits.seven_day.depletes_before_reset, true);
});

test('--json strips floating point noise from percentages', () => {
  const payload = JSON.parse(fixture('on-pace'));
  payload.rate_limits.five_hour.used_percentage = 7.000000000000001;
  const m = JSON.parse(run(['--json'], JSON.stringify(payload)));
  assert.equal(m.limits.five_hour.used_percentage, 7);
});

test('NO_COLOR suppresses every escape sequence', () => {
  assert.ok(!run([], fixture('on-pace')).includes(String.fromCharCode(27)));
});

test('--setup prints a pasteable settings snippet', () => {
  const { statusLine } = JSON.parse(run(['--setup']));
  assert.equal(statusLine.command, 'cc-account statusline');
  assert.equal(statusLine.refreshInterval, 60, 'redraws while idle, when the cache warning matters');
});

test('--config reports the resolved configuration', () => {
  const out = JSON.parse(run(['--config']));
  assert.ok(out.path.endsWith('config.json'));
  assert.deepEqual(out.config.segments, DEFAULTS.segments);
});

test('environment overrides reach the renderer', () => {
  const out = run([], fixture('on-pace'), { env: { CC_ACCOUNT_SEGMENTS: 'weekly' } });
  assert.equal(out, 'Week: 71% (2d0h) 0.99x');
});

// A weekly window climbing 10 points in half an hour: the window average looks fine, the recent
// rate reaches 100% in two hours.
const RESETS_AT = 1800000000 + 3 * 86400;
function weeklyAt(now, used) {
  return JSON.stringify({ _now: now, rate_limits: { seven_day: { used_percentage: used, resets_at: RESETS_AT } } });
}

test('the burn warning comes from history the CLI records across renders', () => {
  const { dir, file } = sandbox();
  const env = { ...process.env, NO_COLOR: '1', TZ: 'UTC', CC_ACCOUNT_CONFIG: file, CC_ACCOUNT_SEGMENTS: 'burn' };
  const at = (now, used) =>
    execFileSync(process.execPath, [BIN, 'statusline'], { input: weeklyAt(now, used), encoding: 'utf8', env });

  const t0 = 1800000000;
  assert.equal(at(t0, 50), '', 'one sample carries no rate');
  assert.equal(at(t0 + 1800, 60), 'Week 2h0m to 100% (10:30)');
  assert.ok(existsSync(join(dir, 'burn-history.json')));
});

/** A store where the rotation has just moved to 'work', and says so on the line. */
function justMoved() {
  const store = mkdtempSync(join(tmpdir(), 'cc-line-moved-'));
  const at = 1800000000 - 30;
  writeFileSync(join(store, 'rotation-state.json'), JSON.stringify({ active: 'work', switchedAt: at, moved: { from: 'personal', to: 'work', back: false, at } }));
  return store;
}

test('the rotation segment shows what was last published, and a pinned clock hands nothing over', () => {
  const { dir, file } = sandbox({ segments: ['rotation'], rotation: { accounts: ['work', 'personal'], buckets: { five_hour: 95 } } });
  const store = justMoved();
  const out = execFileSync(process.execPath, [BIN, 'statusline'], {
    input: weeklyAt(1800000000, 10),
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', CC_ACCOUNT_CONFIG: file, CC_ACCOUNT_HOME: store },
  });
  assert.equal(out, '✓ on work');
  assert.ok(!existsSync(join(dir, 'rotation-state.json')));
  assert.ok(!existsSync(join(store, '.usage-tried')));
});

test('each session sees its own share of the burn, and the shares add up to 100%', () => {
  const { dir, file } = sandbox();
  const env = { ...process.env, NO_COLOR: '1', CC_ACCOUNT_CONFIG: file, CC_ACCOUNT_SEGMENTS: 'share' };
  const at = (id, now, cost) =>
    execFileSync(process.execPath, [BIN, 'statusline'], {
      input: JSON.stringify({ _now: now, session_id: id, cost: { total_cost_usd: cost } }),
      encoding: 'utf8',
      env,
    });

  const t0 = 1800000000;
  at('alpha', t0, 1);
  assert.equal(at('beta', t0, 5), '', 'alpha has spent nothing yet, so there is nothing to compare');
  at('alpha', t0 + 600, 4); // alpha: +3
  assert.equal(at('beta', t0 + 600, 6), 'Pool: 25%'); // beta: +1 of 4
  assert.equal(at('alpha', t0 + 600, 4), 'Pool: 75%');
  assert.ok(existsSync(join(dir, 'sessions', 'alpha.json')));
});

test('rotation switched off from the menu renders and decides nothing', () => {
  const { file } = sandbox({ segments: ['rotation'], rotation: { enabled: false, accounts: ['work', 'personal'], buckets: { five_hour: 95 } } });
  const out = execFileSync(process.execPath, [BIN, 'statusline'], {
    input: weeklyAt(1800000000, 10),
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', CC_ACCOUNT_CONFIG: file, CC_ACCOUNT_HOME: justMoved() },
  });
  assert.equal(out, '');
});

test('--demo leaves no history behind', () => {
  const { dir, file } = sandbox();
  execFileSync(process.execPath, [BIN, 'statusline', '--demo'], { encoding: 'utf8', env: { ...process.env, CC_ACCOUNT_CONFIG: file } });
  assert.ok(!existsSync(join(dir, 'burn-history.json')));
});

// A live payload carries no `_now`; only then may the CLI sweep the machine's real processes.
test('a live render on Windows schedules the stuck-copy sweep, a fixture never does', () => {
  const live = sandbox();
  const fixed = sandbox();
  const env = (file) => ({ ...process.env, NO_COLOR: '1', CC_ACCOUNT_CONFIG: file });
  execFileSync(process.execPath, [BIN, 'statusline'], { input: '{}', encoding: 'utf8', env: env(live.file) });
  execFileSync(process.execPath, [BIN, 'statusline'], { input: fixture('on-pace'), encoding: 'utf8', env: env(fixed.file) });
  assert.equal(existsSync(join(live.dir, 'reap-stamp.json')), process.platform === 'win32');
  assert.ok(!existsSync(join(fixed.dir, 'reap-stamp.json')));
});

test('reapStuck: false keeps the sweep off', () => {
  const { dir, file } = sandbox({ reapStuck: false });
  execFileSync(process.execPath, [BIN, 'statusline'], {
    input: '{}',
    encoding: 'utf8',
    env: { ...process.env, CC_ACCOUNT_CONFIG: file },
  });
  assert.ok(!existsSync(join(dir, 'reap-stamp.json')));
});

test('a broken config file is flagged on the line, not ignored silently', () => {
  assert.match(run([], fixture('on-pace'), { config: '{ not json' }), /\| ! config$/);
  assert.match(run([], fixture('on-pace'), { config: { segments: 'weekly' } }), /! config$/);
});

test('garbage on stdin exits cleanly', () => {
  assert.doesNotThrow(() => run([], '}{'));
});

test('empty stdin exits cleanly', () => {
  assert.doesNotThrow(() => run([], ''));
});
