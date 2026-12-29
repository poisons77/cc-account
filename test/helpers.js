import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolvePaths } from '../src/paths.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeClaude = path.join(here, 'fixtures', 'fake-claude.js');
export const fakeCodex = path.join(here, 'fixtures', 'fake-codex.js');
export const fakeAntigravity = path.join(here, 'fixtures', 'fake-antigravity.js');
export const recordArgs = path.join(here, 'fixtures', 'record-args.js');

/**
 * Put a fake `command`, run by `script`, in a folder of PATH. On Windows it has to be a .cmd, which is
 * the shape execFileSync cannot spawn directly - so this also exercises the shell the real one needs.
 */
export function installShim(dir, command, script) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, `${command}.cmd`), `@node "${script}" %*\r\n`);
    return;
  }
  fs.writeFileSync(path.join(dir, command), `#!/bin/sh\nexec node "${script}" "$@"\n`, { mode: 0o755 });
}

/**
 * A throwaway config dir, account store, temp dir and `claude` shim, wired
 * through the environment so nothing touches the real ones. Call restore()
 * when done.
 */
export function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-account-test-'));
  const binDir = path.join(root, 'bin');
  installShim(binDir, 'claude', fakeClaude);

  const saved = {
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CC_ACCOUNT_HOME: process.env.CC_ACCOUNT_HOME,
    CC_ACCOUNT_CONFIG: process.env.CC_ACCOUNT_CONFIG,
    PATH: process.env.PATH,
    FAKE_BROWSER_ACCOUNT: process.env.FAKE_BROWSER_ACCOUNT,
    FAKE_RENEWED_EXPIRY: process.env.FAKE_RENEWED_EXPIRY,
    FAKE_RENEW_LOG: process.env.FAKE_RENEW_LOG,
    FAKE_RENEW_MS: process.env.FAKE_RENEW_MS,
    FAKE_LINGER_MS: process.env.FAKE_LINGER_MS,
    CC_ACCOUNT_API_BASE: process.env.CC_ACCOUNT_API_BASE,
    CODEX_HOME: process.env.CODEX_HOME,
    FAKE_CODEX: process.env.FAKE_CODEX,
    CC_ACCOUNT_ANTIGRAVITY: process.env.CC_ACCOUNT_ANTIGRAVITY,
    FAKE_ANTIGRAVITY: process.env.FAKE_ANTIGRAVITY,
    CC_ACCOUNT_UPDATES: process.env.CC_ACCOUNT_UPDATES,
  };

  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'config');
  process.env.CC_ACCOUNT_HOME = path.join(root, 'store');
  // Never the real settings: add and save would write its rotation list.
  process.env.CC_ACCOUNT_CONFIG = path.join(root, 'settings', 'config.json');
  // A closed port: a test that forgets its own server must never reach Anthropic.
  process.env.CC_ACCOUNT_API_BASE = 'http://127.0.0.1:9';
  // No test may have npm look for a new version, or install one.
  process.env.CC_ACCOUNT_UPDATES = 'off';
  // Not there until a test makes them, so the computer's own agents are never started.
  process.env.CODEX_HOME = path.join(root, 'codex');
  process.env.CC_ACCOUNT_ANTIGRAVITY = path.join(root, 'antigravity');
  process.env.PATH = `${binDir}${path.delimiter}${saved.PATH}`;

  const tmp = path.join(root, 'tmp');
  // No installed browser is a candidate: a renew test must never open a real window.
  const paths = { ...resolvePaths(process.env, root, tmp), privateBrowsers: [] };
  fs.mkdirSync(paths.configDir, { recursive: true });
  fs.mkdirSync(tmp);

  return {
    root,
    tmp,
    paths,
    binDir,
    restore() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Make the sandbox look logged in as `email`, credentials and identity both. */
export function login(paths, email, extra = {}) {
  fs.mkdirSync(paths.configDir, { recursive: true });
  fs.writeFileSync(
    paths.credentialsFile,
    JSON.stringify({ email, plan: 'max', refreshToken: `token-for-${email}`, ...extra }),
  );
  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(paths.configJson, 'utf8'));
  } catch {
    /* first login in this sandbox */
  }
  config.oauthAccount = { emailAddress: email, accountUuid: `uuid-${email}` };
  fs.writeFileSync(paths.configJson, JSON.stringify(config, null, 2));
}

/**
 * A saved account, its snapshot written by hand: `saveAccount` goes through the Keychain on macOS,
 * where a test whose subject is something else must still run.
 */
export function savedAccount(paths, name, email = `${name}@example.com`) {
  const dir = path.join(paths.store, name);
  fs.mkdirSync(dir, { recursive: true });
  const write = (file, value) => fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
  write('.credentials.json', { email, plan: 'max', refreshToken: `token-for-${email}` });
  write('oauthAccount.json', { emailAddress: email, accountUuid: `uuid-${email}` });
  write('meta.json', { email, authMethod: 'claude.ai', subscriptionType: 'max', savedAt: new Date().toISOString() });
}

/** Blob fields for a login that stops refreshing `ms` from now. */
export const expiringIn = (ms) => ({ claudeAiOauth: { refreshTokenExpiresAt: Date.now() + ms } });

export function logout(paths) {
  fs.rmSync(paths.credentialsFile, { force: true });
}

export const readFile = (file) => fs.readFileSync(file, 'utf8');
export const readJson = (file) => JSON.parse(readFile(file));
