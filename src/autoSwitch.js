import fs from 'node:fs';
import path from 'node:path';

import { useAccount } from './accounts.js';
import { DEFAULT_GRACE, inRotation, modeOf, windowsOver } from './bars.js';
import { fuelReport } from './fuelReport.js';
import { takeLock } from './lock.js';
import { FRESH_SECS, publishOutlook, rankAccounts, refreshReadings } from './outlook.js';
import { startMails } from './resetMail.js';
import { readLineConfig, rotationQuestion } from './rotationConfig.js';
import { readRotationState, updateRotationState } from './rotationState.js';
import { historyPath, readHistory } from './statusline/burn.js';
import { readUsage } from './usage.js';

/**
 * The one place that decides an automatic switch. It judges the newest reading of each account,
 * Anthropic's or the status line's, so it covers headless sessions and other programs' use too. It
 * runs in the background, woken by a status line, by a session's minute poll or by a program
 * connected over MCP; none of them decides anything itself.
 */
// Readings right after a switch can still be the account's before it.
const SETTLE_SECS = 2 * 60;
const WEEK = 7 * 86400;
// How long an account that could not be switched into is left alone.
const RETRY_SECS = 5 * 60;
const LOCK_STALE_MS = 60 * 1000;
// A switch is ours when the live account changed at the moment we moved, give or take the swap itself.
const SAME_SWITCH_SECS = 60;

/** One line per event beside the settings: a switch nobody watched leaves something to read. */
function logEvent(paths, rotation, event, fields) {
  if (rotation.log === false) return;
  const parts = Object.entries(fields).map(([key, value]) => `${key}=${value}`);
  try {
    fs.appendFileSync(rotation.log || path.join(path.dirname(paths.lineConfig), 'rotate.log'), `${new Date().toISOString()} ${event} ${parts.join(' ')}\n`);
  } catch {
    // The switch matters more than its line.
  }
}

const readingsOf = (over) => over.map(({ key, used }) => `${key}:${Math.round(used)}%`).join(',');

/** Whether a window of the account reset so recently that the return still waits. */
const inGrace = (rotation, windows, now) => {
  const grace = rotation.returnGraceSeconds ?? DEFAULT_GRACE;
  return Object.values(windows ?? {}).some(({ resets }) => resets <= now && now < resets + grace);
};

/**
 * The account to leave the live one for when its week started again since the last switch: the one the plan
 * uses first, whose quota is lost sooner. Once a week starts nothing presses, so only a fresh reading is
 * followed, and an account chosen by hand after the start stays.
 */
function sooner(report, live, usable, state, now) {
  if (!live.week || live.week.resets - WEEK <= (state.switchedAt ?? 0)) return undefined;
  return usable.find(({ name, readAt }) => name === report.account && now - (readAt ?? 0) <= FRESH_SECS);
}

/**
 * What the readings ask for now:`move`, the switch to make, and `note`, what to write down about the
 * rotation. Either may be missing.
 */
function judge(paths, rotation, now) {
  const state = readRotationState(paths);
  if (now - (state.switchedAt ?? 0) < SETTLE_SECS) return {};
  const report = fuelReport(paths, { now });
  const live = report.accounts.find((account) => account.active);
  if (!live || !inRotation(rotation, live.name)) return {};

  const readings = readUsage(paths);
  const history = typeof rotation.switchAheadSecs === 'number' ? readHistory(historyPath(paths.lineConfig)) : null;
  const over = windowsOver(rotation, live.name, readings[live.name]?.windows, { now, resetUntil: state.resets?.[live.name], history });
  const spent = over.length > 0;
  const peers = modeOf(rotation) === 'peers';
  const ours = state.moved?.to === live.name && Math.abs(state.switchedAt - state.moved.at) <= SAME_SWITCH_SECS;
  const note = {};

  const question = rotationQuestion(paths, live.name);
  if (question) {
    // Answered by itself once the account has room again, or the one it is about has been read.
    const read = question.reason === 'unread' && (readings[question.name]?.readAt ?? 0) > question.at;
    if (peers && spent && !read) return {};
    note.ask = null;
  }

  // An account chosen on an old reading is checked on its first new one. Already spent, that reading was
  // wrong, and moving on would trust the next old one just as blindly. A fallback has only its primary to
  // go back to, so there is nothing to ask.
  if (ours && state.moved.unread && live.readAt > state.moved.at) {
    if (spent && peers) {
      const used = Math.round(Math.max(...over.map((window) => window.used)));
      note.ask = { reason: 'spent', on: live.name, name: live.name, used, at: now };
      return { note, event: ['ask', { reason: 'spent', on: live.name, read: readingsOf(over) }] };
    }
    note.moved = { ...state.moved, unread: false };
  }

  const failed = (name) => state.failed?.target === name && now - state.failed.at < RETRY_SECS;
  const usable = rankAccounts(report, rotation, now).filter(({ name, eligible }) => eligible && name !== live.name && !failed(name));
  let target;
  if (modeOf(rotation) === 'primary-fallback' && live.name === rotation.fallback) {
    // Back only from our own move: someone who chose the fallback by hand stays there.
    if (!(ours || spent) || inGrace(rotation, readings[rotation.primary]?.windows, now)) return { note };
    // A primary left ahead of its limit still shows room: it is due back once that window has reset, or
    // sooner when the fallback is really full.
    if (ours && now < (state.moved.until ?? 0) && !over.some(({ room }) => room <= 0)) return { note };
    [target] = usable;
  } else if (spent) {
    [target] = usable;
  } else if (peers) {
    target = sooner(report, live, usable, state, now);
  }
  if (!target) return { note };

  const age = target.readAt === null ? null : now - target.readAt;
  if (peers && spent && typeof rotation.askIfUnreadSecs === 'number' && (age === null || age > rotation.askIfUnreadSecs)) {
    note.ask = { reason: 'unread', on: live.name, name: target.name, readAt: target.readAt, at: now };
    return { note, event: ['ask', { reason: 'unread', on: live.name, target: target.name }] };
  }
  const unread = age === null || age > FRESH_SECS;
  const early = over.filter(({ room }) => room > 0).map(({ resets }) => resets);
  const until = early.length > 0 ? Math.max(...early) : null;
  const why = spent ? readingsOf(over) : peers ? 'new-week' : 'primary-free';
  return { note, move: { from: live.name, to: target.name, back: !spent && !peers, newWeek: !spent && peers, email: state.email, unread, until, why } };
}

/** Switch when it is due. The move as `{ from, to, back, at }`, `back` for a return to the primary, or
 * null when nothing had to change. */
export function switchIfDue(paths, now = Math.floor(Date.now() / 1000)) {
  const rotation = readLineConfig(paths, null)?.rotation;
  if (modeOf(rotation) === 'off') return null;
  const idle = ({ move, note = {} }) => !move && Object.keys(note).length === 0;
  if (idle(judge(paths, rotation, now))) return null;

  const lock = `${paths.usageTried}.switch`;
  if (!takeLock(lock, LOCK_STALE_MS)) return null;
  try {
    // Another process may have switched while this one waited for the lock.
    const verdict = judge(paths, rotation, now);
    if (idle(verdict)) return null;
    const { move, note, event } = verdict;
    if (Object.keys(note).length > 0) updateRotationState(paths, note);
    if (event) logEvent(paths, rotation, ...event);
    if (!move) return null;

    const { from, to, back, newWeek, unread, until, why } = move;
    try {
      // Someone else signed in or switched to since: the readings are not about the live account.
      if (useAccount(paths, to, { onlyFrom: move.email ?? '' }).superseded) return null;
    } catch (error) {
      updateRotationState(paths, { failed: { target: to, at: now } });
      logEvent(paths, rotation, 'fail', { from, to, why: JSON.stringify(error.message) });
      return null;
    }
    const moved = { from, to, back, at: now };
    updateRotationState(paths, { moved: { ...moved, newWeek, unread, until }, failed: null, ask: null });
    logEvent(paths, rotation, 'switch', { from, to, read: why });
    return moved;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** One background round: new readings, the switch they ask for, the outlook after it, and the mail that is due. */
export async function keepUp(paths) {
  await refreshReadings(paths);
  try {
    switchIfDue(paths);
  } finally {
    publishOutlook(paths);
  }
  startMails(paths);
}
