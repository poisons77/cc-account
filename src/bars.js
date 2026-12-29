import { RESET_BAR } from './fuel.js';
import { projectWall } from './statusline/burn.js';

/**
 * The rotation's rule, read: which accounts take part, and up to what percent of each window one may
 * be used. Pure, and light enough for the status line, so every part judges by the same limits.
 */

// What the rotation does when a key is absent.
const DEFAULT_AT = 95;
export const DEFAULT_LATE_WITHIN = 36 * 3600;
export const DEFAULT_GRACE = 60;
// What is left of a week in its last hours is lost at the reset, so every account is used further then.
export const LAST_SECS = 5 * 3600;
export const DEFAULT_LAST_AT = 99;

// Two sources give the reset of one window within a moment of each other.
const SAME_RESET_SECS = 60;

/**
 * Every watched window as `{ key: { at, lateAt?, lateWithinSecs?, lastAt? } }`, from any of the shapes
 * the rotation accepts: `bucket`, a `buckets` list, or a `buckets` object of numbers or objects. `lastAt`
 * is the weekly bar in the last `LAST_SECS`: `DEFAULT_LAST_AT` when left out, none when false.
 */
export function windowsOf(rotation) {
  const at = typeof rotation?.at === 'number' ? rotation.at : DEFAULT_AT;
  const buckets = rotation?.buckets;
  if (buckets && typeof buckets === 'object' && !Array.isArray(buckets)) {
    return Object.fromEntries(
      Object.entries(buckets).map(([key, spec]) => [
        key,
        spec && typeof spec === 'object' ? { at, ...spec } : { at: typeof spec === 'number' ? spec : at },
      ]),
    );
  }
  if (Array.isArray(buckets) && buckets.length) return Object.fromEntries(buckets.map((key) => [key, { at }]));
  return { [rotation?.bucket ?? 'five_hour']: { at } };
}

/** One account's own bars from `perAccount`, as `{ key: { at?, lateAt?, lateWithinSecs?, lastAt? } }`. */
export function overridesOf(rotation, name) {
  const own = rotation?.perAccount?.[name];
  if (!own || typeof own !== 'object') return {};
  return Object.fromEntries(
    Object.entries(own).map(([key, spec]) => [
      key,
      spec && typeof spec === 'object' ? { ...spec } : typeof spec === 'number' ? { at: spec } : {},
    ]),
  );
}

export function modeOf(rotation) {
  if (!rotation || rotation.enabled === false) return 'off';
  if (Array.isArray(rotation.accounts) && rotation.accounts.length > 1) return 'peers';
  if (rotation.primary && rotation.fallback) return 'primary-fallback';
  return 'off';
}

/** The accounts the rotation draws on, in the order the config names them. */
export function membersOf(rotation, mode = modeOf(rotation)) {
  if (mode === 'peers') return rotation.accounts;
  if (mode === 'primary-fallback') return [rotation.primary, rotation.fallback];
  return [];
}

/** Whether the rotation may use the account: every one, unless a list or a pair names others. */
export const inRotation = (rotation, name) => {
  const members = membersOf(rotation);
  return members.length === 0 || members.includes(name);
};

/**
 * Up to what percent of a window an account may be used, as a function of the seconds left in it:
 * its own bar where it sets one, else the shared one, and 100 for a window rotation does not watch.
 */
export function barOf(rotation, name, key) {
  const shared = rotation && windowsOf(rotation)[key];
  if (!shared) return () => 100;
  const { at, lateAt, lateWithinSecs = DEFAULT_LATE_WITHIN, lastAt = DEFAULT_LAST_AT } = { ...shared, ...overridesOf(rotation, name)[key] };
  // A bar set to false is none, and never lowers another.
  const late = lateAt === undefined ? at : Math.max(at, lateAt);
  const last = key === 'seven_day' ? Math.max(at, lastAt) : at;
  return (secsLeft) => Math.max(secsLeft <= lateWithinSecs ? late : at, secsLeft <= LAST_SECS ? last : at);
}

/**
 * How far each running window of an account is from its bar: `{ key, used, resets, room }`, with
 * `room` zero or less at the bar. A free weekly reset ending at `resetUntil` gives the whole week
 * back, so until then the weekly bar is `RESET_BAR`.
 */
export function windowRooms(rotation, name, windows, now, resetUntil = null) {
  return Object.entries(windows ?? {}).flatMap(([key, window]) => {
    if (!(window?.resets > now)) return [];
    const own = barOf(rotation, name, key)(window.resets - now);
    const bar = key === 'seven_day' && resetUntil > now ? Math.max(own, RESET_BAR) : own;
    return [{ key, used: window.used, resets: window.resets, room: bar - window.used }];
  });
}

/**
 * The windows of an account that say to leave it now: at their bar or, with `switchAheadSecs` set
 * and the burn `history`, about to reach 100% within that time. The second kind exists because a
 * long run can use the last percent between two readings, and its turn then dies on the limit.
 */
export function windowsOver(rotation, name, windows, { now, resetUntil = null, history = null }) {
  const ahead = rotation?.switchAheadSecs;
  return windowRooms(rotation, name, windows, now, resetUntil).filter(({ key, used, resets, room }) => {
    if (room <= 0) return true;
    if (typeof ahead !== 'number' || !windowsOf(rotation)[key]) return false;
    // The history names no account: after a switch it still describes the one before, with another reset.
    const series = history?.[key];
    if (!series?.length || Math.abs(series.at(-1).r - resets) > SAME_RESET_SECS) return false;
    const wall = projectWall({ used_percentage: used, resets_at: resets }, series, now);
    return Boolean(wall?.beforeReset) && wall.secondsToWall <= ahead;
  });
}
