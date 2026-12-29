import { spawn } from 'node:child_process';

import { listAccounts, pickRotationTarget, useAccount } from './accounts.js';
import { applySetting, describeSettings } from './settings.js';
import { statusReport } from './statusReport.js';
import { canRenew } from './texts.js';
import { object, text } from './toolSchema.js';
import { bringUpToDate } from './upkeep.js';
import { CLI } from './wake.js';

/**
 * The MCP tools an agent uses for its person: what the status line shows, a switch, a new login, the settings.
 * Whichever agent asks gets the same.
 */
const NULLABLE_TEXT = { type: ['string', 'null'] };

export const ACCOUNT_TOOLS = [
  {
    name: 'status',
    description:
      'How full every account is and what the person should be told. Use it when they ask about limits, quota, usage or accounts. ' +
      'summary: one line to show. accounts: the Claude accounts, `active` being the one in use, then the Codex and Antigravity ' +
      'accounts of this computer; `limits` hold the percent used and the unix second each starts again, `usable` and `reason` ' +
      'whether work can go there. pace: all Claude accounts together, in percent of one account per hour of work: `using` now, ' +
      '`lasts` what lasts, and `stopsAt` when everything is used up at this pace, null when it lasts. warnings: what to tell the ' +
      'person, `urgent` first; when they agree, call the tool in `action`. renewal: the last sign-in started with renew_login.',
    inputSchema: object({}),
    outputSchema: object(
      {
        summary: { type: 'string' },
        accounts: { type: 'array', items: { type: 'object' } },
        pace: { type: ['object', 'null'] },
        warnings: { type: 'array', items: { type: 'object' } },
        renewal: { type: ['object', 'null'] },
      },
      ['summary', 'accounts', 'pace', 'warnings', 'renewal'],
    ),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'switch_account',
    description:
      'Move Claude Code on this computer to another account, for every session at once. Without `account`, to the one that loses its ' +
      'quota first. cc-account switches by itself at a limit, so use it only when the person asks.',
    inputSchema: object({ account: text('The saved name of the account, as status gives it.') }),
    outputSchema: object({ account: { type: 'string' }, switched: { type: 'boolean' } }, ['account', 'switched']),
    annotations: { destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'renew_login',
    description:
      'Sign an account in again before its login ends. A browser window opens on this computer, where the person signs in; the ' +
      'answer comes at once, and status shows in `renewal` how it went. Use it when the person agrees to renew.',
    inputSchema: object({
      account: text('The saved name of the account.'),
      lane: { type: 'boolean', description: 'True for its second login, the one a warning of kind lane-login is about.' },
    }, ['account']),
    outputSchema: object({ started: { type: 'boolean' }, text: { type: 'string' } }, ['started', 'text']),
    annotations: { destructiveHint: false },
  },
  {
    name: 'settings',
    description: 'Every setting with its key, its value and, where the choice is fixed, its options.',
    inputSchema: object({}),
    outputSchema: object({ settings: { type: 'array', items: { type: 'object' } } }, ['settings']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'change_setting',
    description: 'Change one setting, when the person asks for it. Take the key and the value from `settings`.',
    inputSchema: object({ key: text('The key.'), value: { ...text('The new value; empty to clear a free text.'), minLength: 0 } }, ['key', 'value']),
    outputSchema: object({ key: { type: 'string' }, value: NULLABLE_TEXT }, ['key', 'value']),
    annotations: { idempotentHint: true },
  },
  {
    name: 'update',
    description:
      'Install the newest cc-account now, when the person asks for it or agrees. It takes up to a minute. Agents that are open keep the ' +
      'version they started with until they are opened again.',
    inputSchema: object({}),
    outputSchema: object({ text: { type: 'string' } }, ['text']),
    annotations: { destructiveHint: false, idempotentHint: true },
  },
];

// A browser setting is a command this computer runs at the next sign-in: only a person sets one, in a terminal.
const settingsFor = (paths) => describeSettings(paths).filter(({ key }) => !key.startsWith('browser.'));

function requireAccount(paths, account) {
  const names = listAccounts(paths).map(({ name }) => name);
  if (!names.includes(account)) throw new Error(`Unknown account '${account}'. Saved: ${names.join(', ') || 'none'}.`);
}

const runCli = (argv) => spawn(process.execPath, [CLI, ...argv], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

/** The handlers of one server. `run` starts cc-account with the words given; a test passes its own. */
export function accountHandlers({ run = runCli } = {}) {
  let renewal = null;

  /** A sign-in waits for a person for minutes, longer than a client waits for an answer: it goes on beside. */
  function renewLogin(paths, { account, lane = false }) {
    requireAccount(paths, account);
    if (!canRenew) throw new Error(`On macOS an account is renewed in Claude Code: /login, then cc-account save ${account}.`);
    if (renewal?.state === 'waiting') return { started: false, text: `The sign-in of '${renewal.account}' is still open in the browser.` };
    const current = { account, lane, state: 'waiting', text: 'Waiting for the person to sign in in the browser.' };
    renewal = current;
    let said = '';
    const finish = (state, fallback) => {
      if (current.state === 'waiting') Object.assign(current, { state, text: said.trim() || fallback });
    };
    const child = run([lane ? 'lane' : 'renew', account]);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (said += chunk));
    child.on('error', (error) => finish('failed', error.message));
    child.on('close', (code) => finish(code === 0 ? 'done' : 'failed', code === 0 ? 'Renewed.' : 'The sign-in was not finished.'));
    return { started: true, text: `A browser window opens to sign in '${account}'. The person finishes it there.` };
  }

  return {
    status: async (paths) => {
      await bringUpToDate(paths);
      return { ...(await statusReport(paths)), renewal };
    },
    switch_account: async (paths, { account }) => {
      if (account) requireAccount(paths, account);
      else await bringUpToDate(paths);
      const target = account ?? pickRotationTarget(paths).name;
      const { alreadyActive, status } = useAccount(paths, target);
      if (!alreadyActive && !status?.loggedIn) throw new Error(`Switched to '${target}', but Claude Code reports it is signed out.`);
      return { account: target, switched: !alreadyActive };
    },
    renew_login: renewLogin,
    settings: (paths) => ({ settings: settingsFor(paths) }),
    change_setting: (paths, { key, value }) => {
      if (key.startsWith('browser.')) throw new Error('The browser of an account is set in a terminal: cc-account browser <name> <command>.');
      applySetting(paths, key, value);
      return { key, value: settingsFor(paths).find((setting) => setting.key === key)?.value ?? null };
    },
    update: () =>
      new Promise((resolve, reject) => {
        const child = run(['update']);
        const said = { stdout: '', stderr: '' };
        for (const stream of ['stdout', 'stderr']) child[stream].on('data', (chunk) => (said[stream] += chunk));
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve({ text: said.stdout.trim() });
          else reject(new Error(said.stderr.trim() || 'The update did not finish.'));
        });
      }),
  };
}
