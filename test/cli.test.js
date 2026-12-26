import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';

import { saveAccount } from '../src/accounts.js';
import { statePath } from '../src/rotationState.js';
import { expiringIn, login, sandbox } from './helpers.js';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cc-account.js');
const DAY_MS = 24 * 60 * 60 * 1000;

// Snapshots are written through the credential backend, which on macOS is the Keychain.
const needsFileBackend = {
  skip:
    process.platform === 'darwin' &&
    'the credential backend is the Keychain on macOS; the sandbox cannot replace it',
};

let box;

beforeEach(() => {
  box = sandbox();
});

afterEach(() => {
  box.restore();
});

// Piped, not a terminal: the CLI must warn without prompting.
const run = (...args) => execFileSync(process.execPath, [bin, ...args], { encoding: 'utf8' });

/** Claude Code's user-scope servers as cc-account connects them, beside one of the user's own. */
function connectServers() {
  const config = JSON.parse(fs.readFileSync(box.paths.configJson, 'utf8'));
  config.mcpServers = {
    'chrome-work': { type: 'stdio', command: 'cmd', args: ['/c', 'cc-account', 'chrome', 'work'] },
    'gmail-personal': { type: 'http', url: 'https://proxy.example/x', headersHelper: 'cc-account header personal' },
    mine: { type: 'http', url: 'https://mine.example/mcp' },
  };
  fs.writeFileSync(box.paths.configJson, JSON.stringify(config));
}

test('the forecast names the speed of all accounts together, and the one of the account in use only without it', () => {
  const at = Math.floor(Date.now() / 1000);
  const text = (forecast) => {
    fs.mkdirSync(path.dirname(box.paths.outlook), { recursive: true });
    const published = { at, sustainable: 3, runsOutAt: at + 86400, resumesAt: at + 2 * 86400, ...forecast };
    fs.writeFileSync(box.paths.outlook, JSON.stringify({ ranking: { at, accounts: [] }, forecast: published }));
    return JSON.parse(run('check', '--json')).forecast.text;
  };

  const measured = text({ burn: 1.01, rate: 3.6, allowed: 3.5 });
  assert.match(measured, /^All accounts together: 3\.6% of an account per hour of work; 3\.5% lasts\. At this pace every account runs out /);
  assert.doesNotMatch(measured, /1\.01/);
  assert.match(text({ burn: 1.01, rate: null, allowed: null }), /^Burning 1\.01x; 3 accounts sustain 3\.0x\. At this pace/);
  assert.equal(text({ burn: null, rate: null, allowed: null }), '3 accounts in rotation; the current burn is not measured yet.');
});

const hookRun =(input, ...args) => execFileSync(process.execPath, [bin, ...args], { encoding: 'utf8', input });

test('a starting session is told its connectors, and to browse through chrome-<account>', needsFileBackend, () => {
  login(box.paths, 'work@example.com');
  assert.equal(hookRun('{}', 'connectors', '--hook'), '', 'silent with none connected');

  connectServers();
  const output = JSON.parse(hookRun('{}', 'connectors', '--hook'));

  assert.equal(output.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(output.hookSpecificOutput.additionalContext, /: chrome-work, gmail-personal\./);
  assert.match(output.hookSpecificOutput.additionalContext, /use the chrome-work tools \(mcp__chrome-work__\*\), not claude-in-chrome/);
  assert.doesNotMatch(output.hookSpecificOutput.additionalContext, /mine/);
});

test('a call to the built-in Claude in Chrome is sent to the same tool on chrome-<account>', needsFileBackend, () => {
  login(box.paths, 'work@example.com');
  const call = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'mcp__claude-in-chrome__navigate' });
  assert.equal(hookRun(call, 'connectors', '--redirect'), '', 'let through with no chrome connector');

  connectServers();
  const output = JSON.parse(hookRun(call, 'connectors', '--redirect'));

  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /^Use mcp__chrome-work__navigate instead/);
});

test('check --hook is silent while no login is close to expiry', needsFileBackend, () => {
  login(box.paths, 'work@example.com', expiringIn(20 * DAY_MS));
  saveAccount(box.paths, 'work');

  assert.equal(run('check', '--hook'), '');
});

test('check --hook tells the user, and tells Claude how to renew', needsFileBackend, () => {
  login(box.paths, 'work@example.com', expiringIn(20 * DAY_MS));
  saveAccount(box.paths, 'work');
  login(box.paths, 'personal@example.com', expiringIn(2 * DAY_MS - 60_000));
  saveAccount(box.paths, 'personal');

  const output = JSON.parse(run('check', '--hook'));

  assert.equal(
    output.systemMessage,
    "cc-account: 'personal' login expires in 2d. Renew: cc-account renew personal",
  );
  assert.equal(output.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(output.hookSpecificOutput.additionalContext, /expire soon: personal\./);
  assert.match(output.hookSpecificOutput.additionalContext, /with the AskUserQuestion tool/);
  assert.match(output.hookSpecificOutput.additionalContext, /renew <name>` \(for a lane, `node "[^"]+" lane <name>`\) with a 10-minute timeout/);
});

test('status shows what was last read of each account, and whether rotation would use it', needsFileBackend, () => {
  login(box.paths, 'work@example.com', expiringIn(20 * DAY_MS));
  saveAccount(box.paths, 'work');
  login(box.paths, 'personal@example.com', expiringIn(20 * DAY_MS));
  saveAccount(box.paths, 'personal');
  login(box.paths, 'spare@example.com', expiringIn(20 * DAY_MS));
  saveAccount(box.paths, 'spare');
  fs.writeFileSync(statePath(box.paths), JSON.stringify({ active: 'work' }));

  const now = Math.floor(Date.now() / 1000);
  const FUTURE = 4102444800; // Fri 1 Jan 2100 00:00 UTC
  const PAST = 1700000000; // Tue 14 Nov 2023 22:13 UTC
  fs.mkdirSync(path.dirname(box.paths.lineState), { recursive: true });
  fs.writeFileSync(
    box.paths.lineState,
    JSON.stringify({
      seen: {
        work: { at: now - 3 * 3600, buckets: { five_hour: { used: 40.4, resets: PAST }, seven_day: { used: 97, resets: FUTURE } } },
        personal: { at: now - 2 * 86400, buckets: { seven_day: { used: 95, resets: PAST } } },
      },
    }),
  );
  fs.writeFileSync(box.paths.lineConfig, JSON.stringify({ rotation: { accounts: ['work', 'personal'], buckets: { seven_day: 95 } } }));

  const output = execFileSync(process.execPath, [bin, 'status'], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });
  // Directory order is the filesystem's, so compare the lines as a set.
  assert.deepEqual(output.trimEnd().split(/\r?\n/).sort(), [
    '  personal  weekly 0%, full again since Tue 14 Nov 22:13  (read 2d ago)  usable',
    '  spare     no reading yet',
    '* work      5-hour 0%, full again since Tue 14 Nov 22:13; weekly 97%, resets Fri 1 Jan 00:00  (read 3h ago)  spent',
  ].sort());
});

test('list and status work with settings that do not parse', needsFileBackend, () => {
  login(box.paths, 'work@example.com', expiringIn(20 * DAY_MS));
  saveAccount(box.paths, 'work');
  fs.mkdirSync(path.dirname(box.paths.lineConfig), { recursive: true });
  fs.writeFileSync(box.paths.lineConfig, '{ torn');
  assert.match(run('list'), /work@example.com/);
  assert.match(run('status'), /work/);
});

test('list shows each expiry and warns without prompting when piped', needsFileBackend, () => {
  login(box.paths, 'work@example.com', expiringIn(12 * DAY_MS - 60_000));
  saveAccount(box.paths, 'work');
  login(box.paths, 'personal@example.com', expiringIn(-DAY_MS));
  saveAccount(box.paths, 'personal');

  // Directory order is the filesystem's, so compare the lines as a set.
  const lines = run('list').trimEnd().split(/\r?\n/).sort();

  assert.deepEqual(lines, [
    "! 'personal' login expired. Renew: cc-account renew personal",
    '  work      work@example.com  [max]  login expires in 12d',
    '* personal  personal@example.com  [max]  login expired',
  ].sort());
});
