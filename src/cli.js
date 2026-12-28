import path from 'node:path';
import readline from 'node:readline/promises';

import { adoptPace } from './adoptPace.js';
import { alerts } from './alerts.js';
import { keepUp } from './autoSwitch.js';
import { fuelReport } from './fuelReport.js';
import { lastingPace, refreshAgents } from './agents.js';
import { runMcpServer } from './mcpServer.js';
import { addOffer, dropOffer, listOffers, WEEKLY_RESET } from './offers.js';
import { mailFailure, mailResets, resetEmail, sendTestMail, setResetEmail, startMails } from './resetMail.js';
import { rotationOutlook, rotationQuestion } from './rotationConfig.js';
import { resolvePaths } from './paths.js';
import { readRotationState } from './rotationState.js';
import { applySetting, describeSettings } from './settings.js';
import { usesKeychain } from './credentials.js';
import { readJsonOr } from './jsonFile.js';
import { assertLaneServes, ensureLane, expiringLanes, laneDir, laneHeaders, renewAhead } from './lanes.js';
import { chromeServer, runChromeStarter } from './chromeStarter.js';
import { confinedTo } from './paths.js';
import { hasLanes, readUsage, refreshUsage } from './usage.js';
import { takeStock } from './outlook.js';
import { wake } from './wake.js';
import { when } from './when.js';
import {
  attachConnector,
  builtInChromeOn,
  connectedChrome,
  connectedServers,
  detachConnector,
  laneTokens,
  listConnectors,
  parseConnection,
  servedByCopies,
  shareConnector,
  syncClaudeAiConnectors,
  unshareConnector,
  autoConnect,
  autoConnectDue,
} from './connectors.js';
import {
  accountsWithExpiry,
  addAccount,
  authStatus,
  EXPIRY_WARNING_MS,
  expiringAccounts,
  findByEmail,
  listAccounts,
  loggedInEmail,
  pickRotationTarget,
  publishLogins,
  removeAccount,
  renewAccount,
  saveAccount,
  setBrowser,
  useAccount,
} from './accounts.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const WARNING_DAYS = EXPIRY_WARNING_MS / DAY_MS;

const HELP = `cc-account - switch the active Claude Code account.

  add [name]      Sign a new account in through a private browser window and save it.
                  The live account stays logged in. Name defaults to the email local part.
  save [name]     Snapshot the logged-in account. Name defaults to the email local part.
  remove <name>   Delete a snapshot. The live account cannot be removed.
  use <name>      Switch to a snapshot. Re-snapshots the outgoing account first.
  rotate          Switch to the account the rotation ranks best, or without a ranking,
                  the one switched away from longest ago.
  list            Show snapshots and when each login expires; * marks the active one.
                  With the rotation on, also each account's use and the forecast for all.
  current         Show who is logged in now.
  status          Each account's last use, when it resets, when it was read, and whether
                  rotation would switch into it; * marks the active one.
  fuel [model]    How much to use now and with which account, so that nothing is lost before the
                  weeks and the free resets end; asks Anthropic how full each account is. With a
                  model that has a limit of its own, such as fable, the answer is for that model.
                  fuel and status also show the Codex and Antigravity accounts of this computer.
  offer           The free resets and boosts typed in, which only claude.ai shows.
  offer add <name|all> <weekly-reset|fable-reset|2x> <yyyy-mm-dd> [hh:mm]
                  Note one, with the moment it ends in your time.
  offer remove <name|all> <kind>
                  Take one out. A weekly reset you use is noticed and taken out by itself.
  offer email <address|off>
                  Get a mail some hours before an account needs its free weekly reset, half an hour
                  before, and at 99%. A connected Gmail sends them; a test goes out at once.
  statusline      Claude Code's status line, drawn from the JSON on stdin; --setup prints the setting
                  to paste, --help its segments.
  mcp             Answer other programs over MCP on stdin and stdout: how much to use, which
                  account to work on, and what they used. Started by the program that asks.
  renew <name>    Sign an account in again through the browser, which resets its expiry.
  browser <name> [command...]
                  The browser renew opens for that account, such as a Chrome profile.
                  With no command, show it; --reset returns to a private window.
  lane <name>     Sign in a second login of that account, which serves its connectors to every
                  session whichever account is live. Run again to renew it.
  connectors [name]
                  The connectors each account can lend, and which are attached. --refresh asks
                  Anthropic for the account's claude.ai connectors again; --json for the menu.
  connect <connector>-<name>
                  Give every session that account's connector under that name: gmail-work,
                  chrome-work. Signs the account's lane in first when there is none.
  disconnect <connector>-<name>
                  Take it out of every session again; the daily pass leaves it out too.
  share <connector>-<name>
                  Serve that connector from this account alone, to every session: for a service
                  every account signs in to as the same user, such as one Goematic.
  unshare <connector>-<name>
                  Give each account its own copy of it again.

  Once a day, with the plugin, each account with a lane gets a copy of every claude.ai connector it
  is signed in to there, and the claude.ai connectors the copies serve are turned off.
  connectors --auto runs that pass now.
  check           Warn about logins that expire within ${WARNING_DAYS} days. --hook prints SessionStart JSON;
                  --json prints every alert for the plugin, usage included.
  config          Show the rotation and sign-in settings. --json for the menu.
  config set <key> <value>
                  Change one; the key is shown in brackets beside each setting.

Options:
  --creds-only    Swap credentials only, leaving oauthAccount untouched.

Running sessions pick up the new account on their next API call. No restart needed.
add, save and remove keep the rotation's list of accounts in step, when it has one.`;

const paths = resolvePaths();
adoptPace(paths);
const [command = 'help', ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((arg) => arg.startsWith('--')));
const [name] = rest.filter((arg) => !arg.startsWith('--'));

const die = (message) => {
  console.error(message);
  process.exit(1);
};

const describe = (status) =>
  `${status.email} [${status.subscriptionType ?? status.authMethod}]`;

function expiryLabel(expiresAt) {
  const left = expiresAt - Date.now();
  if (left <= 0) return 'login expired';
  // Rounded up, as Claude Code's own banner counts: 2d16h left reads as 3d.
  const span = left > DAY_MS ? `${Math.ceil(left / DAY_MS)}d` : `${Math.ceil(left / HOUR_MS)}h`;
  return `login expires in ${span}`;
}

// `renew` cannot run on macOS, where the login it starts would reach the shared Keychain.
const canRenew = !usesKeychain();

const expiryNotice = (account) =>
  `${account.lane ? `The lane of '${account.name}'` : `'${account.name}'`} ${expiryLabel(account.expiresAt)}`;

/** The command that renews a login: a lane's own, or the account's. */
const renewCommand = (account) => `cc-account ${account.lane ? 'lane' : 'renew'} ${account.name}`;

const expiryWarning = (account) =>
  `${expiryNotice(account)}. ` +
  (canRenew
    ? `Renew: ${renewCommand(account)}`
    : `Sign in as ${account.meta.email} with /login, then: cc-account save ${account.name}`);

/** Every login close to its end: the saved accounts' and the lanes'. */
const expiringLogins = (activeEmail) => [...expiringAccounts(paths, activeEmail), ...expiringLanes(paths)];

/** Announce the browser a login is about to open. `email` is unset when adding a new account. */
function announceLogin(browser, email) {
  const who = email ?? 'the account to add';
  console.log(
    browser
      ? `Opening ${path.basename(browser[0])} to sign in as ${who}.`
      : `No browser found to open privately. Open the link below in a private window and sign in as ${who}.`,
  );
}

const WINDOW_NAMES = { five_hour: '5-hour', seven_day: 'weekly' };

/** One account's use of the forecast window, as the rotation last saw it. */
function usageLabel(forecast, accountName) {
  const usage = forecast?.accounts?.find((entry) => entry.name === accountName);
  if (!usage) return '';
  const window = WINDOW_NAMES[forecast.window] ?? forecast.window;
  if (typeof usage.used !== 'number') return `  ${window} use not seen yet`;
  return `  ${window} ${Math.round(usage.used)}%${usage.resets ? `, resets ${when(usage.resets)}` : ''}`;
}

/** How long ago, coarsely: `just now`, `25m ago`, `3h ago`, `2d ago`. */
function ago(secs) {
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

/** Every window read of one account, and when. */
function readingLabel(reading, now) {
  const windows = Object.entries(reading?.windows ?? {});
  if (windows.length === 0) return 'no reading yet';
  const parts = windows.map(([key, { used, resets }]) => {
    const window = WINDOW_NAMES[key] ?? key;
    if (resets <= now) return `${window} 0%, full again since ${when(resets)}`;
    return `${window} ${Math.round(used)}%, resets ${when(resets)}`;
  });
  return `${parts.join('; ')}  (read ${ago(now - reading.readAt)})`;
}

const REFUSALS = {
  'not-in-rotation': 'not in the rotation',
  'login-ended': 'login ended',
  'not-read': 'not read yet',
};
const STAGE_REASONS = { 'free-reset': 'its free reset ends first', 'week-ends-first': 'its week ends first', 'boost-ends-first': 'its boost ends first' };
const STAGE_TEXT = {
  use: ({ account, reason }) => `use ${account}: ${STAGE_REASONS[reason]}`,
  reset: ({ account }) => `use the free weekly reset of ${account}`,
  week: ({ account }) => `${account} starts a new week`,
};
const perHour = (rate) => `${rate.toFixed(1)}%`;

const offerLabel = ({ kind, until }) => `${kind} until ${when(until)}`;

/** One account of the fuel report, in one line: what is used, when it resets, what it holds. */
function fuelAccountLine({ name: accountName, active, refused, week, fiveHour, models, extra, offers, readAt, problem }, width, now) {
  const parts = [
    week && `weekly ${Math.round(week.used)}%, resets ${when(week.resets)}`,
    fiveHour && `5-hour ${Math.round(fiveHour.used)}%, resets ${when(fiveHour.resets)}`,
    ...models.map((entry) => `${entry.name} ${Math.round(entry.used)}%`),
    extra && `extra use ${extra.spent.toFixed(2)}${extra.limit === null ? '' : ` of ${extra.limit.toFixed(2)}`} ${extra.currency}`,
    ...offers.map(offerLabel),
    refused && REFUSALS[refused],
    readAt && now - readAt > 10 * 60 && `read ${ago(now - readAt)}`,
  ].filter(Boolean);
  return `${active ? '*' : ' '} ${accountName.padEnd(width)}  ${parts.join('; ')}${problem ? `\n    ! ${problem}` : ''}`;
}

/** The fuel report as a person reads it: the pace, the account, the days ahead, every account. */
function fuelText(report, now = Math.floor(Date.now() / 1000)) {
  const lines = [];
  if (report.stages.length === 0) {
    lines.push(report.freeAt ? `Nothing left to use now. Next: ${when(report.freeAt)}.` : 'No account can be used now.');
  } else {
    const fastest = perHour(report.most) === perHour(report.rate) ? 'Faster than that does not last' : `Up to ${perHour(report.most)} lasts`;
    lines.push(`Use ${report.account} now, ${report.model ? `with ${report.model}, ` : ''}at ${perHour(report.rate)} of its week per hour. ${fastest} until ${when(report.until)}.`);
    lines.push(
      report.using === null
        ? 'The last hour is not measured yet: ask again in an hour.'
        : `The last hour used ${perHour(report.using)}: ${Math.abs(report.free) < 0.1 ? 'keep this pace.' : report.free > 0 ? `${perHour(report.free)} an hour more is free.` : `slow down by ${perHour(-report.free)} an hour.`}`,
    );
    if (report.paces.length > 1) {
      lines.push('', 'The pace that wastes nothing:', ...report.paces.map((pace) => `  until ${when(pace.until)}  ${perHour(pace.rate)} an hour`));
    }
    lines.push('', ...report.stages.map((stage) => `  ${when(stage.from)}  ${STAGE_TEXT[stage.kind](stage)}`));
  }
  const width = Math.max(...report.accounts.map((account) => account.name.length));
  return [...lines, '', ...report.accounts.map((account) => fuelAccountLine(account, width, now))].join('\n');
}

const LIMIT_NAMES = { 300: '5-hour', 1440: 'daily', 10080: 'weekly' };
const limitName = (minutes) => LIMIT_NAMES[minutes] ?? (minutes ? `${Math.round(minutes / 60)}-hour` : 'use');

/** Another agent's account as a person reads it, below the Claude ones. */
function agentText(reading, now = Math.floor(Date.now() / 1000)) {
  const { name: agent, plan, windows = [], allowed, freeResets, readAt, problem } = reading;
  const parts = windows.map(({ limit, minutes, used, resets }) => {
    const label = `${limit ? `${limit} ` : ''}${limitName(minutes)}`;
    if (resets !== null && resets <= now) return `${label} 0%`;
    // An unused limit starts with the next use, so its reset is not a date yet.
    return `${label} ${Math.round(used)}%${resets && used > 0 ? `, resets ${when(resets)}` : ''}`;
  });
  if (freeResets?.count > 0) parts.push(`free resets: ${freeResets.count}${freeResets.firstEnds ? `, first ends ${when(freeResets.firstEnds)}` : ''}`);
  if (allowed === false) parts.push('cannot be used now');
  if (readAt && now - readAt > 10 * 60) parts.push(`read ${ago(now - readAt)}`);
  const pace = lastingPace(reading, now);
  return [
    `\n${agent}${plan ? ` [${plan}]` : ''}  ${parts.join('; ') || 'no reading yet'}`,
    ...(pace ? [`  Up to ${perHour(pace.rate)} of its ${limitName(pace.minutes)} limit per hour lasts until ${when(pace.until)}.`] : []),
    ...(problem ? [`  ! ${problem}`] : []),
  ].join('\n');
}

/** The reminder of an offer about to be lost, or of a reset worth taking now. */
function offerText({ account, kind, until, full }) {
  const what = kind === WEEKLY_RESET ? 'free weekly reset' : `free ${kind.replace('-', ' ')}`;
  const why = full ? `'${account}' is full` : `The ${what} of '${account}' ends ${when(until)}`;
  return `${why}: ${full ? `use its ${what}` : 'use it'} on claude.ai, Settings > Usage.`;
}

const VERDICTS = { spent: 'spent', login: 'login ending' };

/** Whether the rotation would switch into the account, or '' when it does not rank it. */
function verdictLabel(ranked) {
  if (!ranked) return '';
  return `  ${ranked.eligible ? 'usable' : (VERDICTS[ranked.reason] ?? ranked.reason)}`;
}

/** What the last automatic switch did, and why. */
function movedText({ from, to, back, newWeek }) {
  if (newWeek) return `Switched to '${to}': its quota ends first, and '${from}' has started a new week.`;
  return `Switched to '${to}': '${from}' ${back ? 'was the fallback' : 'reached its limit'}.`;
}

/** How fast the quota goes and how fast it may, or null before anything measured it. */
function paceText({ rate, allowed, burn, sustainable }) {
  // What all accounts spend together is what the stop is worked out from; `burn` is the live account's alone.
  if (rate > 0 && typeof allowed === 'number') {
    return `All accounts together: ${rate}% of an account per hour of work; ${allowed}% lasts.`;
  }
  if (typeof burn !== 'number') return null;
  return `Burning ${burn.toFixed(2)}x; ${sustainable} accounts sustain ${sustainable.toFixed(1)}x.`;
}

/** The rotation's forecast for all accounts together, in one line. */
function forecastLine(forecast) {
  if (!forecast) return null;
  const pace = paceText(forecast);
  if (pace === null) return `${forecast.sustainable} accounts in rotation; the current burn is not measured yet.`;
  if (!forecast.runsOutAt) return `${pace} At this pace the quota lasts until the resets.`;
  const back = forecast.resumesAt ? `, back ${when(forecast.resumesAt)}` : '';
  return `${pace} At this pace every account runs out ${when(forecast.runsOutAt)}${back}.`;
}

/** What the rotation stopped to ask, and how to answer it. */
function questionText(question, now = Math.floor(Date.now() / 1000)) {
  const { reason, name: target, used, readAt } = question;
  if (reason === 'spent') {
    return `Rotation stopped: '${target}' was already at ${used}% when it switched there. ` +
      'Pick an account with /cc-account <name>; /cc-account status compares them.';
  }
  const age = typeof readAt === 'number' ? `was last read ${ago(now - readAt)}` : 'has never been read';
  return `Rotation stopped: '${target}' ${age}, so its use is unknown. ` +
    `Switch anyway with /cc-account ${target}, or pick another; /cc-account status compares them.`;
}

function holdText(hold) {
  const next = hold.next ? ` '${hold.next.name}' frees up ${when(hold.next.at)}.` : '';
  const renew = hold.renew.length ? ` Renew to bring back: ${hold.renew.join(', ')}.` : '';
  return `All accounts are out of quota: hold off on new work.${next}${renew}`;
}

const goodUntil = (expiresAt) =>
  expiresAt ? `, good until ${new Date(expiresAt).toISOString().slice(0, 10)}` : '';

const ROTATION_NOTES = {
  joined: (account) => `'${account}' joins the rotation.`,
  left: (account) => `'${account}' leaves the rotation.`,
  unreadable: (account) =>
    `! The rotation's settings could not be read, so its list was not updated for '${account}'.`,
};

function reportRotation(rotation, account) {
  if (rotation) console.log(ROTATION_NOTES[rotation](account));
}

function renew(target) {
  const result = renewAccount(paths, target, { onLogin: announceLogin });
  console.log(`Renewed '${target}'  ->  ${describe(result.status)}${goodUntil(result.expiresAt)}`);
  if (result.active) console.log('It is the live account, so the new login is live too.');
}

function lane(target) {
  const result = ensureLane(paths, target, { onLogin: announceLogin });
  console.log(
    `${result.renewed ? 'Renewed' : 'Signed in'} the lane of '${target}'  ->  ${result.email}${goodUntil(result.expiresAt)}`,
  );
}

/**
 * Name every login close to expiry. In a terminal, offer to renew each one on the spot; anywhere
 * else - a scheduled switch, the slash command - the warning carries the command instead.
 */
async function offerRenewals(activeEmail) {
  const due = expiringLogins(activeEmail);
  const interactive = canRenew && process.stdin.isTTY && process.stdout.isTTY;

  if (!interactive) {
    for (const account of due) console.log(`! ${expiryWarning(account)}`);
    return;
  }

  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const account of due) {
      console.log(`! ${expiryNotice(account)}. Renew it now? A browser window opens.`);
      console.log('  1: Renew    2: Not now    0: Leave the rest');

      const answer = (await prompt.question('  > ')).trim().toLowerCase();
      if (answer === '0') return;
      if (answer !== '1' && answer !== 'y') continue;

      // The command this follows has already done its work, so a failed renew is reported here
      // rather than thrown, and the exit code stays with the command the user asked for.
      try {
        if (account.lane) lane(account.name);
        else renew(account.name);
      } catch (error) {
        console.error(`! ${error.message}`);
      }
    }
  } finally {
    prompt.close();
  }
}

/** SessionStart hook output: a line for the user, and for Claude the way to act on it. */
function hookOutput(due) {
  const names = due.map((account) => (account.lane ? `the lane of ${account.name}` : account.name)).join(', ');
  const action = canRenew
    ? 'ask whether to renew each one now, with the AskUserQuestion tool: one question per login, ' +
      'options "Renew now" and "Later". For each one they accept, run ' +
      `\`node "${process.argv[1]}" renew <name>\` (for a lane, \`node "${process.argv[1]}" lane <name>\`) ` +
      'with a 10-minute timeout: it opens a browser for the sign-in and waits for it. Report its output.'
    : 'explain that each one needs a /login as that account, followed by `cc-account save <name>`.';
  return {
    systemMessage: due.map((account) => `cc-account: ${expiryWarning(account)}`).join('\n'),
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext:
        `cc-account: these saved Claude Code logins expire soon: ${names}. In your first reply, ` +
        `tell the user and ${action}`,
    },
  };
}

const readStdin = async () => {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
};

/**
 * Turn off the claude.ai connectors a connected copy now serves, and back on those none serves any
 * more, then say which. Connecting has already happened: a settings file that cannot be read stops
 * only this step, and says so.
 */
function syncClaudeAi({ quiet = false } = {}) {
  try {
    const { off, on } = syncClaudeAiConnectors(paths);
    if (quiet) return;
    const served = servedByCopies(paths);
    for (const server of off) console.log(`Turned off '${server}' in every session, served by ${served[server].join(', ')}.`);
    for (const server of on) console.log(`Turned '${server}' back on: no connected copy serves it any more.`);
    if (off.length + on.length > 0) console.log('New sessions see the change; in a running one, run /mcp.');
  } catch (error) {
    if (!quiet) console.error(`claude.ai connectors were left as they were: ${error.message}`);
  }
}

/** Say what a connector pass connected and disconnected; nothing when it changed nothing. */
function reportAutoConnect({ connected, disconnected }) {
  for (const server of connected) console.log(`Connected '${server}'.`);
  for (const server of disconnected) console.log(`Disconnected '${server}'.`);
  if (connected.length + disconnected.length > 0) console.log('New sessions have the change; in a running one, run /mcp.');
}

/** The daily pass's last changes, in one sentence for the sessions that start within a day of it. */
function recentAutoConnect() {
  const log = readJsonOr(paths.autoConnectLog, null);
  if (!log || Date.now() - Date.parse(log.at) > 24 * 60 * 60 * 1000) return null;
  const parts = [
    log.connected.length > 0 && `connected ${log.connected.join(', ')}`,
    log.disconnected.length > 0 && `disconnected ${log.disconnected.join(', ')}`,
  ].filter(Boolean);
  return parts.length > 0 ? `Today cc-account ${parts.join(' and ')}; tell the user once, in one line.` : null;
}

/**
 * What a starting session is told about the connectors cc-account connected, so it knows them by
 * name and uses them before Claude Code's own Claude in Chrome; null when none are connected.
 */
function connectorsContext() {
  const servers = Object.keys(connectedServers(paths)).sort();
  if (servers.length === 0) return null;
  const [chrome] = connectedChrome(paths);
  const browser = chrome
    ? ` For any browser work use the ${chrome} tools (mcp__${chrome}__*), not claude-in-chrome: ` +
      `${chrome} reaches the user's Chrome whichever Claude account is live, and the built-in one may not.`
    : '';
  const recent = recentAutoConnect();
  return (
    `cc-account connected these MCP servers from the user's other Claude accounts; each name ends ` +
    `with the account it belongs to: ${servers.join(', ')}.${browser} If their tools are missing, ` +
    `the user can load them with /mcp.${recent ? ` ${recent}` : ''}`
  );
}

/**
 * The PreToolUse answer to a call of Claude Code's own Claude in Chrome while a chrome-<account>
 * connector is connected: refused, naming the same tool there. Null lets the call through.
 */
function chromeRedirect(input) {
  const [chrome] = connectedChrome(paths);
  if (!chrome) return null;
  let tool = '';
  try {
    tool = JSON.parse(input).tool_name ?? '';
  } catch {
    /* no hook input: still redirect, without the tool's own name */
  }
  const same = tool.startsWith('mcp__claude-in-chrome__') ? tool.replace('mcp__claude-in-chrome__', `mcp__${chrome}__`) : `mcp__${chrome}__*`;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        `Use ${same} instead: ${chrome} reaches the user's Chrome whichever Claude account is live, ` +
        "while Claude Code's own Claude in Chrome connects only for the account its extension is " +
        `signed in to. If ${chrome} tools are not loaded, find them with ToolSearch, or ask the user to run /mcp.`,
    },
  };
}

async function switchTo(target) {
  const result = useAccount(paths, target, { credsOnly: flags.has('--creds-only') });

  if (result.alreadyActive) {
    console.log(`Already on ${result.email}.`);
    await offerRenewals(result.email);
    return;
  }
  if (result.restashed) console.log(`Saved '${result.restashed}' before switching.`);

  if (!result.status?.loggedIn) {
    die(`Switched to '${target}' but auth status reports logged out.`);
  }

  console.log(`Now on '${target}'  ->  ${describe(result.status)}`);
  if (usesKeychain()) {
    console.log('macOS caches the Keychain read for ~30s; restart Claude Code to apply now.');
  }
  await offerRenewals(result.status.email);
}

try {
  switch (command) {
  case 'add': {
    const result = addAccount(paths, name, { onLogin: announceLogin });
    console.log(`Added '${result.name}'  <-  ${describe(result.status)}${goodUntil(result.expiresAt)}`);
    reportRotation(result.rotation, result.name);
    if (!result.active) console.log(`Switch to it: cc-account use ${result.name}`);
    break;
  }

  case 'save': {
    const { name: saved, status, rotation } = saveAccount(paths, name);
    console.log(`Saved '${saved}'  <-  ${describe(status)}`);
    reportRotation(rotation, saved);
    break;
  }

  case 'remove': {
    if (!name) die('Usage: cc-account remove <name>');
    const { email, detached, rotation } = removeAccount(paths, name);
    console.log(`Removed '${name}'${email ? `  (${email})` : ''}`);
    if (detached.length > 0) console.log(`Disconnected ${detached.join(', ')}. In a running session, run /mcp.`);
    reportRotation(rotation, name);
    syncClaudeAi();
    break;
  }

  case 'use': {
    if (!name) die('Usage: cc-account use <name>');
    await switchTo(name);
    break;
  }

  case 'rotate': {
    await takeStock(paths);
    const target = pickRotationTarget(paths);
    console.log(
      target.by === 'ranking'
        ? `'${target.name}' ranks best: it has room, a working login, and the most to lose if it waits.`
        : `'${target.name}' was switched away from longest ago.`,
    );
    await switchTo(target.name);
    break;
  }

  case 'list': {
    const activeEmail = loggedInEmail(authStatus());
    const accounts = accountsWithExpiry(paths, activeEmail);
    if (accounts.length === 0) {
      console.log('No accounts saved. Run: cc-account save <name>');
      break;
    }
    await takeStock(paths);
    const { forecast, hold } = alerts(paths);
    const width = Math.max(...accounts.map((account) => account.name.length));
    for (const { name: accountName, meta, active, expiresAt } of accounts) {
      const marker = active ? '*' : ' ';
      const plan = meta.subscriptionType ?? meta.authMethod ?? '?';
      const expiry = expiresAt === null ? '' : `  ${expiryLabel(expiresAt)}`;
      console.log(
        `${marker} ${accountName.padEnd(width)}  ${meta.email ?? '?'}  [${plan}]${usageLabel(forecast, accountName)}${expiry}`,
      );
    }
    const outlook = forecastLine(forecast);
    if (outlook) console.log(`\n${outlook}`);
    if (hold) console.log(`! ${holdText(hold)}`);
    await offerRenewals(activeEmail);
    break;
  }

  case 'status': {
    const accounts = listAccounts(paths);
    if (accounts.length === 0) {
      console.log('No accounts saved. Run: cc-account save <name>');
      break;
    }
    const [agents] = await Promise.all([refreshAgents(paths), takeStock(paths)]);
    const now = Math.floor(Date.now() / 1000);
    const readings = readUsage(paths);
    const ranking = new Map((rotationOutlook(paths, now)?.accounts ?? []).map((ranked) => [ranked.name, ranked]));
    const { active } = readRotationState(paths);
    const width = Math.max(...accounts.map((account) => account.name.length));
    for (const { name: accountName } of accounts) {
      const marker = accountName === active ? '*' : ' ';
      console.log(
        `${marker} ${accountName.padEnd(width)}  ${readingLabel(readings[accountName], now)}${verdictLabel(ranking.get(accountName))}`,
      );
    }
    for (const reading of agents) console.log(agentText(reading, now));
    const question = rotationQuestion(paths, active);
    if (question) console.log(`\n! ${questionText(question, now)}`);
    break;
  }

  case 'fuel': {
    // Started in the background by a session or a status line (src/wake.js): nobody reads an answer.
    if (flags.has('--refresh')) {
      await keepUp(paths);
      break;
    }
    if (listAccounts(paths).length === 0) die('No accounts saved. Run: cc-account save <name>');
    // A model of Claude's asked for by name leaves the other agents out of the question.
    const [agents] = await Promise.all([name ? [] : refreshAgents(paths), refreshUsage(paths)]);
    console.log(fuelText(fuelReport(paths, { model: name })));
    for (const reading of agents) console.log(agentText(reading));
    break;
  }

  case 'mcp': {
    // A stdio MCP server: nothing else may print here. Ends with the program that started it.
    await runMcpServer(paths, { input: process.stdin, output: process.stdout });
    process.exit(0);
  }

  case 'offer': {
    const [action, target, kind, date, time] = rest;
    // Started in the background by startMails: nobody reads an answer.
    if (flags.has('--send-due')) {
      mailResets(paths);
      break;
    }
    if (!action) {
      const offers = listOffers(paths);
      if (offers.length === 0) console.log('No offers noted. Add one: cc-account offer add <name|all> weekly-reset 2026-12-25 15:59');
      for (const offer of offers) console.log(`${offer.account}  ${offerLabel(offer)}`);
      const failure = mailFailure(paths);
      if (resetEmail(paths)) console.log(`Mails go to ${resetEmail(paths)}.`);
      if (resetEmail(paths) && failure) console.log(`The mail of ${when(failure.at)} did not go out: ${failure.why}`);
      break;
    }
    if (action === 'email') {
      if (!target) die('Usage: cc-account offer email <address|off>');
      setResetEmail(paths, target === 'off' ? '' : target);
      console.log(target === 'off' ? 'No more mails about free resets.' : `Test mail sent to ${target} with ${sendTestMail(paths)}.`);
      break;
    }
    if (!['add', 'remove'].includes(action) || !target || !kind) {
      die('Usage: cc-account offer [add <name|all> <kind> <yyyy-mm-dd> [hh:mm] | remove <name|all> <kind> | email <address|off>]');
    }
    const targets = target === 'all' ? listAccounts(paths).map((account) => account.name) : [target];
    for (const account of targets) {
      const offer = action === 'add' ? addOffer(paths, account, kind, date, time) : dropOffer(paths, account, kind);
      if (offer) console.log(`${action === 'add' ? 'Noted' : 'Removed'}: ${account}  ${offerLabel(offer)}`);
      else console.log(`'${account}' has no ${kind} noted.`);
    }
    break;
  }

  case 'current': {
    const status = authStatus();
    if (!status?.loggedIn) die('Logged out.');
    const known = findByEmail(paths, status.email);
    // Refresh the published identity while we have it: this is the one command that resolves
    // who is live, so it doubles as the way to re-sync after a manual `claude /login`.
    if (known) publishLogins(paths, status.email, { active: known, email: status.email });
    console.log(`${describe(status)} via ${status.authMethod} ${known ? `'${known}'` : '(no snapshot)'}`);
    break;
  }

  case 'config': {
    // Taken verbatim after the key: a browser command carries flags of its own.
    const [action, key, ...value] = rest;
    if (action === 'set') {
      if (!key || value.length === 0) die('Usage: cc-account config set <key> <value>');
      applySetting(paths, key, value.join(' '));
      console.log(`Set ${key}.`);
      break;
    }
    const settings = describeSettings(paths);
    if (flags.has('--json')) {
      console.log(JSON.stringify(settings));
      break;
    }
    const width = Math.max(...settings.map((setting) => setting.label.length));
    for (const setting of settings) {
      const picked = setting.options?.find((option) => option.value === setting.value);
      const shown = picked?.label ?? (setting.value || setting.placeholder);
      console.log(`${setting.label.padEnd(width)}  ${shown}   [${setting.key}]`);
    }
    break;
  }

  case 'renew': {
    if (!name) die('Usage: cc-account renew <name>');
    renew(name);
    break;
  }

  case 'lane': {
    if (!name) die('Usage: cc-account lane <name>');
    lane(name);
    break;
  }

  case 'connectors': {
    // The plugin's hooks: they read one file and start nothing, as every session runs them.
    if (flags.has('--hook')) {
      const context = connectorsContext();
      if (context) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } }));
      break;
    }
    if (flags.has('--redirect')) {
      const redirect = chromeRedirect(await readStdin());
      if (redirect) console.log(JSON.stringify(redirect));
      break;
    }
    if (flags.has('--auto')) {
      reportAutoConnect(await autoConnect(paths));
      break;
    }
    const names = name ? [name] : listAccounts(paths).map((account) => account.name);
    const all = [];
    for (const account of names) all.push(await listConnectors(paths, account, { refresh: flags.has('--refresh') }));
    if (flags.has('--json')) {
      if (flags.has('--refresh')) syncClaudeAi({ quiet: true });
      console.log(JSON.stringify(all));
      break;
    }
    for (const { name: account, lane, connectors } of all) {
      console.log(`${account}  ${lane ? `lane ${lane.email}${goodUntil(lane.expiresAt)}` : 'no lane yet: cc-account lane ' + account}`);
      for (const connector of connectors) {
        const servedBy = connector.attached ? [] : (connector.servedBy ?? []);
        const state = connector.attached
          ? 'connected'
          : connector.needsLogin
            ? 'needs its own sign-in'
            : servedBy.length > 0
              ? `served by ${servedBy.join(', ')}`
              : '';
        console.log(`  ${connector.attached ? '*' : ' '} ${connector.attachedAs.padEnd(34)} ${connector.label}${state ? `  (${state})` : ''}`);
      }
    }
    if (flags.has('--refresh')) syncClaudeAi();
    break;
  }

  case 'connect': {
    if (!name) die('Usage: cc-account connect <connector>-<name>, as in: cc-account connect gmail-work');
    const { name: account, wanted } = parseConnection(paths, name);
    const result = await attachConnector(paths, account, wanted, {
      onLogin: announceLogin,
      interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    });
    if (result.signedIn) console.log(`Signed in the lane of '${account}'  ->  ${result.signedIn.email}`);
    if (!result.attached) {
      console.log(`${result.connector.label} needs its own sign-in for '${account}', made in a terminal:`);
      for (const line of result.login) console.log(`  ${line}`);
      break;
    }
    console.log(`Connected '${result.connector.attachedAs}'. New sessions have it; in a running one, run /mcp.`);
    if (result.connector.kind === 'chrome' && builtInChromeOn(paths)) {
      console.log("Claude Code's own Claude in Chrome is on too: turn it off from /chrome to keep one browser.");
    }
    syncClaudeAi();
    break;
  }

  case 'disconnect': {
    if (!name) die('Usage: cc-account disconnect <connector>-<name>, as in: cc-account disconnect gmail-work');
    const { name: account, wanted } = parseConnection(paths, name);
    console.log(`Disconnected '${detachConnector(paths, account, wanted)}'. In a running session, run /mcp.`);
    syncClaudeAi();
    break;
  }

  case 'share':
  case 'unshare': {
    if (!name) die(`Usage: cc-account ${command} <connector>-<name>, as in: cc-account ${command} goematic-work`);
    const { name: account, wanted } = parseConnection(paths, name);
    const changes = await (command === 'share' ? shareConnector : unshareConnector)(paths, account, wanted);
    console.log(command === 'share' ? `'${account}' now serves ${wanted} to every session.` : `Each account serves its own ${wanted} again.`);
    reportAutoConnect(changes);
    break;
  }

  case 'chrome': {
    // Run by Claude Code as an attached Chrome connector: a stdio MCP server on this process's
    // stdin and stdout, so nothing else may print here.
    const account = name;
    if (!account) die('Usage: cc-account chrome <name>');
    assertLaneServes(paths, account);
    // Exits once the server has stopped: an open stdin would otherwise keep this process waiting.
    process.exit(
      await runChromeStarter({
        input: process.stdin,
        output: process.stdout,
        startServer: chromeServer(confinedTo(laneDir(paths, account)).env),
        cacheFile: path.join(laneDir(paths, account), 'chrome-tools.json'),
      }),
    );
  }

  case 'header': {
    // Run by Claude Code as an attached connector's headersHelper: the headers go to stdout as JSON.
    const [account, server] = rest;
    if (!account) die('Usage: cc-account header <name> [server]');
    console.log(JSON.stringify(laneHeaders(paths, account, server)));
    break;
  }

  case 'browser': {
    // Taken verbatim: a browser command carries flags of its own, such as --profile-directory.
    const [target, ...browser] = rest;
    if (!target || target.startsWith('--')) {
      die('Usage: cc-account browser <name> [command... | --reset]');
    }
    if (browser.length === 0) {
      const account = listAccounts(paths).find((candidate) => candidate.name === target);
      if (!account) die(`Unknown account '${target}'.`);
      console.log(account.meta.browser?.join(' ') ?? 'a private window');
    } else if (browser.length === 1 && browser[0] === '--reset') {
      setBrowser(paths, target, null);
      console.log(`'${target}' signs in through a private window.`);
    } else {
      setBrowser(paths, target, browser);
      console.log(`'${target}' signs in with: ${browser.join(' ')}`);
    }
    break;
  }

  case 'check': {
    if (flags.has('--json')) {
      // The plugin polls this every minute in every session, so it starts no `claude` process of
      // its own: a lane token due for renewal is renewed by a detached process, a few times a day.
      for (const { name: account, server } of laneTokens(paths)) renewAhead(paths, account, server);
      autoConnectDue(paths);
      if (hasLanes(paths)) wake(paths);
      startMails(paths);
      const state = alerts(paths);
      console.log(
        JSON.stringify({
          ...state,
          logins: state.logins.map(({ meta, ...account }) => ({ ...account, text: expiryWarning({ meta, ...account }) })),
          hold: state.hold && { ...state.hold, text: holdText(state.hold) },
          forecast: state.forecast && { ...state.forecast, text: forecastLine(state.forecast) },
          offers: state.offers.map((offer) => ({ ...offer, text: offerText(offer) })),
          moved: state.moved && { ...state.moved, text: movedText(state.moved) },
          question: state.question && { ...state.question, text: questionText(state.question) },
        }),
      );
      break;
    }
    if (!flags.has('--hook')) {
      const due = expiringLogins(loggedInEmail(authStatus()));
      if (due.length === 0) console.log(`No login expires within ${WARNING_DAYS} days.`);
      for (const account of due) console.log(`! ${expiryWarning(account)}`);
      break;
    }
    // A session is starting: stay silent unless there is something to act on, and never fail it.
    // It is also the re-sync point for a login renewed by hand with /login.
    try {
      const activeEmail = loggedInEmail(authStatus());
      publishLogins(paths, activeEmail);
      const due = expiringLogins(activeEmail);
      if (due.length > 0) console.log(JSON.stringify(hookOutput(due)));
    } catch {
      /* a missing warning costs less than a broken session start */
    }
    break;
  }

  default:
    console.log(HELP);
  }
} catch (error) {
  die(error.message);
}
