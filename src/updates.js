import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { readJson, readJsonOr, writeJsonAtomic } from './jsonFile.js';
import { parseLine } from './jsonLines.js';
import { takeLock } from './lock.js';
import { CLI } from './wake.js';

/**
 * New versions of the npm install, the copy every agent starts. npm says which there are and installs
 * them; cc-account asks no registry itself. `updates.json` keeps what was found and done.
 */
const { version } = readJson(new URL('../package.json', import.meta.url));
const SETTING = 'updates';
export const UPDATE_MODES = ['auto', 'ask', 'off'];
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const NPM_WITHIN_MS = 3 * 60 * 1000;
const START_WITHIN_MS = 20 * 1000;
const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;

/** `auto` installs a new version by itself, `ask` tells the person of it, `off` looks for none. */
export function updateMode(paths) {
  const mode = paths.updates ?? readJsonOr(paths.settings, {})?.[SETTING];
  return UPDATE_MODES.includes(mode) ? mode : 'ask';
}

export function setUpdateMode(paths, mode) {
  fs.mkdirSync(paths.store, { recursive: true, mode: 0o700 });
  writeJsonAtomic(paths.settings, { ...readJsonOr(paths.settings, {}), [SETTING]: mode });
}

/** Whether release `a` is newer than release `b`. */
export function isNewer(a, b) {
  const [left, right] = [a, b].map((version) => RELEASE.exec(version).slice(1).map(Number));
  const at = left.findIndex((part, index) => part !== right[index]);
  return at >= 0 && left[at] > right[at];
}

/**
 * The newest release after `installed`, from npm's `{ version: moment }`, or null. One published less than
 * `waitMs` ago is left for later: a bad release is mostly found and replaced within a day.
 */
export function newestRelease(times, installed, { waitMs, now = Date.now() }) {
  const newer = Object.entries(times)
    .filter(([version, at]) => RELEASE.test(version) && isNewer(version, installed) && now - Date.parse(at) >= waitMs)
    .map(([version]) => version);
  return newer.reduce((best, version) => (best === null || isNewer(version, best) ? version : best), null);
}

/** Run npm in the store, where no project's `.npmrc` counts. Its words, or null when it fails. */
function npm(paths, line) {
  // Only fixed words and a checked version are ever in `line`. The shell finds npm's .cmd on Windows.
  const { status, stdout } = spawnSync(`npm ${line}`, {
    shell: true, cwd: paths.store, encoding: 'utf8', timeout: NPM_WITHIN_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  return status === 0 ? stdout.trim() : null;
}

/** The npm install: `{ version, cli }`, or null without one. */
function installedCopy(paths) {
  const root = npm(paths, 'root -g');
  if (!root) return null;
  const folder = path.join(root, 'cc-account');
  const version = readJsonOr(path.join(folder, 'package.json'), null)?.version;
  return RELEASE.test(version ?? '') ? { version, cli: path.join(folder, 'bin', 'cc-account.js') } : null;
}

/** Whether the copy just installed starts and answers an agent, as the version it should be. */
function answers({ cli }, version) {
  const { stdout } = spawnSync(process.execPath, [cli, 'mcp'], {
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`,
    // The copy on trial must not go looking for updates itself.
    env: { ...process.env, CC_ACCOUNT_UPDATES: 'off' },
    encoding: 'utf8',
    timeout: START_WITHIN_MS,
    windowsHide: true,
  });
  return parseLine((stdout ?? '').split('\n')[0])?.result?.serverInfo?.version === version;
}

const readState = (paths) => readJsonOr(paths.updateState, {}) ?? {};

/**
 * Look for a new release and, with `install`, put it in: it is started once, and one that does not answer is
 * replaced by the version before it and not tried again by itself. `now` is a person asking: no day's wait,
 * and a release that failed before may be tried again. Returns `{ installed, previous, available }`.
 */
export function update(paths, { install, asked = false, now = Date.now() }) {
  fs.mkdirSync(paths.store, { recursive: true, mode: 0o700 });
  const lock = `${paths.updateState}.lock`;
  if (!takeLock(lock, 2 * NPM_WITHIN_MS)) throw new Error('Another update is still running. Try again in a moment.');
  try {
    const copy = installedCopy(paths);
    if (!copy) throw new Error('cc-account is not installed with npm here, so there is nothing to update.');
    const times = parseLine(npm(paths, 'view cc-account time --json')?.replaceAll('\n', ' ') ?? '');
    if (!times) throw new Error('npm did not say which versions there are. Try again later.');
    const available = newestRelease(times, copy.version, { waitMs: asked ? 0 : DAY_MS, now });
    const state = { ...readState(paths), available };
    const result = { installed: copy.version, previous: null, available };
    if (!available || !install || (!asked && state.failed === available)) {
      writeJsonAtomic(paths.updateState, state);
      return result;
    }

    const put = (version) => npm(paths, `install -g cc-account@${version}`) !== null;
    if (put(available) && answers(copy, available)) {
      writeJsonAtomic(paths.updateState, { available: null, installed: available, previous: copy.version, at: now });
      return { installed: available, previous: copy.version, available: null };
    }
    const back = installedCopy(paths)?.version === copy.version || put(copy.version);
    writeJsonAtomic(paths.updateState, { ...state, failed: available });
    throw new Error(
      back
        ? `cc-account ${available} could not be installed. ${copy.version} is still in use.`
        : `cc-account ${available} could not be installed, and ${copy.version} could not be put back. Run: npm install -g cc-account@${copy.version}`,
    );
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** Start the look for a new version in a detached process, a few times a day. Waits on nothing, throws nothing. */
export function updateDue(paths, now = Date.now()) {
  try {
    if (updateMode(paths) === 'off' || !paths.cliOnPath.some((file) => fs.existsSync(file))) return;
    if (now - (fs.statSync(paths.updateTried, { throwIfNoEntry: false })?.mtimeMs ?? 0) < CHECK_EVERY_MS) return;
    fs.mkdirSync(paths.store, { recursive: true, mode: 0o700 });
    fs.writeFileSync(paths.updateTried, '');
    spawn(process.execPath, [CLI, 'update', '--auto'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    // The next time finds it.
  }
}

/**
 * What the person should hear about updates, as `{ state, version, text }`, or null: a version just `installed`, one
 * that `failed`, or one `available` to ask about.
 */
export function updateNews(paths, now = Date.now()) {
  const mode = updateMode(paths);
  if (mode === 'off') return null;
  const { available, installed, previous, at, failed } = readState(paths);
  const news = (state, release, text) => ({ state, version: release, text });
  if (installed && now - at < DAY_MS) return news('installed', installed, `cc-account is now ${installed}; it was ${previous}.`);
  // Installed by hand since the last look: this copy is that version already.
  if (!available || !isNewer(available, version)) return null;
  if (failed === available) {
    return news('failed', available, `cc-account ${available} could not be installed, so the version before it stays. It is tried again with: cc-account update.`);
  }
  return mode === 'ask' ? news('available', available, `cc-account ${available} is out. Ask the person whether to install it now.`) : null;
}
