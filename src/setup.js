import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { runClaude } from './accounts.js';
import { addUserServer, connectedChrome, removeUserServer, syncBuiltInChrome, userServers } from './connectors.js';
import { readJsonIfPresent, writeJsonAtomic } from './jsonFile.js';

/**
 * `cc-account setup`: connects cc-account to every agent on this computer over MCP, each through its own
 * program, and gives Claude Code the status line. Run again at any time: what is there already is left.
 */
export const SERVER = 'cc-account';
// cmd resolves the npm `cc-account.cmd` shim on Windows; a direct spawn cannot run it.
const COMMAND = process.platform === 'win32' ? ['cmd', '/c', 'cc-account', 'mcp'] : ['cc-account', 'mcp'];
export const STATUS_LINE = { type: 'command', command: 'cc-account statusline', refreshInterval: 60 };
const WITHIN_MS = 30 * 1000;

/** Run another agent's program in its own folder; its words, or null when it is missing or refuses. */
function runAgent(line, folder) {
  // Only fixed words are ever in `line`. The shell finds the .cmd npm installs on Windows.
  const { status, stdout, stderr } = spawnSync(line, { shell: true, cwd: folder, encoding: 'utf8', timeout: WITHIN_MS, windowsHide: true });
  return status === 0 ? `${stdout}${stderr}` : null;
}

const byCommand = (program, separator) => ({
  here: (folder) => fs.existsSync(folder) && runAgent(`${program} --version`, folder) !== null,
  connect: (folder) => runAgent(`${program} mcp add ${SERVER} ${separator}${COMMAND.join(' ')}`, folder) !== null,
  // Removing one that is not there is no failure.
  disconnect: (folder) => runAgent(`${program} mcp remove ${SERVER}`, folder) !== null,
});

const OTHERS = [
  { name: 'Codex', folder: (paths) => paths.codexHome, ...byCommand('codex', '-- ') },
  { name: 'Antigravity', folder: (paths) => paths.antigravity, ...byCommand('agy', '') },
];

const claudeHere = () => runClaude(['--version'], { stdio: 'ignore' }).status === 0;

function connectClaude(paths) {
  const [command, ...args] = COMMAND;
  const entry = { type: 'stdio', command, args };
  const existing = userServers(paths)[SERVER];
  // Claude Code adds keys of its own, such as an empty `env`.
  if (existing && existing.command === command && isDeepStrictEqual(existing.args, args)) return;
  if (existing) removeUserServer(SERVER);
  addUserServer(SERVER, entry);
}

/** Give Claude Code the status line where it has none. `kept` when the person has another one. */
function addStatusLine(paths) {
  const settings = readJsonIfPresent(paths.claudeSettings, {});
  if (settings.statusLine) return settings.statusLine.command === STATUS_LINE.command ? 'ours' : 'kept';
  writeJsonAtomic(paths.claudeSettings, { ...settings, statusLine: STATUS_LINE });
  return 'added';
}

function removeStatusLine(paths) {
  const { statusLine, ...settings } = readJsonIfPresent(paths.claudeSettings, {});
  if (statusLine?.command === STATUS_LINE.command) writeJsonAtomic(paths.claudeSettings, settings);
}

/**
 * Connect every agent found, or with `remove` take cc-account out of each again. Returns
 * `{ agents: [{ name, found, done, problem }], statusLine, chrome }`: `statusLine` is `added`, `ours` or `kept`, and
 * `chrome` the connector used instead of Claude Code's own Chrome tools, null without one.
 */
export function setUp(paths, { remove = false } = {}) {
  if (!remove && !paths.cliOnPath.some((file) => fs.existsSync(file))) {
    throw new Error('Agents start cc-account by name, and none was found on PATH. Install it with: npm install -g cc-account');
  }
  const result = { agents: [], statusLine: null, chrome: null };
  const attempt = (name, found, act) => {
    const agent = { name, found, done: false, problem: null };
    result.agents.push(agent);
    if (!found) return;
    try {
      act();
      agent.done = true;
    } catch (error) {
      agent.problem = error.message;
    }
  };

  attempt('Claude Code', claudeHere(), () => {
    if (remove) {
      if (userServers(paths)[SERVER]) removeUserServer(SERVER);
      removeStatusLine(paths);
      syncBuiltInChrome(paths, { hide: false });
      return;
    }
    connectClaude(paths);
    result.statusLine = addStatusLine(paths);
    syncBuiltInChrome(paths, { hide: true });
    [result.chrome = null] = connectedChrome(paths);
  });
  for (const { name, folder, here, connect, disconnect } of OTHERS) {
    const dir = folder(paths);
    attempt(name, here(dir), () => {
      if (!(remove ? disconnect : connect)(dir)) throw new Error(`${name} refused it. Open ${name} once, then run cc-account setup again.`);
    });
  }
  return result;
}
