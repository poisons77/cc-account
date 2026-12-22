// What the status line knows about each account's windows, kept in `rotation-state.json` beside the
// settings as `seen`, by account: `{ at, buckets: { [window]: { used, resets } } }`.
//
// Claude Code hands every render the `rate_limits` of the session's last reply, without saying whose
// they are, and an idle session repeats old ones for days. This file works out which account a reading
// belongs to and whether it is news. It decides nothing: src/usage.js puts these readings beside
// Anthropic's, and src/autoSwitch.js judges them.
//
// Nothing here may throw or block: this runs inside a synchronous statusline render.

import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { windowsOf } from '../bars.js';

// The windows every plan has; others count only when the rotation watches them.
const MAIN_WINDOWS = ['five_hour', 'seven_day'];

/**
 * How long after a switch a reading is not filed. `rate_limits` arrives with the last reply, so for a
 * render or two after a switch it still describes the account before it.
 */
const SETTLE_SECS = 120;

// Two readings of one window carry the same reset, give or take the payload's jitter.
const SAME_WINDOW_SECS = 300;

// A switch is an automatic one when the live account changed at the moment it was made.
const SAME_SWITCH_SECS = 60;

// A session that reported nothing new for this long is forgotten; its next reading counts as a
// first sight again.
const SESSION_KEEP_SECS = 7 * 86400;

const sameWindow = (a, b) => Math.abs(a - b) <= SAME_WINDOW_SECS;

/**
 * The saved state: `{}` when there is none yet, null when the file exists but cannot be read.
 * The caller must not write over a null: the file can hold the only readings of the other accounts.
 */
function readState(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT' ? {} : null;
  }
  try {
    const state = JSON.parse(text);
    return state && typeof state === 'object' ? state : null;
  } catch {
    return null;
  }
}

/**
 * Every session renders and writes this file, so a write lands whole or not at all: written beside
 * it, then renamed over it. A reader never sees half a file.
 */
function writeState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  try {
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Each known window the payload describes with a reset still ahead: `{ key, used, resets }`. */
function liveReadings(limits, keys, now) {
  return keys.flatMap((key) => {
    const limit = limits?.[key];
    if (!limit || typeof limit.used_percentage !== 'number' || !(limit.resets_at > now)) return [];
    return [{ key, used: limit.used_percentage, resets: limit.resets_at }];
  });
}

/** The other accounts whose saved, still running window the reading falls in. */
const ownersOf = (seen, active, { key, resets }, now) =>
  Object.entries(seen ?? {}).filter(([name, account]) => {
    const saved = account?.buckets?.[key];
    return name !== active && saved?.resets > now && sameWindow(saved.resets, resets);
  });

/**
 * Whether the payload describes another account than the active one.
 *
 * A session left idle since a switch keeps the numbers of the account it last spoke to. A window
 * cannot move before its reset, so a reading outside the active account's own saved, still running
 * window belongs to some other account - or to a reset granted early. It is taken as another account's
 * when it falls in that account's saved, still running window, at any use: use moves both ways, so its
 * level says nothing of whose it is. Anything else - a first reading, a new week - is taken as the
 * active account's.
 *
 * Except on the account an automatic switch has just `landed` on, whose first reading decides whether
 * to stop and ask: there, any reading in another account's saved window waits for the next one, since
 * the account just left is over its bar by definition and its numbers would read as this one spent.
 */
function foreignPayload(state, active, readings, landed, now) {
  return readings.some((reading) => {
    const own = state.seen?.[active]?.buckets?.[reading.key];
    if (own && own.resets > now && sameWindow(own.resets, reading.resets)) return false;
    if (!landed && (!own || own.resets <= now)) return false;
    return ownersOf(state.seen, active, reading, now).length > 0;
  });
}

/**
 * Files fresh readings of a payload that describes another account under that account: the one
 * other account whose saved window the reading falls in. Two candidates name nobody, and nothing
 * is filed.
 */
function fileElsewhere(state, active, readings, fresh, now) {
  let next = state;
  for (const reading of readings) {
    if (!fresh.has(reading.key)) continue;
    const owners = ownersOf(state.seen, active, reading, now);
    if (owners.length !== 1) continue;
    const [name] = owners[0];
    const { key, used, resets } = reading;
    next = { ...next, seen: { ...next.seen, [name]: { at: now, buckets: { ...next.seen[name].buckets, [key]: { used, resets } } } } };
  }
  return next;
}

/**
 * Which of this payload's readings arrived with a reply this session had not reported yet, and the
 * state with the session's report filed.
 *
 * Every open session redraws its status line on a timer, idle or not, with the `rate_limits` of its
 * own last reply - so a session idle for hours keeps reporting the numbers of that hour. A reading
 * is fresh only when it differs from what the same session reported before: an unchanged one is a
 * repeat, and a session seen for the first time may be such a repeat too.
 */
function trackSession(state, session, readings, now) {
  const sessions = state.sessions ?? {};
  const reported = sessions[session]?.readings ?? null;
  const fresh = new Set(
    readings
      .filter(({ key, used, resets }) => reported && !(reported[key]?.used === used && reported[key]?.resets === resets))
      .map(({ key }) => key),
  );
  const kept = Object.fromEntries(Object.entries(sessions).filter(([, s]) => now - (s?.at ?? 0) < SESSION_KEEP_SECS));
  const current = Object.fromEntries(readings.map(({ key, used, resets }) => [key, { used, resets }]));
  if (readings.length === 0 || JSON.stringify(reported) === JSON.stringify(current)) {
    const pruned = Object.keys(kept).length !== Object.keys(sessions).length;
    return { state: pruned ? { ...state, sessions: kept } : state, fresh };
  }
  return {
    state: { ...state, sessions: { ...kept, [session]: { ...kept[session], at: now, readings: current } } },
    fresh,
  };
}

// How much of a transcript's end is searched for its last reply and a stop on a limit.
const TRANSCRIPT_TAIL_BYTES = 64 * 1024;

/** The lines of the transcript's tail, last first, or [] when there is none to read. */
function transcriptTail(transcript) {
  if (typeof transcript !== 'string' || !transcript) return [];
  try {
    const fd = openSync(transcript, 'r');
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      return buffer.toString('utf8').split('\n').reverse();
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}

/** A transcript line parsed, or null: the first line of the tail is cut. */
function entryOf(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

const secondsOf = (timestamp) => Math.floor(Date.parse(timestamp) / 1000);

/**
 * The last turn this transcript lost to a usage limit: `{ key, resets, at }`, or null.
 *
 * A turn refused for the limit brings no `rate_limits` with it, so the payload keeps the numbers of
 * the reply before. Claude Code writes the refusal into the transcript, naming the window and its
 * reset - the account was at 100% of that window when it was written.
 */
function limitStop(tail) {
  const line = tail.find((l) => l.includes('"usage_limit_reached"'));
  const entry = line ? entryOf(line) : null;
  const info = entry?.apiErrorParams?.rate_limit_info;
  const at = secondsOf(entry?.timestamp);
  if (typeof info?.rateLimitType === 'string' && typeof info.resetsAt === 'number' && at > 0) {
    return { key: info.rateLimitType, resets: info.resetsAt, at };
  }
  return null;
}

/**
 * When the reply the payload's `rate_limits` came from was written, in unix seconds, or null when
 * the tail holds none.
 *
 * Claude Code reads the credentials on each request, so a reply written before the last switch
 * came from the account before it, however recently the session last rendered.
 */
function lastReplyAt(tail) {
  for (const line of tail) {
    if (!line.includes('"type":"assistant"') || line.includes('"usage_limit_reached"')) continue;
    const at = secondsOf(entryOf(line)?.timestamp);
    if (at > 0) return at;
  }
  return null;
}

/**
 * The payload's readings filed under the active account. Only a fresh reading replaces a saved window
 * still running, whichever way it moves: use can drop mid-window when the server lowers it. A repeated
 * one is filed only where nothing runs yet, or where it describes another window.
 */
function observe(state, active, readings, fresh, now) {
  const prior = state.seen?.[active]?.buckets;
  const buckets = { ...prior };
  for (const { key, used, resets } of readings) {
    const saved = prior?.[key];
    const repeat = saved?.resets > now && sameWindow(saved.resets, resets) && !fresh.has(key);
    if (!repeat) buckets[key] = { used, resets };
  }
  if (JSON.stringify(prior ?? {}) === JSON.stringify(buckets)) return state;
  return { ...state, seen: { ...state.seen, [active]: { at: now, buckets } } };
}

/** What is saved of an account: when it was read, and its windows by name. */
export const savedReading = (file, account) => readState(file)?.seen?.[account] ?? { at: 0, buckets: {} };

/**
 * File what this render's payload says, under the account it belongs to. `live` is the published
 * record of the live account; `session` the payload's `session_id`, which tells a session's news from
 * its repeats; `transcript` its `transcript_path`, read for a turn stopped on a limit.
 */
export function fileReadings(file, { limits, rotation, live, now, session = 'unknown', transcript }) {
  try {
    const { active, moved } = live;
    const switchedAt = live.switchedAt ?? 0;
    // A reply that lands while a switch settles is still news to the first render after it.
    if (!active || now - switchedAt < SETTLE_SECS) return;
    const stored = readState(file);
    // Mid-write by another session, or damaged: skip this render rather than replace it.
    if (stored === null) return;
    const state = stored;

    const keys = [...new Set([...MAIN_WINDOWS, ...Object.keys(windowsOf(rotation))])];
    const tail = transcriptTail(transcript);
    // A turn stopped on a limit since the last switch is the active account at 100% of that window,
    // whatever the payload still repeats from the reply before.
    const found = limitStop(tail);
    const stop = found && found.at >= switchedAt && found.resets > now && keys.includes(found.key) ? found : null;
    const told = stop ? { ...limits, [stop.key]: { used_percentage: 100, resets_at: stop.resets } } : limits;

    const readings = liveReadings(told, keys, now);
    let { state: next, fresh } = trackSession(state, session, readings, now);
    const replyAt = lastReplyAt(tail);
    const predates = !stop && replyAt !== null && replyAt < switchedAt;
    const landed = moved?.to === active && Math.abs(switchedAt - moved.at) <= SAME_SWITCH_SECS && (state.seen?.[active]?.at ?? 0) < switchedAt;

    if (predates || foreignPayload(state, active, readings, landed, now)) {
      next = fileElsewhere(next, active, readings, fresh, now);
    } else {
      // Filed once per stop: a session seen for the first time still reports a stop as news.
      if (stop && next.sessions?.[session]?.stopAt !== stop.at) {
        fresh = new Set([...fresh, stop.key]);
        next = { ...next, sessions: { ...next.sessions, [session]: { ...next.sessions?.[session], at: now, stopAt: stop.at } } };
      }
      next = observe(next, active, readings, fresh, now);
    }
    if (next !== state) writeState(file, next);
  } catch {
    // The line renders whether or not the disk cooperates.
  }
}
