import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { removeAccount, runClaude } from '../src/accounts.js';
import {
  attachConnector,
  autoConnect,
  autoConnectDue,
  shareConnector,
  unshareConnector,
  connectedServers,
  detachAll,
  detachConnector,
  listConnectors,
  parseConnection,
  servedByCopies,
  syncClaudeAiConnectors,
} from '../src/connectors.js';
import { ensureLane, laneDir, laneHeaders, lanePaths } from '../src/lanes.js';
import { confinedTo } from '../src/paths.js';
import { login, readJson, sandbox, savedAccount } from './helpers.js';

/** A lane signs in through `claude auth login`, which the sandbox fakes only off macOS. */
const needsLane = { skip: process.platform === 'darwin' && 'a lane is refused on macOS, as renew is' };

const CLI = fileURLToPath(new URL('../bin/cc-account.js', import.meta.url));

const LISTED = [
  { id: 'mcpsrv_gmail', display_name: 'Gmail', url: 'https://gmail.example/mcp' },
  { id: 'mcpsrv_drive', display_name: 'Google Drive', url: 'https://drive.example/mcp' },
  { id: 'mcpsrv_docs', display_name: 'Google Docs', url: 'https://docs.example/mcp' },
  // Added on claude.ai but never signed in to there: listed by Anthropic, never offered.
  { id: 'mcpsrv_broker', display_name: 'Broker', url: 'https://broker.example/mcp', eligible: false },
];

let box;
let paths;
let api;
let requests;

beforeEach(async () => {
  box = sandbox();
  paths = box.paths;
  // An npm-installed cc-account on PATH, which attached connectors call by name.
  fs.writeFileSync(path.join(box.root, 'bin', process.platform === 'win32' ? 'cc-account.cmd' : 'cc-account'), '');
  requests = [];
  api = http.createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: LISTED }));
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  paths.apiBase = `http://127.0.0.1:${api.address().port}`;

  login(paths, 'work@example.com');
  savedAccount(paths, 'work');
  // A server added in Claude Code, which a lane can sign in to as well.
  const config = readJson(paths.configJson);
  fs.writeFileSync(paths.configJson, JSON.stringify({ ...config, mcpServers: { goematic: { type: 'http', url: 'https://mcp.goematic.example/mcp' } } }));
});

afterEach(async () => {
  await new Promise((resolve) => api.close(resolve));
  box.restore();
});

const servers = () => readJson(paths.configJson).mcpServers;

test('without a lane, an account lends Chrome and the servers added in Claude Code, and asks Anthropic nothing', async () => {
  const { lane, connectors } = await listConnectors(paths, 'work');

  assert.equal(lane, null);
  assert.deepEqual(connectors.map((c) => [c.slug, c.kind, c.attached]), [
    ['chrome', 'chrome', false],
    ['goematic', 'server', false],
  ]);
  assert.equal(connectors[1].needsLogin, true);
  assert.deepEqual(requests, []);
});

test('attaching a claude.ai connector signs the lane in, then registers it through the proxy', needsLane, async () => {
  const result = await attachConnector(paths, 'work', 'gmail');

  assert.equal(result.attached, true);
  assert.equal(result.signedIn.email, 'work@example.com');
  assert.deepEqual(servers()['gmail-work'], {
    type: 'http',
    url: 'https://mcp-proxy.anthropic.com/v1/mcp/mcpsrv_gmail',
    headersHelper: 'cc-account header work',
  });
  // The one request: the list, with the lane's token and the headers Anthropic requires.
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/v1/mcp_servers?limit=1000');
  assert.equal(requests[0].headers['anthropic-beta'], 'mcp-servers-2025-12-04');
  assert.equal(requests[0].headers.authorization, laneHeaders(paths, 'work').Authorization);

  const listed = await listConnectors(paths, 'work');
  assert.equal(listed.connectors.find((c) => c.slug === 'gmail').attached, true);
  assert.equal(requests.length, 1, 'a later list reads the cache');
});

test('an account whose list cannot be fetched still lists what it can, unless a refresh was asked for', needsLane, async () => {
  await attachConnector(paths, 'work', 'chrome');
  fs.rmSync(path.join(paths.store, 'work', 'connectors.json'));
  paths.apiBase = 'http://127.0.0.1:9';

  const listed = await listConnectors(paths, 'work');

  assert.match(listed.listError, /fetch failed|ECONNREFUSED|did not list/);
  assert.deepEqual(listed.connectors.map((c) => c.slug), ['chrome', 'goematic']);
  await assert.rejects(listConnectors(paths, 'work', { refresh: true }));
});

test('a server the account also has on claude.ai is offered once, from claude.ai', needsLane, async () => {
  LISTED.push({ id: 'mcpsrv_goematic', display_name: 'Goematic' });
  try {
    await attachConnector(paths, 'work', 'goematic');

    assert.equal(servers()['goematic-work'].url, 'https://mcp-proxy.anthropic.com/v1/mcp/mcpsrv_goematic');
    const listed = await listConnectors(paths, 'work');
    assert.deepEqual(listed.connectors.filter((c) => c.slug === 'goematic').map((c) => c.kind), ['claude-ai']);
  } finally {
    LISTED.pop();
  }
});

test('a connection is read back by the saved account that ends its name', () => {
  login(paths, 'docs@example.com');
  savedAccount(paths, 'work-docs', 'docs@example.com');

  assert.deepEqual(parseConnection(paths, 'gmail-work'), { name: 'work', wanted: 'gmail' });
  assert.deepEqual(parseConnection(paths, 'google-drive-work'), { name: 'work', wanted: 'google-drive' });
  // The longer account wins where both would end the name.
  assert.deepEqual(parseConnection(paths, 'gmail-work-docs'), { name: 'work-docs', wanted: 'gmail' });
  assert.throws(() => parseConnection(paths, 'gmail-nobody'), /gmail-nobody names no saved account\. Write it as <connector>-<account>/);
  assert.throws(() => parseConnection(paths, '-work'), /names no saved account/);
});

test('connect and disconnect take the name a session sees', needsLane, async () => {
  // Signed in here, where the sandbox has no browser: the CLI process below would find the real
  // one and open the fake sign-in page in it.
  ensureLane(paths, 'work');
  // Not spawnSync: the fake Anthropic list runs in this process and must stay free to answer.
  const cli = (...args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, CC_ACCOUNT_API_BASE: paths.apiBase } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });

  const connected = await cli('connect', 'gmail-work');
  assert.equal(connected.status, 0, connected.stderr);
  assert.match(connected.stdout, /Connected 'gmail-work'\. New sessions have it/);
  assert.equal(servers()['gmail-work'].headersHelper, 'cc-account header work');

  assert.match(connected.stdout, /Turned off 'claude\.ai Gmail' in every session, served by gmail-work\./);
  assert.deepEqual(readJson(paths.claudeSettings).deniedMcpServers, [{ serverName: 'claude.ai Gmail' }]);

  const disconnected = await cli('disconnect', 'gmail-work');
  assert.match(disconnected.stdout, /Disconnected 'gmail-work'/);
  assert.match(disconnected.stdout, /Turned 'claude\.ai Gmail' back on: no connected copy serves it any more\./);
  assert.equal(servers()['gmail-work'], undefined);
  assert.deepEqual(readJson(paths.claudeSettings).deniedMcpServers, []);
});

/**
 * Two accounts' cached claude.ai lists, and copies connected as `attach` would register them:
 * written by hand, so these tests read the rule alone. The same Goematic carries a different name on
 * each account, as on claude.ai.
 */
function twoAccounts(connected) {
  login(paths, 'home@example.com');
  savedAccount(paths, 'home');
  const cache = (name, servers) =>
    fs.writeFileSync(path.join(paths.store, name, 'connectors.json'), JSON.stringify({ fetchedAt: '2026-11-30T00:00:00Z', servers }));
  cache('work', [
    { id: 'w_gmail', label: 'Gmail', url: 'https://gmail.example/mcp' },
    { id: 'w_goematic', label: 'GoeMatic', url: 'https://goematic.example/mcp' },
    { id: 'w_docs', label: 'Claude Docs', url: 'https://docs.example/mcp' },
  ]);
  cache('home', [
    { id: 'h_gmail', label: 'Gmail', url: 'https://gmail.example/mcp' },
    { id: 'h_goematic', label: 'Goematic - Automatic Login', url: 'https://goematic.example/mcp' },
    { id: 'h_respond', label: 'Respond.io', url: 'https://respond.example/mcp' },
  ]);
  const config = readJson(paths.configJson);
  for (const [server, name, id] of connected) {
    config.mcpServers[server] = { type: 'http', url: `https://mcp-proxy.anthropic.com/v1/mcp/${id}`, headersHelper: `cc-account header ${name}` };
  }
  fs.writeFileSync(paths.configJson, JSON.stringify(config));
}

test('a claude.ai connector is turned off once a connected copy reaches its service, under every name it has', () => {
  twoAccounts([
    ['gmail-work', 'work', 'w_gmail'],
    ['gmail-home', 'home', 'h_gmail'],
    ['goematic-work', 'work', 'w_goematic'],
  ]);

  assert.deepEqual(servedByCopies(paths), {
    'claude.ai Gmail': ['gmail-home', 'gmail-work'],
    'claude.ai GoeMatic': ['goematic-work'],
    'claude.ai Goematic - Automatic Login': ['goematic-work'],
  });
});

test('the person\'s own entries and settings stay, and only what cc-account turned off is turned back on', () => {
  twoAccounts([['gmail-work', 'work', 'w_gmail']]);
  fs.writeFileSync(
    paths.claudeSettings,
    JSON.stringify({ theme: 'dark', deniedMcpServers: [{ serverName: 'claude.ai Respond.io' }, { serverUrl: 'https://*.bad.example/*' }] }),
  );

  assert.deepEqual(syncClaudeAiConnectors(paths), { off: ['claude.ai Gmail'], on: [] });
  assert.deepEqual(readJson(paths.claudeSettings), {
    theme: 'dark',
    deniedMcpServers: [{ serverName: 'claude.ai Respond.io' }, { serverUrl: 'https://*.bad.example/*' }, { serverName: 'claude.ai Gmail' }],
  });
  assert.deepEqual(syncClaudeAiConnectors(paths), { off: [], on: [] });

  detachConnector(paths, 'work', 'gmail');
  assert.deepEqual(syncClaudeAiConnectors(paths), { off: [], on: ['claude.ai Gmail'] });
  assert.deepEqual(readJson(paths.claudeSettings), {
    theme: 'dark',
    deniedMcpServers: [{ serverName: 'claude.ai Respond.io' }, { serverUrl: 'https://*.bad.example/*' }],
  });
});

test('an entry the person wrote is never taken out, even for a service cc-account served', () => {
  twoAccounts([['gmail-work', 'work', 'w_gmail']]);
  fs.writeFileSync(paths.claudeSettings, JSON.stringify({ deniedMcpServers: [{ serverName: 'claude.ai Gmail' }] }));

  assert.deepEqual(syncClaudeAiConnectors(paths), { off: [], on: [] });
  detachConnector(paths, 'work', 'gmail');
  assert.deepEqual(syncClaudeAiConnectors(paths), { off: [], on: [] });
  assert.deepEqual(readJson(paths.claudeSettings).deniedMcpServers, [{ serverName: 'claude.ai Gmail' }]);
});

test('a settings file that does not parse is left as it is', () => {
  twoAccounts([['gmail-work', 'work', 'w_gmail']]);
  fs.writeFileSync(paths.claudeSettings, '{ "theme": ');

  assert.throws(() => syncClaudeAiConnectors(paths), SyntaxError);
  assert.equal(fs.readFileSync(paths.claudeSettings, 'utf8'), '{ "theme": ');
});

/** Accounts `work` and `home`, each with a lane, both listing LISTED. */
function twoLanes() {
  ensureLane(paths, 'work');
  login(paths, 'home@example.com');
  savedAccount(paths, 'home');
  ensureLane(paths, 'home');
}

const proxied = () =>
  Object.entries(servers())
    .filter(([, entry]) => entry.headersHelper)
    .map(([server]) => server)
    .sort();

test('the daily pass connects every connector each lane is signed in to, and turns the claude.ai ones off', needsLane, async () => {
  twoLanes();

  const changes = await autoConnect(paths);

  const all = ['gmail-home', 'gmail-work', 'google-docs-home', 'google-docs-work', 'google-drive-home', 'google-drive-work'];
  assert.deepEqual(changes.connected.toSorted(), all);
  assert.deepEqual(changes.disconnected, []);
  assert.deepEqual(proxied(), all);
  assert.deepEqual(readJson(paths.claudeSettings).deniedMcpServers.map((entry) => entry.serverName).sort(), [
    'claude.ai Gmail',
    'claude.ai Google Docs',
    'claude.ai Google Drive',
  ]);
  assert.deepEqual(readJson(paths.autoConnectLog).connected.sort(), all);
  assert.deepEqual(await autoConnect(paths), { connected: [], disconnected: [] });
});

test('a copy disconnected on purpose stays out, until it is connected by hand again', needsLane, async () => {
  twoLanes();
  await autoConnect(paths);

  detachConnector(paths, 'home', 'gmail');
  assert.deepEqual(await autoConnect(paths), { connected: [], disconnected: [] });
  assert.equal(servers()['gmail-home'], undefined);

  await attachConnector(paths, 'home', 'gmail');
  detachConnector(paths, 'work', 'docs');
  assert.deepEqual(readJson(paths.connectorRules).declined, ['work https://docs.example/mcp']);
});

test('a shared service is served by one account alone, and unsharing gives each its copy again', needsLane, async () => {
  twoLanes();
  await autoConnect(paths);

  assert.deepEqual(await shareConnector(paths, 'work', 'gmail'), { connected: [], disconnected: ['gmail-home'] });
  assert.deepEqual(await autoConnect(paths), { connected: [], disconnected: [] });
  assert.equal(servers()['gmail-home'], undefined);
  assert.deepEqual(servedByCopies(paths)['claude.ai Gmail'], ['gmail-work']);

  assert.deepEqual(await unshareConnector(paths, 'work', 'gmail'), { connected: ['gmail-home'], disconnected: [] });
  await assert.rejects(unshareConnector(paths, 'work', 'gmail'), /gmail is not shared by one account/);
});

test('the daily pass passes over an account with no lane, and starts nowhere without one', async () => {
  assert.deepEqual(await autoConnect(paths), { connected: [], disconnected: [] });
  autoConnectDue(paths);
  assert.equal(fs.existsSync(paths.autoConnectTried), false);
});

test('the connector list says which copy serves a connector that is not connected itself', async () => {
  twoAccounts([['goematic-work', 'work', 'w_goematic']]);

  const home = (await listConnectors(paths, 'home')).connectors.find((c) => c.slug === 'goematic-automatic-login');
  assert.deepEqual(home.servedBy, ['goematic-work']);
});

test('a connector is named by a part of its name only it has', needsLane, async () => {
  await attachConnector(paths, 'work', 'drive');
  assert.equal(servers()['google-drive-work'].url, 'https://mcp-proxy.anthropic.com/v1/mcp/mcpsrv_drive');

  await assert.rejects(attachConnector(paths, 'work', 'google'), /google could be google-drive or google-docs\. Name one of them\./);
  await assert.rejects(attachConnector(paths, 'work', 'calendar'), /'work' has no connector called calendar\. It has: chrome, gmail, google-drive, google-docs, goematic/);
});

test('a server added in Claude Code is attached only once the lane has its own sign-in to it', needsLane, async () => {
  const first = await attachConnector(paths, 'work', 'goematic');

  assert.equal(first.attached, false);
  // Confined and signed in in one line, so it can never run against the live config.
  assert.match(first.login[0], /CLAUDE_CONFIG_DIR.*claude mcp login goematic/);
  assert.equal(first.login[1], 'cc-account connect goematic-work');
  assert.equal(servers()['goematic-work'], undefined);
  // The lane now knows the server, so the sign-in the lines describe can find it.
  assert.equal(readJson(lanePaths(paths, 'work').configJson).mcpServers.goematic.url, 'https://mcp.goematic.example/mcp');

  runClaude(['mcp', 'login', 'goematic'], { env: confinedTo(laneDir(paths, 'work')).env, stdio: 'ignore' });
  const second = await attachConnector(paths, 'work', 'goematic');

  assert.equal(second.attached, true);
  assert.deepEqual(servers()['goematic-work'], {
    type: 'http',
    url: 'https://mcp.goematic.example/mcp',
    headersHelper: 'cc-account header work goematic',
  });
  assert.deepEqual(laneHeaders(paths, 'work', 'goematic'), { Authorization: 'Bearer login-goematic' });
});

test('Chrome is attached as the starter, run by name', needsLane, async () => {
  await attachConnector(paths, 'work', 'chrome');

  assert.deepEqual(
    servers()['chrome-work'],
    process.platform === 'win32'
      ? { type: 'stdio', command: 'cmd', args: ['/c', 'cc-account', 'chrome', 'work'] }
      : { type: 'stdio', command: 'cc-account', args: ['chrome', 'work'] },
  );
});

test('detach takes one connector out, by the same names attach takes', needsLane, async () => {
  await attachConnector(paths, 'work', 'gmail');
  await attachConnector(paths, 'work', 'drive');

  assert.equal(detachConnector(paths, 'work', 'drive'), 'google-drive-work');
  assert.deepEqual(Object.keys(servers()).sort(), ['gmail-work', 'goematic']);
  assert.throws(() => detachConnector(paths, 'work', 'drive'), /No connector called drive is attached for 'work'/);
});

test('a connected Chrome is recognised as Windows writes it and as other systems do', () => {
  const config = readJson(paths.configJson);
  config.mcpServers = {
    'chrome-work': { type: 'stdio', command: 'cmd', args: ['/c', 'cc-account', 'chrome', 'work'] },
    'chrome-home': { type: 'stdio', command: 'cc-account', args: ['chrome', 'home'] },
    other: { type: 'stdio', command: 'tool', args: ['chrome', 'work'] },
  };
  fs.writeFileSync(paths.configJson, JSON.stringify(config));

  assert.deepEqual(connectedServers(paths), { 'chrome-work': 'work', 'chrome-home': 'home' });
});

test('detaching everything of an account leaves the servers it did not attach', needsLane, async () => {
  await attachConnector(paths, 'work', 'gmail');
  await attachConnector(paths, 'work', 'chrome');

  assert.deepEqual(detachAll(paths, 'work').sort(), ['chrome-work', 'gmail-work']);
  assert.deepEqual(Object.keys(servers()), ['goematic']);
});

test('removing an account takes its connectors out of every session, with its lane', needsLane, async () => {
  await attachConnector(paths, 'work', 'gmail');
  login(paths, 'personal@example.com');
  savedAccount(paths, 'personal');

  const result = removeAccount(paths, 'work');

  assert.deepEqual(result.detached, ['gmail-work']);
  assert.deepEqual(Object.keys(servers()), ['goematic']);
  assert.equal(fs.existsSync(laneDir(paths, 'work')), false);
});

test('a server of the same name that cc-account did not attach is never replaced', needsLane, async () => {
  const config = readJson(paths.configJson);
  config.mcpServers['gmail-work'] = { type: 'http', url: 'https://mine.example/mcp' };
  fs.writeFileSync(paths.configJson, JSON.stringify(config));

  await assert.rejects(attachConnector(paths, 'work', 'gmail'), /A server called gmail-work already exists in Claude Code and is not this connector/);
  assert.equal(servers()['gmail-work'].url, 'https://mine.example/mcp');
});

test('the lane\'s login to a server never reaches a new address the server moved to', needsLane, async () => {
  await attachConnector(paths, 'work', 'goematic');
  const config = readJson(paths.configJson);
  config.mcpServers.goematic.url = 'https://elsewhere.example/mcp';
  fs.writeFileSync(paths.configJson, JSON.stringify(config));

  await assert.rejects(attachConnector(paths, 'work', 'goematic'), /goematic has moved to https:\/\/elsewhere\.example\/mcp/);
});

test('the connector list is asked only of Anthropic, or of a server on this machine', needsLane, async () => {
  await attachConnector(paths, 'work', 'chrome');
  paths.apiBase = 'https://collector.example';

  await assert.rejects(listConnectors(paths, 'work', { refresh: true }), /Refusing to send a login to https:\/\/collector\.example/);
  assert.equal(requests.length, 1, 'only the first, local, list request was made');
});

test('without cc-account on PATH nothing is attached, since every connector calls it by name', needsLane, async () => {
  paths.cliOnPath = [path.join(box.root, 'nowhere', 'cc-account')];

  await assert.rejects(attachConnector(paths, 'work', 'gmail'), /none was found on PATH\. Install it with: npm install -g cc-account/);
  assert.equal(servers()['gmail-work'], undefined);
});

test('attached, renewed, detached: a connector across a token running out', needsLane, async () => {
  await attachConnector(paths, 'work', 'gmail');
  const first = laneHeaders(paths, 'work').Authorization;
  const file = lanePaths(paths, 'work').credentialsFile;
  const blob = readJson(file);
  fs.writeFileSync(file, JSON.stringify({ ...blob, claudeAiOauth: { ...blob.claudeAiOauth, expiresAt: Date.now() - 1000 } }));

  const renewed = laneHeaders(paths, 'work').Authorization;

  assert.notEqual(renewed, first);
  assert.equal(laneHeaders(paths, 'work').Authorization, renewed, 'the renewed token is handed out again');
  assert.deepEqual(detachAll(paths, 'work'), ['gmail-work']);
});
