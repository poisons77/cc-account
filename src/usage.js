import fs from 'node:fs';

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
 * its lane, or through the live login while it is the live account. Between two answers, what Claude
 * Code told the status line counts as a reading too (src/statusline/readings.js).
 *
 * `usage.json` keeps the last reading of each account and a trail of its weekly percentage. It is
 * internal: no other program reads it.
 */
const USAGE_PATH = '/api/oauth/usage';
const USAGE_HEADERS = { 'anthropic-beta': 'oauth-2025-04-20' };

// Anthropic answers about one request every three minutes for a login before it refuses.
export const READ_EVERY_SECS = 3 * 60;
// How long the status line's readings may stand in for an answer: they hold no model's own limit.
const ASK_ANYWAY_SECS = 15 * 60;
const LONGEST_BACK_OFF_SECS = 3600;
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

/** Every account's last kept reading, by name; `{}` before the first one. */
const storedUsage = (paths) => readJsonOr(paths.usage, {})?.accounts ?? {};

/** The trail with this reading added, and what is older than a week dropped. */
function extendTrail(trail = [], at, used) {
  const last = trail.at(-1);
  if (last && last[1] === used && at - last[0] < TRAIL_EVERY_SECS) return trail;
  return [...trail.filter(([then]) => at - then < TRAIL_SECS), [at, used]];
}

/** An account's record with what the status line read of it since, or the record itself when nothing. */
function withLine(record, seen) {
  if (!seen?.buckets || !(seen.at > (record?.readAt ?? 0))) return record;
  const windows = { ...record?.windows };
  let disputed = false;
  for (const [key, { used, resets }] of Object.entries(seen.buckets)) {
    const old = windows[key];
    const lower = old && Math.abs(old.resets - resets) < SAME_RESET_SECS && old.used > used;
    // The line sees whole percents, and an idle session repeats old ones: below a recent answer of
    // Anthropic's about the same window, the answer stands until Anthropic is asked again.
    const outdated = lower && (old.used - used < 1 || seen.at - (record.answeredAt ?? 0) < LONGEST_BACK_OFF_SECS);
    disputed ||= outdated && old.used - used >= 1;
    windows[key] = { used: outdated ? old.used : used, resets };
  }
  const trail = record?.trail ?? [];
  return {
    models: [],
    extra: null,
    problem: null,
    ...record,
    windows,
    disputed,
    readAt: seen.at,
    trail: windows.seven_day ? extendTrail(trail, seen.at, windows.seven_day.used) : trail,
  };
}

/** Every account's newest reading, by name, whether Anthropic or the status line gave it. */
export function readUsage(paths) {
  const records = storedUsage(paths);
  const seen = readJsonOr(paths.lineState, {})?.seen ?? {};
  const names = new Set([...Object.keys(records), ...Object.keys(seen)]);
  return Object.fromEntries([...names].map((name) => [name, withLine(records[name], seen[name])]).filter(([, record]) => record));
}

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

/** One account's record after asking Anthropic, or the old one with what went wrong. */
async function readAccount(paths, account, previous, now) {
  const failed = (problem, waitSecs = READ_EVERY_SECS, refusals = 0) => ({ ...previous, triedAt: now, retryAt: now + waitSecs, problem, refusals });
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
      // Asked too often: each refusal in a row doubles the wait, since asking on keeps the door shut.
      const refusals = response.status === 429 ? (previous?.refusals ?? 0) + 1 : 0;
      const backOff = Math.min(READ_EVERY_SECS * 2 ** Math.max(0, refusals - 1), LONGEST_BACK_OFF_SECS);
      const wait = Number(response.headers.get('retry-after'));
      return failed(`Anthropic answered HTTP ${response.status}.`, Math.max(backOff, wait || 0), refusals);
    }
    const reading = parseUsage(await response.json());
    if (!reading) return failed('Anthropic answered without a weekly limit.');

    const answered = reading.windows.seven_day;
    return {
      ...reading,
      readAt: now,
      answeredAt: now,
      answered,
      triedAt: now,
      retryAt: now + READ_EVERY_SECS,
      problem: null,
      trail: extendTrail(previous?.trail, now, answered.used),
    };
  } catch (error) {
    return failed(error.name === 'TimeoutError' ? 'Anthropic did not answer in time.' : error.message);
  }
}

/**
 * Whether the week was given back between two of Anthropic's answers: less used, and the same week
 * still running. The status line's readings stay out of it: a reset is taken out on this.
 */
function weekGivenBack(before, after) {
  const [old, fresh] = [before?.answered ?? before?.windows?.seven_day, after.answered];
  if (!old || !fresh || old === fresh) return false;
  return Math.abs(old.resets - fresh.resets) < SAME_RESET_SECS && old.used - fresh.used >= 1;
}

/**
 * Bring the readings up to date and return them all. Anthropic is asked about every account whose
 * reading is over three minutes old, unless `ask` is false; the status line's newer readings are kept
 * either way. One process at a time does this; the others get the last readings at once. Never throws
 * for an account that cannot be read: its record says why, beside the last reading there was.
 */
export async function refreshUsage(paths, now = unixNow(), { ask = true } = {}) {
  const accounts = listAccounts(paths);
  const due = (records) =>
    accounts.filter(({ name }) => {
      const { retryAt = 0, readAt = 0, answeredAt = 0, disputed = false } = records[name] ?? {};
      // Just read by the status line: Anthropic is asked less, only for what the line does not see.
      const covered = !disputed && readAt > answeredAt && now - readAt < READ_EVERY_SECS && now - answeredAt < ASK_ANYWAY_SECS;
      return ask && retryAt <= now && !covered;
    });
  const current = readUsage(paths);
  const stored = storedUsage(paths);
  if (due(current).length === 0 && accounts.every(({ name }) => current[name]?.readAt === stored[name]?.readAt)) return current;

  const lock = `${paths.usage}.lock`;
  if (!takeLock(lock, LOCK_STALE_MS)) return current;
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

/** Whether any account has a lane, which makes it readable while another one is live. */
export const hasLanes = (paths) => listAccounts(paths).some(({ name }) => laneStatus(paths, name));
