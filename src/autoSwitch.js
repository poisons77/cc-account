import fs from 'node:fs';

import { authStatus, EXPIRY_URGENT_MS, loggedInEmail, useAccount } from './accounts.js';
import { fuelReport } from './fuelReport.js';
import { takeLock } from './lock.js';
import { rotationQuestion, readLineConfig } from './rotationConfig.js';
import { readRotationState, updateRotationState } from './rotationState.js';
import { inRotation, modeOf } from './settings.js';

/**
 * Leave the live account once it stands at its switching limit, on cc-account's own readings: no
 * status line has to be on screen, so headless sessions and other programs' use count too. It runs
 * after each reading, started by a session's minute poll or by a program connected over MCP.
 */
// The status line decides on its render on the same limits: a switch either of them made is left
// alone this long, so the two never act on the same moment.
const SETTLE_SECS = 2 * 60;
// Older readings than this say too little to move every session on.
const FRESH_SECS = 15 * 60;
const LOCK_STALE_MS = 60 * 1000;

/** The account to move to, or null: the plan's next one, or the other one of a primary and its fallback. */
function nextAccount(rotation, report, live, now) {
  const usable = (name) => {
    const entry = report.accounts.find((account) => account.name === name);
    if (!entry || entry.name === live.name || entry.refused || entry.full || now - entry.readAt > FRESH_SECS) return false;
    return entry.loginEndsAt === null || entry.loginEndsAt - now > EXPIRY_URGENT_MS / 1000;
  };
  if (modeOf(rotation) === 'primary-fallback') {
    const goesBack = live.name === rotation.fallback;
    const target = goesBack ? rotation.primary : rotation.fallback;
    return (goesBack || live.full) && usable(target) ? target : null;
  }
  if (!live.full) return null;
  const planned = report.stages.filter((stage) => stage.kind === 'use').map((stage) => stage.account);
  return [...planned, ...report.accounts.map((account) => account.name)].find(usable) ?? null;
}

/** Switch when it is due. The move as `{ from, to, back, at }`, `back` for
 * a return to the primary, or null when nothing had to change. */
export function switchIfDue(paths, now = Math.floor(Date.now() / 1000)) {
  const rotation = readLineConfig(paths, null)?.rotation;
  if (!rotation || modeOf(rotation) === 'off') return null;

  const due = () => {
    const state = readRotationState(paths);
    if (now - (state.switchedAt ?? 0) < SETTLE_SECS) return null;
    // The rotation stopped to ask a person: answering is theirs.
    if (rotationQuestion(paths, state.active ?? null)) return null;
    const report = fuelReport(paths, { now });
    const live = report.accounts.find((account) => account.active);
    if (!live || !inRotation(rotation, live.name) || now - (live.readAt ?? 0) > FRESH_SECS) return null;
    const to = nextAccount(rotation, report, live, now);
    return to && { from: live.name, to, back: !live.full, email: state.email };
  };
  if (!due()) return null;

  const lock = `${paths.usageTried}.switch`;
  if (!takeLock(lock, LOCK_STALE_MS)) return null;
  try {
    // Another process may have switched while this one waited for the lock.
    const move = due();
    // Signed in by hand as someone else since: the readings are not about the live account.
    if (!move || loggedInEmail(authStatus()) !== move.email) return null;
    useAccount(paths, move.to);
    const moved = { from: move.from, to: move.to, back: move.back, at: now };
    updateRotationState(paths, { moved });
    return moved;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}
