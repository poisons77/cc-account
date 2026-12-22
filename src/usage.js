import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { listAccounts } from './accounts.js';
import { askAnthropic } from './anthropic.js';
import { accessToken, readCredentials, usesKeychain } from './credentials.js';
import { readJsonOr, writeJsonAtomic } from './jsonFile.js';
import { assertLaneServes, laneBlob, laneStatus, renewAhead } from './lanes.js';
import { takeLock } from './lock.js';
import { dropOffer, publishResets } from './offers.js';

/**
 * How full each account is, asked of Anthropic itself, so it holds every use of the account: headless
 * runs, other machines and claude.ai included, with or without a status line. An account is read through
 * its lane, or through the live login while it is the live account.
 *
 * `usage.json` keeps the last reading of each account and a trail of its weekly percentage. It is
 * internal: no other program reads it.
 */
const USAGE_PATH = '/api/oauth/usage';
const USAGE_HEADERS = { 'anthropic-beta': 'oauth-2025-04-20' };

// Anthropic answers about one request every three minutes for a login before it refuses.
export const READ_EVERY_SECS = 3 * 60;
// How often open sessions keep the readings going when nobody asks for them.
const POLL_EVERY_MS = 5 * 60 * 1000;
const ANSWER_WITHIN_MS = 5 * 1000;
const LOCK_STALE_MS = 60 * 1000;
const TRAIL_SECS = 7 * 86400;
// An unchanged percentage is noted again only this often, which keeps a week's trail short.
const TRAIL_EVERY_SECS = 15 * 60;
// Two readings of one window can differ by seconds in when it resets.
const SAME_RESET_SECS = 3600;

const unixNow = () => Math.floor(Date.now() / 1000);
const toUnix = (iso) => {
  const ms = Date.parse(iso ?? '');
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
};

/** Every account's last reading, by name; `{}` before the first one. */
export const readUsage = (paths) => readJsonOr(paths.usage, {})?.accounts ?? {};

/** The part of Anthropic's answer cc-account uses, or null when it holds no weekly window. */
export function parseUsage(body) {
  const window = (entry) => {
    const resets = toUnix(entry?.resets_at);
    if (typeof entry?.utilization !== 'number' || resets === null) return null;
    return { used: entry.utilization_precise ?? entry.utilization, resets };
  };
  const seven_day = window(body?.seven_day);
  if (!seven_day) return null;
  const five_hour = window(body.five_hour);

  const limits = Array.isArray(body.limits) ? body.limits : [];
  const shares = Array.isArray(body.weekly_scoped_shares) ? body.weekly_scoped_shares : [];
  const models = limits.flatMap((limit, index) => {
    const name = limit?.kind === 'weekly_scoped' ? limit.scope?.model?.display_name : null;
    if (typeof name !== 'string' || typeof limit.percent !== 'number') return [];
    const share = shares.find((entry) => entry?.limit_index === index)?.allowance_percent_of_weekly;
    return [{
      name,
      used: limit.percent_precise ?? limit.percent,
      resets: toUnix(limit.resets_at) ?? seven_day.resets,
      // How much of the account's week the model's whole allowance is.
      share: typeof share === 'number' ? share : 100,
    }];
  });

  const extra = body.extra_usage;
  const unit = 10 ** (extra?.decimal_places ?? 2);
  return {
    windows: { seven_day, ...(five_hour && { five_hour }) },
    models,
    extra: extra?.credits_ever_enabled
      ? {
          enabled: extra.is_enabled === true,
          spent: (extra.used_credits ?? 0) / unit,
          limit: typeof extra.monthly_limit === 'number' ? extra.monthly_limit / unit : null,
          currency: extra.currency ?? 'USD',
        }
      : null,
  };
}

/** The blob to read `name` with: its lane's, or the live login's while that is `name`'s own. */
function blobFor(paths, { name, meta }) {
  if (laneStatus(paths, name)) {
    assertLaneServes(paths, name);
    // A token near its end is renewed by Claude Code in the background; this reading goes on with it.
    renewAhead(paths, name);
    return laneBlob(paths, name);
  }
  // The Keychain can raise an access dialog, which a background reading must never do.
  const live = usesKeychain() ? null : readJsonOr(paths.configJson, {})?.oauthAccount?.emailAddress;
  if (meta.email && live === meta.email) return readCredentials(paths);
  throw new Error(`Not readable while another account is live. Give it a lane: cc-account lane ${name}`);
}

/** The trail with this reading added, and what is older than a week dropped. */
function extendTrail(trail = [], at, used) {
  const last = trail.at(-1);
  if (last && last[1] === used && at - last[0] < TRAIL_EVERY_SECS) return trail;
  return [...trail.filter(([then]) => at - then < TRAIL_SECS), [at, used]];
}

/** One account's record after asking Anthropic, or the old one with what went wrong. */
async function readAccount(paths, account, previous, now) {
  const failed = (problem, waitSecs = READ_EVERY_SECS) => ({ ...previous, triedAt: now, retryAt: now + waitSecs, problem });
  try {
    const token = accessToken(blobFor(paths, account));
    if (!token) return failed('The account holds no claude.ai login.');
    if (token.expiresAt !== null && token.expiresAt <= now * 1000) return failed('Its login is being renewed.', 60);

    const response = await askAnthropic(paths, USAGE_PATH, {
      authorization: () => `Bearer ${token.token}`,
      headers: USAGE_HEADERS,
      signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
    });
    if (!response.ok) {
      const wait = Number(response.headers.get('retry-after'));
      return failed(`Anthropic answered HTTP ${response.status}.`, Math.max(READ_EVERY_SECS, wait || 0));
    }
    const reading = parseUsage(await response.json());
    if (!reading) return failed('Anthropic answered without a weekly limit.');

    const { used } = reading.windows.seven_day;
    return { ...reading, readAt: now, triedAt: now, retryAt: now + READ_EVERY_SECS, problem: null, trail: extendTrail(previous?.trail, now, used) };
  } catch (error) {
    return failed(error.name === 'TimeoutError' ? 'Anthropic did not answer in time.' : error.message);
  }
}

/** Whether the week was given back between two readings: less used, and the same week still running. */
function weekGivenBack(before, after) {
  const [old, fresh] = [before?.windows?.seven_day, after.windows?.seven_day];
  if (!old || !fresh || before.readAt === after.readAt) return false;
  return Math.abs(old.resets - fresh.resets) < SAME_RESET_SECS && old.used - fresh.used >= 1;
}

/**
 * Ask Anthropic again about every account whose reading is over three minutes old, and return all
 * readings. One process at a time asks; the others get the last readings at once. Never throws for
 * an account that cannot be read: its record says why, beside the last reading there was.
 */
export async function refreshUsage(paths, now = unixNow()) {
  const accounts = listAccounts(paths);
  const due = (records) => accounts.filter(({ name }) => (records[name]?.retryAt ?? 0) <= now);
  if (due(readUsage(paths)).length === 0) return readUsage(paths);

  const lock = `${paths.usage}.lock`;
  if (!takeLock(lock, LOCK_STALE_MS)) return readUsage(paths);
  try {
    const before = readUsage(paths);
    const asked = await Promise.all(
      due(before).map(async (account) => [account.name, await readAccount(paths, account, before[account.name], now)]),
    );
    const names = new Set(accounts.map(({ name }) => name));
    const records = Object.fromEntries(Object.entries({ ...before, ...Object.fromEntries(asked) }).filter(([name]) => names.has(name)));
    writeJsonAtomic(paths.usage, { accounts: records });
    for (const [name, record] of asked) {
      if (weekGivenBack(before[name], record)) dropOffer(paths, name, 'weekly-reset');
    }
    // A reset whose deadline passed is taken out for the rotation too.
    publishResets(paths, now);
    return records;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

const SELF = fileURLToPath(new URL('../bin/cc-account.js', import.meta.url));

/**
 * Start a reading in a detached process when the last one began over five minutes ago: the minute
 * poll of every session calls this and must wait on no request. Throws nothing.
 */
export function refreshUsageDue(paths, now = Date.now()) {
  try {
    if (now - fs.statSync(paths.usageTried).mtimeMs < POLL_EVERY_MS) return;
  } catch {
    // Never run: due.
  }
  try {
    if (!listAccounts(paths).some(({ name }) => laneStatus(paths, name))) return;
    fs.mkdirSync(path.dirname(paths.usageTried), { recursive: true });
    fs.writeFileSync(paths.usageTried, '');
    spawn(process.execPath, [SELF, 'fuel', '--refresh'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    // The next poll tries again.
  }
}
