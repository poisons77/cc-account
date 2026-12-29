import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';

import { syncBuiltInChrome } from '../src/connectors.js';
import { setUp, STATUS_LINE } from '../src/setup.js';
import { installShim, login, readFile, readJson, sandbox } from './helpers.js';
import { connect } from './mcpClient.js';

const fakeAgent = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-mcp-agent.js');
const COMMAND = process.platform === 'win32' ? 'cmd /c cc-account mcp' : 'cc-account mcp';
const DENIED = 'mcp__claude-in-chrome';
const CHROME = { type: 'stdio', command: 'cc-account', args: ['chrome', 'work'] };

let box;
let paths;

const servers = () => readJson(paths.configJson).mcpServers ?? {};
const settings = () => readJson(paths.claudeSettings);
const addServers = (added) => fs.writeFileSync(paths.configJson, JSON.stringify({ ...readJson(paths.configJson), mcpServers: added }));

/** Codex or Antigravity as used on this computer: its folder, and its program on PATH. */
function installAgent(folder, program) {
  fs.mkdirSync(folder, { recursive: true });
  installShim(box.binDir, program, fakeAgent);
}

beforeEach(() => {
  box = sandbox();
  installShim(box.binDir, 'cc-account', fakeAgent);
  const file = path.join(box.binDir, process.platform === 'win32' ? 'cc-account.cmd' : 'cc-account');
  paths = { ...box.paths, cliOnPath: [file] };
  login(paths, 'work@example.com');
});

afterEach(() => {
  delete process.env.FAKE_AGENT_REFUSES;
  box.restore();
});

test('every agent on the computer is connected through its own program, and running it again changes nothing', () => {
  installAgent(paths.codexHome, 'codex');
  installAgent(paths.antigravity, 'agy');
  const { agents, statusLine } = setUp(paths);
  assert.deepEqual(agents.map(({ name, done, problem }) => [name, done, problem]), [['Claude Code', true, null], ['Codex', true, null], ['Antigravity', true, null]]);
  assert.equal([servers()['cc-account'].command, ...servers()['cc-account'].args].join(' '), COMMAND);
  assert.equal(readFile(path.join(paths.codexHome, 'calls')), `mcp add cc-account -- ${COMMAND}\n`);
  assert.equal(readFile(path.join(paths.antigravity, 'calls')), `mcp add cc-account ${COMMAND}\n`);
  assert.equal(statusLine, 'added');
  assert.deepEqual(settings(), { statusLine: STATUS_LINE });

  const before = [readFile(paths.configJson), readFile(paths.claudeSettings)];
  assert.equal(setUp(paths).statusLine, 'ours');
  assert.deepEqual([readFile(paths.configJson), readFile(paths.claudeSettings)], before);
});

test('an agent that is not here is passed over, one that refuses is named, and the others go on', () => {
  installAgent(paths.codexHome, 'codex');
  process.env.FAKE_AGENT_REFUSES = '1';
  const [claude, codex, antigravity] = setUp(paths).agents;
  assert.equal(claude.done, true);
  assert.deepEqual([codex.found, codex.done], [true, false]);
  assert.match(codex.problem, /Codex refused it/);
  assert.deepEqual([antigravity.found, antigravity.done, antigravity.problem], [false, false, null]);
});

test('without cc-account on PATH nothing is connected, since the agents start it by name', () => {
  assert.throws(() => setUp({ ...paths, cliOnPath: [] }), /npm install -g cc-account/);
  assert.deepEqual(servers(), {});
});

test("the person's own status line and settings stay, and a settings file that cannot be read is not written", () => {
  const own = { statusLine: { type: 'command', command: 'mine' }, permissions: { allow: ['Read'], deny: ['WebFetch'] } };
  fs.writeFileSync(paths.claudeSettings, JSON.stringify(own));
  assert.equal(setUp(paths).statusLine, 'kept');
  assert.deepEqual(settings(), own);

  fs.writeFileSync(paths.claudeSettings, '{ broken');
  const [claude] = setUp(paths).agents;
  assert.equal(claude.done, false);
  assert.equal(readFile(paths.claudeSettings), '{ broken');
});

test("Claude Code's own Chrome tools are hidden while a chrome connector is connected, and come back after it", () => {
  fs.writeFileSync(paths.claudeSettings, JSON.stringify({ permissions: { deny: ['WebFetch'] } }));
  assert.equal(setUp(paths).chrome, null);
  assert.deepEqual(settings().permissions.deny, ['WebFetch']);

  addServers({ ...servers(), 'chrome-work': CHROME });
  syncBuiltInChrome(paths);
  assert.deepEqual(settings().permissions.deny, ['WebFetch', DENIED], 'connected after setup');
  assert.equal(setUp(paths).chrome, 'chrome-work');
  assert.deepEqual(settings().permissions.deny, ['WebFetch', DENIED]);

  addServers({});
  syncBuiltInChrome(paths);
  assert.deepEqual(settings().permissions.deny, ['WebFetch']);
});

test('without setup, or with an entry of their own, the Chrome tools are left to the person', () => {
  addServers({ 'chrome-work': CHROME });
  fs.writeFileSync(paths.claudeSettings, '{}');
  syncBuiltInChrome(paths);
  assert.deepEqual(settings(), {});

  fs.writeFileSync(paths.claudeSettings, JSON.stringify({ permissions: { deny: [DENIED] } }));
  setUp(paths);
  setUp(paths, { remove: true });
  assert.deepEqual(settings().permissions.deny, [DENIED]);
});

test('--remove takes out what setup put in, and nothing else', () => {
  installAgent(paths.codexHome, 'codex');
  addServers({ 'chrome-work': CHROME });
  fs.writeFileSync(paths.claudeSettings, JSON.stringify({ theme: 'dark' }));
  setUp(paths);
  assert.deepEqual(settings().permissions.deny, [DENIED]);
  setUp(paths, { remove: true });
  assert.deepEqual(Object.keys(servers()), ['chrome-work']);
  assert.deepEqual(settings(), { theme: 'dark', permissions: { deny: [] } });
  assert.match(readFile(path.join(paths.codexHome, 'calls')), /mcp remove cc-account\n$/);
});

test('over MCP Claude Code is told its connectors, and another agent, which has none of them, is not', async () => {
  addServers({ 'chrome-work': CHROME });
  const client = connect(paths);
  const instructions = async (name) => (await client.call('initialize', { clientInfo: { name } })).result.instructions;
  assert.match(await instructions('claude-code'), /use the chrome-work tools/);
  assert.doesNotMatch(await instructions('codex-mcp-client'), /chrome-work/);
  await client.close();
});
