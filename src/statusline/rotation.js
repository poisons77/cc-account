// The rotation as the status line sees it: what to show of it, the readings it hands over, and when to
// wake the part that decides. That part is src/autoSwitch.js, in a process of its own.

import { DEFAULT_GRACE, inRotation, modeOf, windowsOver } from '../bars.js';
import { holdOf, rotationOutlook } from '../rotationConfig.js';
import { readRotationState } from '../rotationState.js';
import { WAKE_EVERY_MS, wake } from '../wake.js';
import { historyPath, readHistory } from './burn.js';
import { fileReadings, savedReading } from './readings.js';

// An account at its limit is acted on this soon, instead of at the next regular round.
const URGENT_MS = 30 * 1000;
// How long a switch, or one that failed, stays on the line.
const RECEIPT_SECS = 120;
const FAILURE_SECS = 300;

const unixNow = () => Math.floor(Date.now() / 1000);

const shortTime = (secs) => {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d${h}h`;
  return h > 0 ? `${h}h${m}m` : `${m}m`;
};

// U+27F3 renders as a missing glyph in common terminal fonts, so the marks below stay within
// characters those fonts actually carry. `ascii: true` drops to plain text for the rest.
const GLYPHS = {
  unicode: { back: '↩', done: '✓', warn: '!' },
  ascii: { back: '<-', done: 'ok', warn: '!' },
};

/** What was last published: the live account's record, and the outlook while it is recent. */
export function readPublished(paths, now = unixNow()) {
  const outlook = rotationOutlook(paths, now);
  return { live: readRotationState(paths) ?? {}, ranking: outlook?.accounts ?? [], forecast: outlook?.forecast ?? null };
}

/** The rotation's place on the line, or null when there is nothing to say. */
export function rotationText(rotation, { live, ranking }, now = unixNow()) {
  const g = rotation.ascii ? GLYPHS.ascii : GLYPHS.unicode;
  const { active, ask, failed, moved } = live;

  // A switch that did not happen is worth more of the line than any receipt.
  if (failed && now - failed.at < FAILURE_SECS) return `${g.warn} switch to ${failed.target} failed`;

  // Rotation has stopped and waits for a person: nothing else matters more.
  if (ask && ask.on === active) {
    if (ask.reason === 'spent') return `${g.warn} ${ask.name} already at ${ask.used}% · pick an account`;
    const age = typeof ask.readAt === 'number' ? `last read ${shortTime(now - ask.readAt)} ago` : 'never read';
    return `${g.warn} ${ask.name} ${age} · switch?`;
  }

  const hold = holdOf(ranking, now);
  if (hold?.next) return `${g.warn} all limited · ${hold.next.name} in ${shortTime(hold.next.at - now)}`;

  if (moved?.to === active && now - moved.at < RECEIPT_SECS) return `${g.done} ${moved.back ? 'back ' : ''}on ${active}`;

  if (modeOf(rotation) === 'primary-fallback' && active === rotation.fallback) {
    const freeAt = ranking.find((account) => account.name === rotation.primary)?.freeAt;
    const secs = (freeAt ?? 0) + (rotation.returnGraceSeconds ?? DEFAULT_GRACE) - now;
    if (freeAt && secs > 0) return `${g.back} ${rotation.primary} in ${shortTime(secs)}`;
  }
  return null;
}

/**
 * After the line is written: file this render's readings, then wake the background check - at once
 * when the live account stands at its limit and something can be done about it, else every few minutes.
 */
export function handOver(paths, rotation, { live, ranking }, { limits, session, transcript, now = unixNow(), start = wake }) {
  fileReadings(paths.lineState, { limits, rotation, live, now, session, transcript });
  try {
    const { active } = live;
    if (!active) return;
    const history = typeof rotation.switchAheadSecs === 'number' ? readHistory(historyPath(paths.lineConfig)) : null;
    const { at, buckets } = savedReading(paths.lineState, active);
    const over = windowsOver(rotation, active, buckets, { now, resetUntil: live.resets?.[active], history });
    // Anthropic has since said there is room: idle sessions go on showing the numbers from before a reset.
    const outdated = ranking.some(({ name, eligible, readAt }) => name === active && eligible && readAt > at);
    const waiting = outdated || !inRotation(rotation, active) || live.ask?.on === active || holdOf(ranking, now) !== null;
    start(paths, over.length > 0 && !waiting ? URGENT_MS : WAKE_EVERY_MS);
  } catch {
    // The next render tries again.
  }
}
