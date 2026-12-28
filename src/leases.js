import fs from 'node:fs';
import path from 'node:path';

import { accountDir, listAccounts } from './accounts.js';
import { fuelReport } from './fuelReport.js';
import { readJsonOr, writeJsonAtomic } from './jsonFile.js';
import { assertLaneServes, laneDir, laneStatus } from './lanes.js';
import { shareWithLane } from './laneShare.js';
import { withLock } from './lock.js';
import { boostOf, listOffers } from './offers.js';
import { spending } from './trail.js';

/**
 * Which account each piece of another program's work runs on. A program asks for one before a turn,
 * runs `claude` with the config dir it gets, and gives it back after, with what the turn cost. The
 * account of a lease never changes; the next turn asks again and may get another.
 *
 * `leases.json` holds `leases`, `homes` (the account each piece of work last ran on), `takes` (the pace each program says it uses) and `costs` (what turns
 * cost, divided by the boost they ran under, from which the price of one percent is learned). It is internal: no other program reads it.
 */
const LEASE_SECS = 5 * 60;
const TAKE_SECS = 10 * 60;
const COSTS_SECS = 7 * 86400;
const HOME_SECS = 7 * 86400;
// Below this rise the percentage is too coarse to price.
const PRICED_FROM_PERCENT = 5;
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const unixNow = () => Math.floor(Date.now() / 1000);

/** The file with everything that has ended left out. */
export function readLeases(paths, now = unixNow()) {
  const { leases = [], homes = {}, takes = {}, costs = [] } = readJsonOr(paths.leases, {}) ?? {};
  return {
    leases: leases.filter((lease) => lease.endsAt > now),
    homes: Object.fromEntries(Object.entries(homes).filter(([, home]) => now - home.at < HOME_SECS)),
    takes: Object.fromEntries(Object.entries(takes).filter(([, take]) => take.until > now)),
    costs: costs.filter((cost) => now - cost.at < COSTS_SECS),
  };
}

/** Change the file alone among all processes; `change` edits the state in place and returns the answer. */
function editLeases(paths, now, change) {
  fs.mkdirSync(path.dirname(paths.leases), { recursive: true });
  return withLock(`${paths.leases}.lock`, () => {
    const state = readLeases(paths, now);
    const answer = change(state);
    writeJsonAtomic(paths.leases, state);
    return answer;
  });
}

const isLease = (work, turn) => (lease) => lease.work === work && lease.turn === turn;
const refuse = (refused, text, freeAt = null) => ({ granted: false, refused, text, freeAt });

/** Why the lane of `name` cannot run work, or null. */
function laneRefusal(paths, name) {
  if (!laneStatus(paths, name)) return refuse('no-lane', `'${name}' has no login of its own for this. Sign it in: cc-account lane ${name}`);
  try {
    assertLaneServes(paths, name);
  } catch (error) {
    return refuse('lane-shut', error.message);
  }
  const { expiresAt } = laneStatus(paths, name);
  if (expiresAt !== null && expiresAt <= Date.now()) return refuse('login-ended', `The lane of '${name}' has expired. Sign it in: cc-account lane ${name}`);
  return null;
}

/**
 * The account for a turn: the named one unless it is truly full, else
 * `home`, where the work ran before, until that is full, else the plan's first that can run it. */
function chooseAccount(paths, { account, home, model, now }) {
  if (account) {
    if (!listAccounts(paths).some(({ name }) => name === account)) return refuse('not-saved', `Unknown account '${account}'.`);
    const week = fuelReport(paths, { now }).accounts.find(({ name }) => name === account)?.week;
    if (week?.used >= 100) return refuse('full', `'${account}' has used its whole week.`, week.resets);
    return laneRefusal(paths, account) ?? { account };
  }
  const report = fuelReport(paths, { model, now });
  const entryOf = (name) => report.accounts.find((candidate) => candidate.name === name);
  const planned = [...new Set(report.stages.filter((stage) => stage.kind === 'use').map((stage) => stage.account))];
  const inOrder = planned.includes(home) ? [home, ...planned.filter((name) => name !== home)] : planned;
  let refusal = null;
  for (const name of inOrder) {
    // In the plan for later, once it is empty again.
    if (entryOf(name).full) continue;
    const shut = laneRefusal(paths, name);
    if (!shut) return { account: name };
    refusal ??= shut;
  }
  return refusal ?? refuse('nothing-free', 'No account can take work now.', report.freeAt);
}

/**
 * Bring a conversation to the config dir `dir`, so `claude --resume` finds it there: its newest copy
 * among the live config dir and every lane. True when it was brought from another account's dir.
 */
function bringSession(paths, session, dir) {
  if (!SESSION_ID.test(session)) throw new Error('A session is given by its id, as Claude Code reports it.');
  const roots = [paths.configDir, ...listAccounts(paths).map(({ name }) => laneDir(paths, name))];
  const copies = [...new Set([dir, ...roots])].flatMap((root) => {
    const projects = path.join(root, 'projects');
    if (!fs.existsSync(projects)) return [];
    return fs.readdirSync(projects).flatMap((project) => {
      const file = path.join(projects, project, `${session}.jsonl`);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      return stat ? [{ root, project, file, at: stat.mtimeMs }] : [];
    });
  });
  const newest = copies.sort((a, b) => b.at - a.at)[0];
  if (!newest || newest.root === dir) return false;
  const target = path.join(dir, 'projects', newest.project);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  fs.copyFileSync(newest.file, path.join(target, `${session}.jsonl`));
  // What the conversation's subagents and long tool answers left beside it.
  const beside = newest.file.slice(0, -'.jsonl'.length);
  if (fs.existsSync(beside)) fs.cpSync(beside, path.join(target, session), { recursive: true });
  return true;
}

/**
 * An account for one turn of a piece of work. Asking again with the same `work` and `turn` gives the
 * same lease back, so a program that restarted finds its own. A piece of work stays on the account
 * of its last lease while that can take work, since a change makes the conversation be read anew.
 */
export async function takeLease(paths, { program, work, turn, model = null, account = null, session = null }, now = unixNow()) {
  return editLeases(paths, now, (state) => {
    const held = state.leases.find(isLease(work, turn));
    const chosen = held ?? chooseAccount(paths, { account, home: state.homes[work]?.account, model, now });
    if (chosen.refused) return chosen;
    const dir = laneDir(paths, chosen.account);
    if (!held) shareWithLane(paths, dir);
    const lease = held ?? { program, work, turn, model, account: chosen.account, moved: session ? bringSession(paths, session, dir) : false };
    lease.endsAt = now + LEASE_SECS;
    if (!held) state.leases.push(lease);
    // One turn sent to a named account does not move the work there.
    if (!account) state.homes[work] = { account: lease.account, at: now };
    return { granted: true, account: lease.account, configDir: dir, endsAt: lease.endsAt, allowAccountSwitch: lease.moved };
  });
}

/** Keep a lease for five more minutes. Refused when it has ended: ask for it again. */
export const renewLease = (paths, { work, turn }, now = unixNow()) =>
  editLeases(paths, now, (state) => {
    const lease = state.leases.find(isLease(work, turn));
    if (!lease) return refuse('no-lease', 'That lease has ended or never was. Ask for it again.');
    lease.endsAt = now + LEASE_SECS;
    return { granted: true, account: lease.account, endsAt: lease.endsAt };
  });

/** End a lease, with what the turn cost at API prices when the program knows. */
export const endLease = (paths, { work, turn, costUsd = null }, now = unixNow()) =>
  editLeases(paths, now, (state) => {
    const at = state.leases.findIndex(isLease(work, turn));
    if (at < 0) return refuse('no-lease', 'That lease has ended or never was.');
    const [lease] = state.leases.splice(at, 1);
    if (costUsd > 0) {
      const boost = boostOf(listOffers(paths, now).filter(({ account }) => account === lease.account));
      state.costs.push({ at: now, account: lease.account, usd: costUsd / boost });
    }
    return { ended: true, account: lease.account };
  });

/** Note the pace a program says it works at, in percent per hour; it counts for ten minutes. */
export const noteTake = (paths, program, perHour, now = unixNow()) =>
  editLeases(paths, now, (state) => {
    state.takes[program] = { perHour, until: now + TAKE_SECS };
  });

// One percent of a 20x plan's week without a boost, measured over four days of coding work.
const DOLLARS_AT_20X = 17.5;

/** How many times its usual work one percent buys now: the smallest boost noted, as accounts take turns. */
export const boostNow = (paths, now = unixNow()) => {
  const offers = listOffers(paths, now);
  const boosts = listAccounts(paths).map(({ name }) => boostOf(offers.filter(({ account }) => account === name)));
  return boosts.length > 0 ? Math.min(...boosts) : 1;
};

/** What `dollarsPerPercent` learns, before it has: by the plan's size, the smallest one when it is not known. */
export function estimatedDollars(paths) {
  const sizes = listAccounts(paths).map(({ name }) => {
    const tier = readJsonOr(path.join(accountDir(paths, name), 'oauthAccount.json'), {})?.organizationRateLimitTier;
    return Number(/_(\d+)x$/.exec(tier ?? '')?.[1] ?? 1);
  });
  return (DOLLARS_AT_20X * Math.min(...sizes, 20)) / 20;
}

/**
 * What one percent of an account's week is worth in dollars at API prices without a boost, learned from the turns
 * reported against how far the percentage rose meanwhile, or null while too little was reported.
 * Use nobody reported makes it too low, never too high.
 */
export function dollarsPerPercent(costs, readings) {
  let [usd, percent] = [0, 0];
  for (const name of new Set(costs.map((cost) => cost.account))) {
    const own = costs.filter((cost) => cost.account === name);
    const since = Math.min(...own.map((cost) => cost.at));
    const trail = (readings[name]?.trail ?? []).filter(([at]) => at >= since - 900);
    const rise = spending(trail).reduce((sum, { spent }) => sum + spent, 0);
    if (rise === 0) continue;
    usd += own.reduce((sum, cost) => sum + cost.usd, 0);
    percent += rise;
  }
  return percent >= PRICED_FROM_PERCENT ? usd / percent : null;
}
