/**
 * How much to use now, and on which account. Everything is in percent of one account's week, the
 * unit Anthropic reports, and in percent per hour. The answer comes from playing the coming days
 * forward at a steady pace: each account is used up to its bar (see `RESET_BAR`), a free weekly reset is taken when
 * nothing else is left or at its deadline, and a week that ends starts full again.
 */
const HOUR = 3600;
/**
 * How far an account with an unused free weekly reset is used, whatever its own bar: the reset gives
 * everything back, so what the bar keeps would be thrown away. The last percent stays, so a session
 * moves on before a turn is cut off. cc-pace switches at the same number (`FREE_RESET_AT`).
 */
export const RESET_BAR = 99;
const WEEK = 7 * 86400;
const STEP = HOUR / 4;
// Beyond this pace no real use exists; it only bounds the search.
const FASTEST = 64;
const SEARCH_ROUNDS = 24;
// Percent left unused that still counts as nothing lost: rounding and the quarter-hour steps.
const NEGLIGIBLE = 1;
const EPSILON = 1e-6;

const barNow = (account, at) => {
  const own = account.bar(account.resets - at);
  return account.resetBy > at ? Math.max(own, RESET_BAR) : own;
};

/** When the account loses something: at its reset's deadline while it still has one, or its week's end. */
const lossAt = (state) => Math.min(state.resetBy ?? Infinity, state.resets);

/**
 * Play the days from `now` to `until` at `rate`. Returns `dryAt`, the first moment with nothing left
 * to use (null when there is none), `lost`, the percent of today's weeks and free resets left unused,
 * and `stages`, which account is used when and when each free reset is taken.
 */
function play(accounts, rate, now, until) {
  const states = accounts.map((account) => ({ ...account, firstWeek: true }));
  const stages = [];
  let lost = 0;

  const left = (state, at) => {
    if (at < (state.blockedUntil ?? 0)) return 0;
    return Math.max(0, Math.min(barNow(state, at) - state.used, state.model ? state.model.left : Infinity));
  };
  const takeReset = (state, at) => {
    lost += left(state, at);
    state.used = 0;
    state.resetBy = null;
    stages.push({ kind: 'reset', account: state.name, from: at });
  };

  for (let at = now; at < until; at += STEP) {
    for (const state of states) {
      while (state.resets <= at) {
        if (state.firstWeek) lost += left(state, state.resets - 1);
        state.firstWeek = false;
        state.used = 0;
        state.resets += WEEK;
        if (state.model) state.model = { ...state.model, left: state.model.share };
      }
      if (state.resetBy && state.resetBy <= at + STEP && state.used > 0) takeReset(state, at);
    }

    let need = (rate * STEP) / HOUR;
    while (need > EPSILON) {
      let [pick] = states.filter((state) => left(state, at) > EPSILON).sort((a, b) => lossAt(a) - lossAt(b) || a.resets - b.resets);
      if (!pick) {
        [pick] = states
          .filter((state) => state.resetBy && at >= (state.blockedUntil ?? 0) && state.used > 0 && !(state.model?.left <= EPSILON))
          .sort((a, b) => a.resetBy - b.resetBy);
        if (!pick) return { dryAt: at, lost, stages };
        takeReset(pick, at);
        continue;
      }
      const stage = stages.at(-1);
      if (stage?.kind !== 'use' || stage.account !== pick.name) {
        const reason = pick.resetBy && pick.resetBy < pick.resets ? 'free-reset' : 'week-ends-first';
        stages.push({ kind: 'use', account: pick.name, from: at, reason });
      }
      const taken = Math.min(need, left(pick, at));
      pick.used += taken;
      if (pick.model) pick.model = { ...pick.model, left: pick.model.left - taken };
      need -= taken;
    }
  }
  return { dryAt: null, lost, stages };
}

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
 * The plan for `accounts`, each `{ name, used, resets, bar, resetBy, blockedUntil, model }`: `bar`
 * gives the percent it may reach for the seconds left in its week, `resetBy` is the deadline of a
 * free weekly reset, `model` is `{ left, share }` when the plan is for a model with its own limit.
 *
 * - `rate`: the slowest pace that loses nothing, or `most` when even that loses something.
 * - `most`: the fastest pace that never runs dry before the last of today's weeks ends.
 * - `stages`: which account to use when at `rate`, and when to take each free reset.
 * - `freeAt`: with nothing to use now, when there is again; null otherwise.
 */
export function fuelPlan(accounts, now) {
  const none = { rate: 0, most: 0, stages: [], until: null, freeAt: null };
  if (accounts.length === 0) return none;
  const until = Math.max(...accounts.map((account) => account.resets));

  if (play(accounts, EPSILON * 10, now, now + STEP).dryAt !== null) {
    const opens = (account) => (account.used < barNow(account, now) ? (account.blockedUntil ?? account.resets) : account.resets);
    return { ...none, freeAt: Math.min(...accounts.map(opens)) };
  }
  const most = search(0, FASTEST, (rate) => play(accounts, rate, now, until).dryAt === null);
  // The least that can be lost at any pace that never runs dry, so an unavoidable loss is not chased.
  const enough = (rate) => play(accounts, rate, now, until + STEP).lost <= NEGLIGIBLE;
  const rate = enough(most) ? search(most, 0, enough) : most;
  return { rate, most, stages: play(accounts, rate, now, until).stages, until, freeAt: null };
}

/**
 * How fast all accounts together were used over the last hour, in percent per hour, from their
 * trails of `[unix seconds, percent]`; null while no trail reaches back that far. A percentage that
 * fell is a new week or a reset, and what it shows was used since.
 */
export function pace(trails, now) {
  const rates = trails.flatMap((trail) => {
    const start = trail.findLastIndex(([at]) => at <= now - HOUR);
    if (start < 0) return [];
    const recent = trail.slice(start);
    const span = Math.max(HOUR, recent.at(-1)[0] - recent[0][0]);
    const used = recent.slice(1).reduce((sum, [, percent], index) => {
      const before = recent[index][1];
      return sum + (percent >= before ? percent - before : percent);
    }, 0);
    return [(used * HOUR) / span];
  });
  return rates.length === 0 ? null : rates.reduce((sum, rate) => sum + rate, 0);
}
