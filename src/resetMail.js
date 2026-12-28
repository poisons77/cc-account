import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { listAccounts, runClaude } from './accounts.js';
import { connectedServers } from './connectors.js';
import { usesKeychain } from './credentials.js';
import { fuelReport } from './fuelReport.js';
import { readJsonOr, writeJsonAtomic } from './jsonFile.js';
import { expiringLogins } from './lanes.js';
import { takeLock } from './lock.js';
import { dueLoginMails } from './loginAdvice.js';
import { dueAdvice, keyOf, mailOf } from './resetAdvice.js';
import { rotationOutlook } from './rotationConfig.js';
import { readRotationState } from './rotationState.js';

/**
 * The mails about what only the person can do: press a free reset, sign in again. cc-account holds no mail
 * password: a one-off `claude -p`, given nothing but the send tool of a connected Gmail, sends the finished text.
 *
 * `paths.resetMails` holds `sent`, the stages written about by reset or login (see their `keyOf`), and `failed`,
 * `{ at, why }` of the sending that did not work.
 */
const ADDRESS = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;
const SETTING = 'resetEmail';
const CLI = fileURLToPath(new URL('../bin/cc-account.js', import.meta.url));
const SAID_LENGTH = 200;
const SEND_WITHIN_MS = 60 * 1000;
const LOCK_STALE_MS = 10 * 60 * 1000;
const RETRY_SECS = 3 * 60;
const KEEP_SECS = 30 * 86400;

export const resetEmail = (paths) => readJsonOr(paths.settings, {})?.[SETTING] ?? null;

/** Keep the address, or with an empty one, write no more mails. */
export function setResetEmail(paths, address) {
  const { [SETTING]: dropped, ...settings } = readJsonOr(paths.settings, {}) ?? {};
  if (address) {
    if (!ADDRESS.test(address)) throw new Error(`'${address}' is not one email address.`);
    if (sendersFor(paths, address).length === 0) throw new Error('No Gmail to send with. Connect one first: cc-account connect gmail-<account>');
    settings[SETTING] = address;
  }
  fs.mkdirSync(paths.store, { recursive: true, mode: 0o700 });
  writeJsonAtomic(paths.settings, settings);
}

/** The connected Gmails, those of another address first: mail to oneself raises no notification. */
function sendersFor(paths, to) {
  const emails = Object.fromEntries(listAccounts(paths).map(({ name, meta }) => [name, meta.email?.toLowerCase()]));
  const own = (server) => emails[connectedServers(paths)[server]] === to.toLowerCase();
  return Object.keys(connectedServers(paths)).filter((server) => server.startsWith('gmail-')).sort((a, b) => own(a) - own(b));
}

/** Whether the run's answer shows this very mail `sent`: the tool called with it, and no error back. `said` is its last words. */
function outcomeOf(stdout, tool, mail) {
  let call = null;
  let said = '';
  for (const line of stdout.split('\n')) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    for (const block of Array.isArray(entry?.message?.content) ? entry.message.content : []) {
      if (block.type === 'text') said = block.text.slice(0, SAID_LENGTH);
      if (block.type === 'tool_use' && block.name === tool && block.input?.to?.[0] === mail.to[0]) call = block.id;
      if (block.type === 'tool_result' && call !== null && block.tool_use_id === call) {
        if (!block.is_error) return { sent: true, said };
        call = null;
      }
    }
  }
  return { sent: false, said };
}

/** Send one mail, with the next Gmail at once where one fails. Returns the Gmail used; throws when none did. */
function send(paths, mail) {
  const problems = [];
  for (const server of sendersFor(paths, mail.to[0])) {
    try {
      sendWith(paths, server, mail);
      return server;
    } catch (error) {
      problems.push(error.message);
    }
  }
  throw new Error(problems.join(' ') || 'No Gmail to send with. Connect one first: cc-account connect gmail-<account>');
}

/** Send one mail with the connected Gmail `server`. Throws when it was not seen to go out. */
function sendWith(paths, server, mail) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-account-mail-'));
  try {
    const config = path.join(dir, 'mcp.json');
    const tool = `mcp__${server}__send_message`;
    writeJsonAtomic(config, { mcpServers: { [server]: readJsonOr(paths.configJson, {}).mcpServers[server] } });
    const { stdout, error, status } = runClaude(
      [
        '-p', '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
        '--setting-sources', '', '--strict-mcp-config', '--mcp-config', config, '--tools', '', '--allowedTools', tool,
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        timeout: SEND_WITHIN_MS,
        stdio: ['pipe', 'pipe', 'ignore'],
        input: `Call ${tool} exactly once with exactly this input, changing nothing, then stop:\n${JSON.stringify(mail)}`,
      },
    );
    const { sent, said } = outcomeOf(stdout ?? '', tool, mail);
    if (!sent) throw new Error(`${server} did not send it${error ? ` (${error.code})` : status ? ` (claude ended with ${status})` : ''}.${said && ` It said: ${said}`}`);
  } finally {
    // Windows can hold the folder for a moment after the run; the system empties it in time.
    fs.rm(dir, { recursive: true, force: true }, () => {});
  }
}

const readMails = (paths) => {
  const { sent = {}, failed = null } = readJsonOr(paths.resetMails, {}) ?? {};
  return { sent, failed };
};

/** Why the last mail did not go out, as `{ at, why }`, or null. */
export const mailFailure = (paths) => readMails(paths).failed;

/** Send the mail now, whatever was sent before, to check that it arrives. Returns the Gmail used. */
export function sendTestMail(paths) {
  const to = resetEmail(paths);
  if (!to) throw new Error('No address set. Set one: cc-account offer email <address>');
  return send(paths, {
    to: [to],
    subject: 'cc-account will write to you here',
    body: 'This is a test. When an account is about to need its free weekly reset, a mail comes some hours before, one 30 minutes before, and one when it is time to press. A login about to end is announced three days before and on its last day.',
  });
}

/** The mails to send now, as `{ key, stage, subject, body }`; none without an address, or shortly after a sending that failed. */
function dueMails(paths, now) {
  if (!resetEmail(paths)) return [];
  const { sent, failed } = readMails(paths);
  if (failed && now - failed.at < RETRY_SECS) return [];
  const outlook = rotationOutlook(paths, now);
  const advice = dueAdvice({ accounts: fuelReport(paths, { now }).accounts, outlook: outlook && { ranking: outlook.accounts, forecast: outlook.forecast }, sent, now });
  return [
    ...advice.map((one) => ({ key: keyOf(one.account, one.until), stage: one.stage, ...mailOf(one, now) })),
    ...dueLoginMails({ logins: expiringLogins(paths, readRotationState(paths).email ?? null, now * 1000), canRenew: !usesKeychain(), sent, now }),
  ];
}

const unixNow = () => Math.floor(Date.now() / 1000);

/**
 * Send what is due in a process of its own. Every session's minute poll, every background round and
 * every program that asks over MCP calls this, so no mail waits for one of them. Reads a few files,
 * waits on nothing and throws nothing.
 */
export function startMails(paths, now = unixNow()) {
  try {
    if (dueMails(paths, now).length === 0) return false;
    const child = spawn(process.execPath, [CLI, 'offer', '--send-due'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Write to the person about what is due now. Never throws: the next round tries again. */
export function sendDueMails(paths, now = unixNow()) {
  const lock = `${paths.resetMails}.lock`;
  let held = false;
  try {
    if (dueMails(paths, now).length === 0) return;
    held = takeLock(lock, LOCK_STALE_MS);
    // Another process may have written it while this one looked.
    const mails = held ? dueMails(paths, now) : [];

    for (const { key, stage, subject, body } of mails) {
      const { sent } = readMails(paths);
      try {
        send(paths, { to: [resetEmail(paths)], subject, body });
      } catch (error) {
        writeJsonAtomic(paths.resetMails, { sent, failed: { at: now, why: error.message } });
        return;
      }
      const kept = Object.fromEntries(Object.entries(sent).filter(([, stages]) => now - Math.max(...Object.values(stages)) < KEEP_SECS));
      kept[key] = { ...kept[key], [stage]: now };
      writeJsonAtomic(paths.resetMails, { sent: kept, failed: null });
    }
  } catch {
    // Settings that do not parse, say: the commands that need them report it.
  } finally {
    if (held) fs.rmSync(lock, { force: true });
  }
}
