import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';

import { adoptPace } from '../src/adoptPace.js';
import { resolvePaths } from '../src/paths.js';

let home;
let paths;
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const read = (file) => fs.readFileSync(file, 'utf8');

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-account-adopt-'));
  paths = resolvePaths({}, home);
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

test('cc-pace\'s settings and history are copied once, and its own files stay', () => {
  write(path.join(paths.paceDir, 'config.json'), '{"warn":1}');
  write(path.join(paths.paceDir, 'rotation-state.json'), '{"phase":"idle"}');
  write(path.join(paths.paceDir, 'sessions', 'a.json'), '[]');
  write(path.join(paths.paceDir, 'reap-stamp.json'), '{}');
  assert.equal(adoptPace(paths), true);
  assert.equal(read(paths.lineConfig), '{"warn":1}');
  assert.equal(read(paths.lineState), '{"phase":"idle"}');
  assert.deepEqual(fs.readdirSync(path.dirname(paths.lineConfig)).sort(), ['config.json', 'rotation-state.json', 'sessions']);
  assert.equal(read(path.join(paths.paceDir, 'config.json')), '{"warn":1}');

  write(path.join(paths.paceDir, 'config.json'), '{"warn":2}');
  assert.equal(adoptPace(paths), false, 'from then on the two are separate');
  assert.equal(read(paths.lineConfig), '{"warn":1}');
});

test('the first status line drawn already follows the copied settings', () => {
  write(path.join(home, 'cc-pace', 'config.json'), '{"segments":["cache"]}');
  const env = { ...process.env, XDG_CONFIG_HOME: home, NO_COLOR: '1', CLAUDE_CONFIG_DIR: home };
  for (const name of ['CC_ACCOUNT_CONFIG', 'CC_PACE_CONFIG']) delete env[name];
  const bin = fileURLToPath(new URL('../bin/cc-account.js', import.meta.url));
  const input = JSON.stringify({ _now: 1_800_000_000, context_window: { used_percentage: 40 }, rate_limits: { seven_day: { used_percentage: 9 } } });
  assert.equal(execFileSync(process.execPath, [bin, 'statusline'], { input, env, encoding: 'utf8' }), 'Cache: 40%');
  assert.equal(read(path.join(home, 'cc-account', 'config.json')), '{"segments":["cache"]}');
});

test('with no cc-pace settings, or a settings file chosen by hand, nothing is written', () => {
  assert.equal(adoptPace(paths), false);
  assert.equal(fs.existsSync(path.dirname(paths.lineConfig)), false);
  write(path.join(paths.paceDir, 'config.json'), '{}');
  const chosen = resolvePaths({ CC_ACCOUNT_CONFIG: path.join(home, 'mine', 'config.json') }, home);
  assert.equal(adoptPace(chosen), false);
  assert.equal(fs.existsSync(path.join(home, 'mine')), false);
});
