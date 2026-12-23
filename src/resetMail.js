import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { listAccounts, runClaude } from './accounts.js';
import { connectedServers } from './connectors.js';
import { fuelReport } from './fuelReport.js';
import { readJsonOr, writeJsonAtomic } from './jsonFile.js';
import { takeLock } from './lock.js';
import { dueAdvice, keyOf, mailOf } from './resetAdvice.js';
import { rotationOutlook } from './rotationConfig.js';

/**
 * The mail that tells the person to press a free reset. cc-account holds no mail password: a one-off
 * `claude -p`, given nothing but the send tool of a connected Gmail, sends the finished text.
 *
 * `paths.resetMails` holds `sent`, the stages written about by reset (see `keyOf`), and `failed`,
 * `{ at, tries, why }` of the sending that did not work.
 */
const ADDRESS = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;
const SETTING = 'resetEmail';
const SEND_WITHIN_MS = 2 * 60 * 1000;
const LOCK_STALE_MS = 5 * 60 * 1000;
const RETRY_SECS = 10 * 60;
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

/** Whether the run's answer shows this very mail sent: the tool called with it, and no error back. */
function wasSent(stdout, tool, mail) {
  let call = null;
  for (const line of stdout.split('\n')) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    for (const block of Array.isArray(entry?.message?.content) ? entry.message.content : []) {
      if (block.type === 'tool_use' && block.name === tool && block.input?.to?.[0] === mail.to[0]) call = block.id;
      if (block.type === 'tool_result' && call !== null && block.tool_use_id === call) {
        if (!block.is_error) return true;
        call = null;
      }
    }
  }
  return false;
}

/** Send one mail with the connected Gmail `server`. Throws when it was not seen to go out. */
function send(paths, server, mail) {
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
    if (!wasSent(stdout ?? '', tool, mail)) throw new Error(`${server} did not send it${error ? ` (${error.code})` : status ? ` (claude ended with ${status})` : ''}.`);
  } finally {
    // Windows can hold the folder for a moment after the run; the system empties it in time.
    fs.rm(dir, { recursive: true, force: true }, () => {});
  }
}

const readMails = (paths) => {
  const { sent = {}, failed = null } = readJsonOr(paths.resetMails, {}) ?? {};
  return { sent, failed };
};

/** Why the last mail did not go out, as `{ at, tries, why }`, or null. */
export const mailFailure = (paths) => readMails(paths).failed;

/** Send the mail now, whatever was sent before, to check that it arrives. Returns the Gmail used. */
export function sendTestMail(paths) {
  const to = resetEmail(paths);
  if (!to) throw new Error('No address set. Set one: cc-account offer email <address>');
  const [server] = sendersFor(paths, to);
  if (!server) throw new Error('No Gmail to send with. Connect one first: cc-account connect gmail-<account>');
  send(paths, server, {
    to: [to],
    subject: 'cc-account will write to you here',
    body: 'This is a test. When an account is about to need its free weekly reset, a mail comes some hours before, one 30 minutes before, and one when it is time to press.',
  });
  return server;
}

/** Write to the person about the free resets due now. Never throws: the next round tries again. */
export function mailResets(paths, now = Math.floor(Date.now() / 1000)) {
  const to = resetEmail(paths);
  if (!to) return;
  const due = () => {
    const { sent, failed } = readMails(paths);
    if (failed && now - failed.at < RETRY_SECS) return [];
    const outlook = rotationOutlook(paths, now);
    return dueAdvice({ accounts: fuelReport(paths, { now }).accounts, outlook: outlook && { ranking: outlook.accounts, forecast: outlook.forecast }, sent, now });
  };
  const lock = `${paths.resetMails}.lock`;
  let held = false;
  try {
    if (due().length === 0) return;
    held = takeLock(lock, LOCK_STALE_MS);
    // Another process may have written it while this one looked.
    const advice = held ? due() : [];
    if (advice.length === 0) return;

    for (const one of advice) {
      const { sent, failed } = readMails(paths);
      const tries = failed?.tries ?? 0;
      try {
        const senders = sendersFor(paths, to);
        if (senders.length === 0) throw new Error('No Gmail is connected.');
        send(paths, senders[tries % senders.length], { to: [to], ...mailOf(one, now) });
      } catch (error) {
        writeJsonAtomic(paths.resetMails, { sent, failed: { at: now, tries: tries + 1, why: error.message } });
        return;
      }
      const kept = Object.fromEntries(Object.entries(sent).filter(([, stages]) => now - Math.max(...Object.values(stages)) < KEEP_SECS));
      const key = keyOf(one.account, one.until);
      kept[key] = { ...kept[key], [one.stage]: now };
      writeJsonAtomic(paths.resetMails, { sent: kept, failed: null });
    }
  } catch {
    // Settings that do not parse, say: the commands that need them report it.
  } finally {
    if (held) fs.rmSync(lock, { force: true });
  }
}
