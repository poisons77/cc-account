import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { BROWSER_COMMAND_ENV, browserCommand, writeBrowserShim } from './browser.js';
import { detachAll } from './connectors.js';
import {
  readCredentials,
  refreshTokenExpiry,
  usesKeychain,
  writeCredentials,
} from './credentials.js';
import { readJsonIfPresent, readJsonOr, writeFileAtomic, writeJsonAtomic } from './jsonFile.js';
import { withLockSync } from './lock.js';
import { joinRotation, leaveRotation, rotationRanking } from './rotationConfig.js';
import { confinedTo } from './paths.js';
import { updateRotationState } from './rotationState.js';

const CREDENTIALS_SNAPSHOT = '.credentials.json';
const ACCOUNT_SNAPSHOT = 'oauthAccount.json';
const META = 'meta.json';

/**
 * Names the `/cc-account` slash command spends on its own subcommands. An account called one of
 * these would be reachable from the CLI but not from the slash command, so it is refused at save
 * time rather than left as a trap to discover later.
 */
export const RESERVED_NAMES = [
  'rotate', 'current', 'status', 'renew', 'add', 'remove', 'config',
  'lane', 'connectors', 'connect', 'disconnect', 'share', 'unshare', 'fuel', 'offer', 'setup', 'update',
];

/** How far ahead of a login's expiry to start asking for a renewal. Claude Code warns at 3 days. */
export const EXPIRY_WARNING_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Inside this, a login is about to stop: alerts turn red, and the rotation skips the account
 * with the same fixed hour, as a switch into it would log out mid-turn.
 */
export const EXPIRY_URGENT_MS = 60 * 60 * 1000;

/** How loudly a login's expiry needs saying: 'expired', 'urgent', 'warn', or null for not yet. */
export function expiryLevel(expiresAt, now = Date.now()) {
  if (expiresAt === null) return null;
  const left = expiresAt - now;
  if (left <= 0) return 'expired';
  if (left < EXPIRY_URGENT_MS) return 'urgent';
  return left < EXPIRY_WARNING_MS ? 'warn' : null;
}

const SHELL_SAFE = /^[\w@+=:,./-]+$/;
// What cmd.exe acts on outside quotes. A quote inside an argument switches cmd.exe's quoting off and
// on again, so an argument holding one is passed only when none of these is in it.
const CMD_ACTIVE = /[%&|<>^!]/;

/**
 * One argument for the Windows shell, quoted for the program behind it, or refused. `quoted` says
 * whether any argument of the line holds a quote: cmd.exe's quoting then flips at each one, so
 * nothing in the whole line may mean something to cmd.exe.
 */
function windowsArg(arg, quoted) {
  if (SHELL_SAFE.test(arg)) return arg;
  // Quotes do not stop cmd.exe expanding %VAR%, and a quote inside the argument ends them.
  if (arg.includes('%') || (quoted && CMD_ACTIVE.test(arg))) {
    throw new Error(`Cannot pass ${arg} to claude through the Windows shell.`);
  }
  // The program reads \" as a quote, and doubles any backslash run before a quote or the end.
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * Run the `claude` CLI, resolved the way a terminal resolves it. On Windows that takes the shell:
 * a direct spawn cannot run the npm `.cmd` shim and looks only for `.exe` files, so it would skip
 * a `claude.cmd` earlier on PATH and run whichever `claude.exe` comes later.
 */
export function runClaude(args, options) {
  if (process.platform !== 'win32') return spawnSync('claude', args, options);
  const quoted = args.some((arg) => arg.includes('"'));
  // Hidden: run from a process with no console of its own (a headers helper, the background
  // renewer), the shell would otherwise flash a window of its own every time.
  return spawnSync(['claude', ...args].map((arg) => windowsArg(arg, quoted)).join(' '), {
    windowsHide: true,
    ...options,
    shell: true,
  });
}

/**
 * Ask the CLI who is logged in, under `env`. Returns null when it is unavailable. Logged out still
 * prints JSON, with a non-zero exit.
 */
export function authStatus(env = process.env) {
  const { stdout } = runClaude(['auth', 'status', '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env,
  });
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

/** The email an `authStatus` result is logged in as, or null. A logged-out result names nobody. */
export const loggedInEmail = (status) => (status?.loggedIn ? (status.email ?? null) : null);

export const slugify = (email) => String(email).split('@')[0].replace(/[^A-Za-z0-9._-]/g, '-');

export const accountDir = (paths, name) => path.join(paths.store, name);

export function listAccounts(paths) {
  let entries;
  try {
    entries = fs.readdirSync(paths.store, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      meta: readJsonOr(path.join(paths.store, entry.name, META), {}),
    }));
}

export function findByEmail(paths, email) {
  if (!email) return null;
  return listAccounts(paths).find((account) => account.meta.email === email)?.name ?? null;
}

/** The snapshot's `meta.json`, or an error naming the accounts that do exist. */
export function requireSnapshot(paths, name) {
  const dir = accountDir(paths, name);
  if (!fs.existsSync(path.join(dir, CREDENTIALS_SNAPSHOT))) {
    const known = listAccounts(paths).map((account) => account.name);
    const hint = known.length ? ` Known: ${known.join(', ')}` : ' No accounts saved yet.';
    throw new Error(`Unknown account '${name}'.${hint}`);
  }
  return readJsonOr(path.join(dir, META), {});
}

/**
 * Every account, marked active when its email is `activeEmail`, with the epoch milliseconds its
 * login stops refreshing (null when unknown). The active account is read from the live
 * credentials, since a manual `/login` renews those without touching the snapshot - except from
 * the Keychain, which can raise an access dialog on every run, session start included.
 */
export function accountsWithExpiry(paths, activeEmail) {
  return listAccounts(paths).map((account) => {
    const active = Boolean(activeEmail) && account.meta.email === activeEmail;
    let blob = null;
    try {
      blob = active && !usesKeychain()
        ? readCredentials(paths)
        : fs.readFileSync(path.join(accountDir(paths, account.name), CREDENTIALS_SNAPSHOT), 'utf8');
    } catch {
      /* no readable blob, so no known expiry */
    }
    return { ...account, active, expiresAt: refreshTokenExpiry(blob) };
  });
}

/**
 * Publish until when each saved login works, in unix seconds, so a rotation engine never picks a
 * target whose login is dead. Called whenever a snapshot or the live login changes; `active` and
 * `email`, when given, are published alongside.
 */
export function publishLogins(paths, activeEmail, identity = {}) {
  // A session start runs this too: someone who never saved an account gets no store from it.
  if (!fs.existsSync(paths.store)) return;
  const logins = Object.fromEntries(
    accountsWithExpiry(paths, activeEmail).map(({ name, expiresAt }) => [
      name,
      expiresAt === null ? null : Math.floor(expiresAt / 1000),
    ]),
  );
  updateRotationState(paths, { ...identity, logins });
}

/** The accounts whose login expires within `EXPIRY_WARNING_MS`, or has already expired. */
export const expiringAccounts = (paths, activeEmail, now = Date.now()) =>
  accountsWithExpiry(paths, activeEmail).filter((account) => expiryLevel(account.expiresAt, now) !== null);

/**
 * Which account to rotate to, and what chose it. The rotation's ranking wins when it is fresh: it has
 * seen every account's usage and knows which logins still work. Without it, the oldest `savedAt`
 * wins - it is rewritten every time an account is switched away from, so the oldest one has had
 * the longest to recover its rate-limit window.
 */
export function pickRotationTarget(paths) {
  const accounts = listAccounts(paths);
  if (accounts.length === 0) throw new Error('No accounts saved. Run: cc-account save <name>');

  const activeEmail = loggedInEmail(authStatus());
  const candidates = accounts.filter((account) => account.meta.email !== activeEmail);
  if (candidates.length === 0) {
    throw new Error(`Only one account saved (${accounts[0].name}); nothing to rotate to.`);
  }

  const ranked = rotationRanking(paths);
  if (ranked) {
    const names = new Set(candidates.map((account) => account.name));
    const best = ranked.find((name) => names.has(name));
    if (best) return { name: best, by: 'ranking' };
    throw new Error(
      'No other account is usable now: each is over its limit or its login has ' +
        'expired. Switch anyway with: cc-account use <name>',
    );
  }

  const stamp = (account) => Date.parse(account.meta.savedAt ?? '') || 0;
  return { name: candidates.sort((a, b) => stamp(a) - stamp(b))[0].name, by: 'oldest' };
}

function refuseReserved(name) {
  if (RESERVED_NAMES.includes(name)) {
    throw new Error(
      `'${name}' is a /cc-account subcommand and cannot name an account. Pick another name.`,
    );
  }
}

/**
 * Write a snapshot. A snapshot already holding another email is refused: overwriting it would put
 * one account's token under another account's name, and the original is only recoverable through
 * a browser login. The per-account browser setting survives the rewrite.
 *
 * `keepSavedAt` holds on to the time the account was last switched away from, which `rotate`
 * orders by, for a write that is not a switch.
 */
function writeSnapshot(paths, name, { blob, oauthAccount, status }, { keepSavedAt = false } = {}) {
  refuseReserved(name);

  const dir = accountDir(paths, name);
  const previous = readJsonOr(path.join(dir, META), {});
  if (previous.email && previous.email !== status.email) {
    throw new Error(
      `'${name}' holds ${previous.email}, but ${status.email} is logged in. Nothing was changed. ` +
        `Save ${status.email} under another name first: cc-account save <another-name>`,
    );
  }

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  writeFileAtomic(path.join(dir, CREDENTIALS_SNAPSHOT), blob);

  if (oauthAccount) {
    writeJsonAtomic(path.join(dir, ACCOUNT_SNAPSHOT), oauthAccount);
  }

  writeJsonAtomic(path.join(dir, META), {
    email: status.email,
    authMethod: status.authMethod,
    apiProvider: status.apiProvider,
    subscriptionType: status.subscriptionType ?? null,
    orgName: status.orgName ?? null,
    savedAt: (keepSavedAt && previous.savedAt) || new Date().toISOString(),
    ...(previous.browser && { browser: previous.browser }),
  });
}

/**
 * Update the rotation's list after the store changed. The store change has already happened,
 * so a config that cannot be read is reported rather than thrown.
 */
function syncRotation(update, paths, name, changed) {
  try {
    return update(paths, name) ? changed : null;
  } catch {
    return 'unreadable';
  }
}

export function saveAccount(paths, name) {
  const status = authStatus();
  if (!status?.loggedIn) throw new Error('Not logged in. Run `claude auth login` first.');

  const blob = readCredentials(paths);
  if (!blob) throw new Error('No stored credentials found to snapshot.');

  const resolved = name || slugify(status.email);
  const isNew = !fs.existsSync(accountDir(paths, resolved));
  writeSnapshot(paths, resolved, {
    blob,
    oauthAccount: readJsonOr(paths.configJson, {}).oauthAccount,
    status,
  });
  publishLogins(paths, status.email);

  const rotation = isNew ? syncRotation(joinRotation, paths, resolved, 'joined') : null;
  return { name: resolved, status, rotation };
}

/**
 * Delete a snapshot, with its lane, take its connectors out of every session and take it out of
 * the rotation. The live account is refused: its snapshot would come straight back on the
 * next switch away.
 */
export function removeAccount(paths, name) {
  const meta = requireSnapshot(paths, name);
  const liveEmail = loggedInEmail(authStatus());
  if (meta.email && liveEmail === meta.email) {
    throw new Error(`'${name}' is the live account. Switch away from it first, then remove it.`);
  }

  // Moved aside first, in one step: a lane still in use by a running Chrome server holds files
  // open on Windows, and a delete stopped halfway would leave a listed account with no snapshot.
  const dir = accountDir(paths, name);
  const aside = `${dir}.removing-${process.pid}`;
  try {
    fs.renameSync(dir, aside);
  } catch {
    throw new Error(`'${name}' is in use: close the sessions using its connectors, then remove it. Nothing was changed.`);
  }
  // A connector left attached would ask a lane that no longer exists.
  const detached = detachAll(paths, name);
  fs.rmSync(aside, { recursive: true, force: true, maxRetries: 5 });
  publishLogins(paths, liveEmail);
  return { email: meta.email ?? null, detached, rotation: syncRotation(leaveRotation, paths, name, 'left') };
}

/**
 * Make a login live as account `name`: tokens, identity, caches, published state. Both writes are
 * atomic. Only the oauthAccount key of .claude.json is replaced, so unrelated state in that file -
 * MCP server logins in particular - survives.
 */
function installLogin(paths, name, { blob, oauthAccount }, { credsOnly = false } = {}) {
  // Read before anything is written: a .claude.json that exists but cannot be read stops the
  // switch here, instead of after the tokens have moved, and is never replaced by `{}`.
  const config = !credsOnly && oauthAccount ? readJsonIfPresent(paths.configJson, {}) : null;

  writeCredentials(paths, blob);

  if (config) {
    config.oauthAccount = oauthAccount;
    writeJsonAtomic(paths.configJson, config);
  }

  for (const cache of paths.authCaches) {
    fs.rmSync(cache, { force: true });
  }

  const status = authStatus();
  // Publish who is live now, so a renderer that cannot resolve identity still knows.
  publishLogins(paths, loggedInEmail(status), { active: name, email: status?.email });
  return status;
}

// A switch takes a second or two; one held this long was killed midway.
const SWITCH_STALE_MS = 30 * 1000;
const SWITCH_WAIT_MS = 15 * 1000;

/**
 * Swap in a saved account. Deliberately does not require Claude Code to be
 * closed: it re-reads credentials on its next API call. One switch at a time: the live account is
 * named and its token read in two steps, and a second switch between them would file one account's
 * token under another's name. With `onlyFrom`, nothing moves unless that email is still the live one
 * once it is this switch's turn, and the answer is `{ superseded: true }`.
 */
export function useAccount(paths, name, options) {
  requireSnapshot(paths, name);
  return withLockSync(paths.switching, () => swapIn(paths, name, options), { staleMs: SWITCH_STALE_MS, waitMs: SWITCH_WAIT_MS });
}

function swapIn(paths, name, { credsOnly = false, onlyFrom = null } = {}) {
  const target = requireSnapshot(paths, name);
  const current = authStatus();
  if (onlyFrom !== null && loggedInEmail(current) !== onlyFrom) return { superseded: true };

  if (current?.loggedIn && current.email && current.email === target.email) {
    return { alreadyActive: true, email: current.email };
  }

  // Refresh tokens rotate: without this the outgoing account keeps a snapshot
  // whose token the server has already retired. An account with no snapshot at
  // all gets one now - otherwise switching away from it costs a browser login.
  let restashed = null;
  if (current?.loggedIn) {
    restashed = saveAccount(paths, findByEmail(paths, current.email)).name;
  }

  const dir = accountDir(paths, name);
  const login = {
    blob: fs.readFileSync(path.join(dir, CREDENTIALS_SNAPSHOT), 'utf8'),
    oauthAccount: readJsonOr(path.join(dir, ACCOUNT_SNAPSHOT)),
  };
  const status = installLogin(paths, name, login, { credsOnly });
  return { alreadyActive: false, restashed, status };
}

/** Set the command `renew` opens this account's sign-in page with, or clear it with null. */
export function setBrowser(paths, name, command) {
  const metaFile = path.join(accountDir(paths, name), META);
  const { browser, ...meta } = requireSnapshot(paths, name);
  writeJsonAtomic(metaFile, command ? { ...meta, browser: command } : meta);
}

export function refuseOnKeychain(command) {
  if (usesKeychain()) {
    throw new Error(
      `${command} is not available on macOS: a login there writes to the shared Keychain, which ` +
        'cc-account cannot keep apart from the live account.',
    );
  }
}

/** A name `add` may create: not reserved, and not already taken by a snapshot. */
function refuseTaken(paths, name) {
  refuseReserved(name);
  if (fs.existsSync(accountDir(paths, name))) {
    throw new Error(`'${name}' already exists. Nothing was changed. Renew it: cc-account renew ${name}`);
  }
}

/**
 * Run a browser login in a throwaway config dir, so the live session is never touched while it is
 * in progress, and return who signed in with the login it left. `email`, when known, is passed as
 * the login hint; `label` names the login in errors. `dir`, when given, is the config dir the login
 * lands in instead, and outlives the call.
 *
 * `onLogin(command, email)` runs just before the login starts; `command` is null when no browser
 * was found.
 */
export function browserLogin(paths, { email, browser, label, onLogin, dir }) {
  const command = browserCommand(paths, { browser });
  sweepStaleScratch(paths);
  // Always made: it holds the BROWSER shim, and the login itself when no `dir` is given.
  const scratch = fs.mkdtempSync(paths.loginScratch);
  try {
    const confined = confinedTo(dir ?? scratch);
    onLogin(command, email);
    runClaude(['auth', 'login', ...(email ? ['--email', email] : [])], {
      stdio: 'inherit',
      env: {
        ...confined.env,
        BROWSER: writeBrowserShim(scratch),
        [BROWSER_COMMAND_ENV]: JSON.stringify(command ?? []),
      },
    });

    const status = authStatus(confined.env);
    if (!status?.loggedIn) {
      throw new Error(`The login for ${label} did not complete. Nothing was changed.`);
    }

    const blob = readCredentials(confined.paths);
    if (!blob) throw new Error(`The login for ${label} left no credentials. Nothing was changed.`);

    return {
      status,
      login: { blob, oauthAccount: readJsonOr(confined.paths.configJson, {}).oauthAccount },
    };
  } finally {
    removeScratch(scratch);
  }
}

/**
 * Store a fresh browser login as account `name`. When it is the live account the login is
 * installed too, or the next switch away would re-snapshot the old one over it.
 */
function keepLogin(paths, name, { status, login }, snapshotOptions) {
  // Live first, then the snapshot. If this dies in between, the next switch away re-snapshots
  // the new live login; the other order would have it re-snapshot the old one over the new.
  const liveEmail = loggedInEmail(authStatus());
  const active = liveEmail === status.email;
  if (active) installLogin(paths, name, login);
  writeSnapshot(paths, name, { ...login, status }, snapshotOptions);
  if (!active) publishLogins(paths, liveEmail);
  return { name, status, active, expiresAt: refreshTokenExpiry(login.blob) };
}

/**
 * Sign an account in again, which is the only thing that moves its expiry. The result is kept
 * only if the browser signed in the account being renewed.
 */
export function renewAccount(paths, name, { onLogin = () => {} } = {}) {
  refuseOnKeychain('renew');

  const meta = requireSnapshot(paths, name);
  if (!meta.email) throw new Error(`'${name}' has no email on record to sign in as.`);

  const signedIn = browserLogin(paths, {
    email: meta.email,
    browser: meta.browser,
    label: `'${name}'`,
    onLogin,
  });
  if (signedIn.status.email !== meta.email) {
    throw new Error(
      `The browser signed in ${signedIn.status.email}, not ${meta.email}. Nothing was changed. ` +
        `Sign in there as ${meta.email}, or give '${name}' its own browser: ` +
        `cc-account browser ${name} <command>`,
    );
  }

  return keepLogin(paths, name, signedIn, { keepSavedAt: true });
}

/**
 * Sign a new account in through a private browser window and save it, without logging out of the
 * live one. The name defaults to the email local part of whoever signs in.
 */
export function addAccount(paths, name, { onLogin = () => {} } = {}) {
  refuseOnKeychain('add');
  if (name) refuseTaken(paths, name);

  const signedIn = browserLogin(paths, {
    label: name ? `'${name}'` : 'the new account',
    onLogin,
  });
  const { email } = signedIn.status;
  const existing = findByEmail(paths, email);
  if (existing) {
    throw new Error(
      `${email} is already saved as '${existing}'. Nothing was changed. ` +
        `Renew it: cc-account renew ${existing}`,
    );
  }

  const resolved = name || slugify(email);
  if (!name) refuseTaken(paths, resolved);
  const result = keepLogin(paths, resolved, signedIn);
  return { ...result, rotation: syncRotation(joinRotation, paths, resolved, 'joined') };
}

/** How old a login dir must be before a later renew treats it as abandoned. */
const STALE_SCRATCH_MS = 60 * 60 * 1000;

/**
 * Remove a throwaway login dir. It can hold a fresh token, so a busy file is retried; a failure
 * never replaces renew's own result, and the next renew sweeps what is left.
 */
function removeScratch(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* swept by the next renew */
  }
}

/** A renew killed mid-login never reaches its `finally`, so each renew clears the leftovers first. */
function sweepStaleScratch(paths, now = Date.now()) {
  const parent = path.dirname(paths.loginScratch);
  const prefix = path.basename(paths.loginScratch);
  let entries;
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const dir = path.join(parent, entry.name);
    try {
      if (now - fs.statSync(dir).mtimeMs > STALE_SCRATCH_MS) removeScratch(dir);
    } catch {
      /* already gone */
    }
  }
}
