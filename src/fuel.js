/**
 * How much to use now, and on which account. Everything is in percent of one account's week, the
 * unit Anthropic reports, and in percent per hour. The pace comes from what has to be used by when:
 * every week, free weekly reset and boost of the next two weeks is an amount with a deadline. Which
 * account is used when comes from playing the days forward at that pace: each account is used up to its
 * bar (see `RESET_BAR`), a free weekly reset is taken when the account is used up, or at its deadline, and
 * a week that ends starts full again.
 */
import { spending } from './trail.js';

const HOUR = 3600;
/**
 * How far an account with an unused free weekly reset is used, whatever its own bar: the reset gives
 * everything back, so what the bar keeps would be thrown away. The last percent stays, so a session
 * moves on before a turn is cut off.
 */
export const RESET_BAR = 99;
const WEEK = 7 * 86400;
const STEP = HOUR / 4;
// Far enough to hold the next whole week of every account.
const LOOK_AHEAD = 2 * WEEK;
// Beyond this pace no real use exists; it only bounds the search.
const FASTEST = 64;
const SEARCH_ROUNDS = 24;
// Paces closer than this read the same, so they are one.
const SAME_PACE = 0.05;
const SLACK = 0.98;
const EPSILON = 1e-6;

const barNow = (account, at) => {
  const own = account.bar(account.resets - at);
  return account.resetBy > at ? Math.max(own, RESET_BAR) : own;
};

/**
 * By when a week is best used up: its end, or the end of a boost that covers at least half of it, after
 * which the same percent buys less work. A week begun later than that is not rushed: it has to last.
 */
const weekGoal = ({ boostUntil }, resets) => (boostUntil && boostUntil < resets && boostUntil >= resets - WEEK / 2 ? boostUntil : resets);

/** When the account loses something: at its reset's deadline while it still has one, or its week's goal. */
const lossAt = (state) => Math.min(state.resetBy ?? Infinity, weekGoal(state, state.resets));

/**
 * Play the days from `now` to `until`, `rateAt` giving the pace at each moment. Returns `dryAt`, the
 * first moment with nothing left to use (null when there is none), and `stages`: which account is used
 * when, when each free reset is taken, and when an account starts a new week.
 */
function play(accounts, rateAt, now, until) {
  const states = accounts.map((account) => ({ ...account }));
  const stages = [];
  let dryAt = null;

  const left = (state, at) => {
    if (at < (state.blockedUntil ?? 0)) return 0;
    return Math.max(0, Math.min(barNow(state, at) - state.used, state.model ? state.model.left : Infinity));
  };
  const takeReset = (state, at) => {
    state.used = 0;
    state.resetBy = null;
    stages.push({ kind: 'reset', account: state.name, from: at });
  };

  for (let at = now; at < until; at += STEP) {
    for (const state of states) {
      while (state.resets <= at) {
        stages.push({ kind: 'week', account: state.name, from: state.resets });
        state.used = 0;
        state.resets += WEEK;
        if (state.model) state.model = { ...state.model, left: state.model.share };
      }
      // A used-up account gains nothing by waiting for a deadline inside its week, and a person has to
      // take the reset: the sooner it is due, the safer.
      const usedUp = state.resetBy < state.resets && state.used >= barNow(state, at) - EPSILON && at >= (state.blockedUntil ?? 0);
      if (state.resetBy && state.used > 0 && (usedUp || state.resetBy <= at + STEP)) takeReset(state, at);
    }

    let need = (rateAt(at) * STEP) / HOUR;
    while (need > EPSILON) {
      let [pick] = states.filter((state) => left(state, at) > EPSILON).sort((a, b) => lossAt(a) - lossAt(b) || a.resets - b.resets);
      if (!pick) {
        [pick] = states
          .filter((state) => state.resetBy && at >= (state.blockedUntil ?? 0) && state.used > 0 && !(state.model?.left <= EPSILON))
          .sort((a, b) => a.resetBy - b.resetBy);
        if (!pick) {
          dryAt ??= at;
          break;
        }
        takeReset(pick, at);
        continue;
      }
      const stage = stages.findLast(({ kind }) => kind === 'use');
      if (stage?.account !== pick.name) {
        const goal = weekGoal(pick, pick.resets);
        const reason = pick.resetBy && pick.resetBy < goal ? 'free-reset' : goal < pick.resets ? 'boost-ends-first' : 'week-ends-first';
        stages.push({ kind: 'use', account: pick.name, from: at, reason });
      }
      const taken = Math.min(need, left(pick, at));
      pick.used += taken;
      if (pick.model) pick.model = { ...pick.model, left: pick.model.left - taken };
      need -= taken;
    }
  }
  return { dryAt, stages };
}

/**
 * What one account has to give, as `{ from, by, amount }`: percent that exists from `from` and is lost,
 * or worth less, after `by`. A week holding a free reset gives twice: once before the reset's deadline,
 * once more before its end. `resetNow` takes the reset at once.
 */
function amountsOf(account, now, until, resetNow) {
  const amounts = [];
  let { used, resetBy } = account;
  for (let resets = account.resets; ; resets += WEEK) {
    const first = resets === account.resets;
    const from = first ? Math.max(now, account.blockedUntil ?? 0) : resets - WEEK;
    const by = weekGoal(account, resets);
    if (by > until || from >= until) return amounts;
    let model = account.model ? (first ? account.model.left : account.model.share) : Infinity;
    const give = (amount, deadline) => {
      const given = Math.max(0, Math.min(amount, model));
      model -= given;
      if (given > EPSILON && deadline > from) amounts.push({ from, by: deadline, amount: given });
    };
    if (resetBy && (resetBy <= resets || (first && resetNow))) {
      if (!(first && resetNow)) give(barNow(account, Math.max(from, resetBy - 1)) - used, Math.min(resetBy, by));
      used = 0;
      resetBy = null;
    }
    give((resetBy ? Math.max(account.bar(0), RESET_BAR) : account.bar(0)) - used, by);
    used = 0;
  }
}

/**
 * The steadiest paces that use every amount in time, as `{ from, until, rate }` in order: the tightest
 * stretch sets its own pace, then the tightest of what remains, and so on. An amount to come never
 * raises the pace of the days before it exists.
 */
function pacesFor(amounts) {
  const paces = [];
  const openBetween = (from, until) => {
    const open = [];
    let at = from;
    for (const pace of paces.filter((entry) => entry.until > from && entry.from < until)) {
      if (pace.from > at) open.push([at, pace.from]);
      at = pace.until;
    }
    if (at < until) open.push([at, until]);
    return open;
  };
  let left = amounts;
  while (left.length > 0) {
    let tightest = null;
    for (const from of new Set(left.map((entry) => entry.from))) {
      for (const until of new Set(left.map((entry) => entry.by))) {
        const inside = left.filter((entry) => entry.from >= from && entry.by <= until);
        if (inside.length === 0) continue;
        const open = openBetween(from, until);
        const secs = open.reduce((sum, [start, end]) => sum + end - start, 0);
        const rate = (inside.reduce((sum, { amount }) => sum + amount, 0) * HOUR) / secs;
        if (!tightest || rate > tightest.rate) tightest = { rate, open, inside };
      }
    }
    paces.push(...tightest.open.map(([from, until]) => ({ from, until, rate: tightest.rate })));
    paces.sort((a, b) => a.from - b.from);
    left = left.filter((entry) => !tightest.inside.includes(entry));
  }
  return paces;
}

/** Neighbouring paces that read the same, joined. */
const joined = (paces) =>
  paces.reduce((all, pace) => {
    const last = all.at(-1);
    if (last && last.until === pace.from && Math.abs(last.rate - pace.rate) < SAME_PACE) last.until = pace.until;
    else all.push({ ...pace });
    return all;
  }, []);

/** The border between paces that pass `test` and paces that do not, `passes` being the side kept. */
function search(low, high, test) {
  let [passes, fails] = [low, high];
  for (let round = 0; round < SEARCH_ROUNDS; round += 1) {
    const middle = (passes + fails) / 2;
    if (test(middle)) passes = middle;
    else fails = middle;
  }
  return passes;
}

/**
 * The fastest pace worth keeping now: `steady`, the one that lasts at one speed throughout, or a faster one
 * for quota a reset is about to take away, which nobody has later whatever is spared now. The days after it go
 * on at the slower paces their own quota gives, and it never goes so fast that they run dry. A boost's end takes
 * nothing away, so it does not count here. What is lost within the hour is asked for as if over a whole one.
 */
function fastestNow(accounts, steady, amountsWith, now, until) {
  const paces = joined(pacesFor(amountsWith(accounts.map((account) => ({ ...account, boostUntil: null })))));
  const [{ rate, until: changes }] = paces;
  const wanted = Math.min(FASTEST, rate * Math.min(1, (changes - now) / HOUR));
  if (wanted <= steady) return steady;
  // The play moves in quarter hours, so a plan that fits to the minute needs a little slack.
  const later = (at) => (paces.find((pace) => at < pace.until)?.rate ?? 0) * SLACK;
  return search(steady, wanted, (first) => play(accounts, (at) => (at < changes ? first : later(at)), now, until).dryAt === null);
}

/**
 * The plan for `accounts`, each `{ name, used, resets, bar, resetBy, boostUntil, blockedUntil, model }`: `bar`
 * gives the percent it may reach for the seconds left in its week, `resetBy` is the deadline of a
 * free weekly reset, `boostUntil` the end of a boost such as 2x use, `model` is `{ left, share }` when the plan is for a model with its own limit.
 *
 * - `rate`: the steady pace now that loses nothing, or `most` when even that loses something.
 * - `paces`: that pace over the days to come, as `{ from, until, rate }`.
 * - `most`: the fastest pace now that never runs dry before the last of today's weeks ends, see `fastestNow`.
 * - `stages`: which account to use when at those paces, when to take each free reset, and when a week
 *   starts, until the last of today's weeks ends.
 * - `freeAt`: with nothing to use now, when there is again; null otherwise.
 */
export function fuelPlan(accounts, now) {
  const none = { rate: 0, most: 0, paces: [], stages: [], until: null, freeAt: null };
  if (accounts.length === 0) return none;
  const until = Math.max(...accounts.map((account) => account.resets));

  if (play(accounts, () => EPSILON * 10, now, now + STEP).dryAt !== null) {
    const opens = (account) => (account.used < barNow(account, now) ? (account.blockedUntil ?? account.resets) : account.resets);
    return { ...none, freeAt: Math.min(...accounts.map(opens)) };
  }
  const steady = search(0, FASTEST, (rate) => play(accounts, () => rate, now, until).dryAt === null);

  // With only free resets left, one is taken at once: the one the play picks first.
  const [first] = play(accounts, () => EPSILON * 10, now, now + STEP).stages;
  const resetNow = first.kind === 'reset' ? first.account : null;
  const amountsWith = (some) => some.flatMap((account) => amountsOf(account, now, now + LOOK_AHEAD, account.name === resetNow));
  const paces = joined(pacesFor(amountsWith(accounts)));
  const most = fastestNow(accounts, steady, amountsWith, now, until);
  // What cannot all be used in time is not chased past the pace that lasts.
  if (paces[0].rate > most) paces[0].rate = most;
  const rateAt = (at) => paces.find((pace) => at < pace.until)?.rate ?? 0;
  return { rate: paces[0].rate, most, paces, stages: play(accounts, rateAt, now, until).stages, until, freeAt: null };
}

/**
 * How fast all accounts together were used over the last hour, in percent per hour, from their
 * trails of `[unix seconds, percent]`; null while no trail reaches back that far.
 */
export function pace(trails, now) {
  const rates = trails.flatMap((trail) => {
    const start = trail.findLastIndex(([at]) => at <= now - HOUR);
    if (start < 0) return [];
    const recent = trail.slice(start);
    const span = Math.max(HOUR, recent.at(-1)[0] - recent[0][0]);
    const used = spending(recent).reduce((sum, { spent }) => sum + spent, 0);
    return [(used * HOUR) / span];
  });
  return rates.length === 0 ? null : rates.reduce((sum, rate) => sum + rate, 0);
}
