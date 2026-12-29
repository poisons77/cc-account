import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { accountDir, listAccounts, requireSnapshot, runClaude } from './accounts.js';
import { askAnthropic } from './anthropic.js';
import { accessToken } from './credentials.js';
import { readJsonIfPresent, readJsonOr, writeJsonAtomic } from './jsonFile.js';
import { ensureLane, laneBlob, laneDir, laneHeaders, lanePaths, laneStatus, refuseUnsafeName } from './lanes.js';
import { confinedTo } from './paths.js';
import { CLI } from './wake.js';

/**
 * A connector of a saved account, attached to every session whichever account is live, under the
 * name `<connector>-<account>`. Three kinds:
 *
 * - `chrome`: Claude in Chrome through the account's lane, started by `cc-account chrome <account>`.
 * - `claude-ai`: a connector added on claude.ai, served by Anthropic's proxy to the lane's token.
 * - `server`: an HTTP server added in Claude Code (goematic), with the lane's own login to it.
 *
 * Claude Code's own `claude mcp add-json` / `remove` write the user-scope server list; cc-account
 * reads it back to know what is attached, and keeps no list of its own.
 */

const PROXY = 'https://mcp-proxy.anthropic.com/v1/mcp';
// Asked only when connectors are listed afresh or attached, and by the daily pass.
const LIST_PATH = '/v1/mcp_servers?limit=1000';
const LIST_HEADERS = { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'mcp-servers-2025-12-04' };
const CHROME = { slug: 'chrome', label: 'Claude in Chrome', kind: 'chrome' };

/** `Google Drive` -> `google-drive`: lower case, anything else between words a single dash. */
const slugOf = (label) => label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** The server name a connector of `name` is attached under. Claude Code allows letters, digits, `-`, `_`. */
export const serverName = (slug, name) => `${slug}-${name.replace(/[^A-Za-z0-9_-]/g, '_')}`;

/**
 * Read a connection the way a session names it, `gmail-work`, back into its connector and account:
 * the account is the saved one whose name ends it, the longest when two would, so connectors with a
 * dash of their own (`google-drive-work`) read whole.
 */
export function parseConnection(paths, spec) {
  const names = listAccounts(paths)
    .map((account) => account.name)
    .sort((a, b) => b.length - a.length);
  for (const name of names) {
    const suffix = serverName('', name);
    if (spec.length > suffix.length && spec.endsWith(suffix)) return { name, wanted: spec.slice(0, -suffix.length) };
  }
  const example = names.at(-1) ?? 'work';
  throw new Error(`${spec} names no saved account. Write it as <connector>-<account>, as in gmail-${example}.`);
}

const cacheFile = (paths, name) => path.join(accountDir(paths, name), 'connectors.json');

/** The MCP servers every session of the person has, by name, as Claude Code keeps them. */
export const userServers = (paths) => readJsonOr(paths.configJson, {})?.mcpServers ?? {};

/** The account an entry was attached for by cc-account, or null for anyone else's entry. */
function attachedFor(entry) {
  const helper = /^cc-account header (\S+)/.exec(entry?.headersHelper ?? '');
  if (helper) return helper[1];
  // Windows runs it through cmd, so there cc-account is an argument; elsewhere it is the command.
  const args = [entry?.command, ...(entry?.args ?? [])];
  const at = args.indexOf('chrome');
  return at >= 0 && args.includes('cc-account') ? (args[at + 1] ?? null) : null;
}

/** The claude.ai connectors of the account, asked of Anthropic with the lane's token, and cached. */
async function fetchClaudeConnectors(paths, name) {
  const response = await askAnthropic(paths, LIST_PATH, {
    authorization: () => laneHeaders(paths, name).Authorization,
    headers: LIST_HEADERS,
  });
  if (!response.ok) {
    throw new Error(`Anthropic did not list the connectors of '${name}' (HTTP ${response.status}).`);
  }
  const listed = (await response.json())?.data ?? [];
  const servers = listed
    .filter((server) => typeof server?.id === 'string' && typeof server?.display_name === 'string')
    .map((server) => ({
      id: server.id,
      label: server.display_name,
      url: typeof server.url === 'string' ? server.url : null,
      // False for a connector added on claude.ai but never signed in to there: nothing to serve.
      eligible: server.eligible !== false,
    }));
  writeJsonAtomic(cacheFile(paths, name), { fetchedAt: new Date().toISOString(), servers });
  return servers;
}

/** Servers added in Claude Code with a URL, which a lane can sign in to as well; not cc-account's own. */
function addedServers(paths) {
  return Object.entries(userServers(paths))
    .filter(([, entry]) => entry?.type === 'http' && typeof entry.url === 'string' && attachedFor(entry) === null)
    .map(([server, entry]) => ({ server, url: entry.url }));
}

/**
 * Every connector account `name` can lend: Chrome, its claude.ai connectors (from the cache, asked
 * afresh with `refresh` or when there is none yet and the lane can ask), and the servers added in
 * Claude Code. Each says whether it is attached and, for an added server, whether the lane still
 * needs its own sign-in to it.
 */
export async function listConnectors(paths, name, { refresh = false } = {}) {
  requireSnapshot(paths, name);
  const lane = laneStatus(paths, name);
  const cached = readJsonOr(cacheFile(paths, name), null)?.servers;
  let claudeAi = cached ?? [];
  let listError = null;
  if (lane && (refresh || !cached)) {
    try {
      claudeAi = await fetchClaudeConnectors(paths, name);
    } catch (error) {
      // Asked for: the person wants to know. Otherwise one account offline must not empty the list.
      if (refresh) throw error;
      listError = error.message;
    }
  }
  const blob = laneBlob(paths, name);
  const attached = userServers(paths);
  const copies = copiesByService(paths);

  const fromClaudeAi = claudeAi.filter((server) => server.eligible !== false).map((server) => ({
    slug: slugOf(server.label),
    label: server.label,
    kind: 'claude-ai',
    id: server.id,
    url: server.url ?? null,
    servedBy: copies.get(serviceOf(server)) ?? [],
  }));
  // A server the account also has on claude.ai is offered once, from claude.ai: that one needs no
  // sign-in of its own.
  const onClaudeAi = new Set(fromClaudeAi.map((connector) => connector.slug));
  const connectors = [
    CHROME,
    ...fromClaudeAi,
    ...addedServers(paths).filter(({ server }) => !onClaudeAi.has(slugOf(server))).map(({ server, url }) => ({
      slug: slugOf(server),
      label: server,
      kind: 'server',
      server,
      url,
      needsLogin: accessToken(blob, server) === null,
    })),
  ];
  return {
    name,
    lane,
    listError,
    connectors: connectors.map((connector) => {
      const entry = attached[serverName(connector.slug, name)];
      return { ...connector, attachedAs: serverName(connector.slug, name), attached: attachedFor(entry) === name };
    }),
  };
}

/** The connector `wanted` names: its slug, its label, or a part of its slug only it has. */
function pick(connectors, wanted) {
  const key = wanted.toLowerCase();
  const exact = connectors.find((connector) => connector.slug === key || connector.label.toLowerCase() === key);
  if (exact) return exact;
  const partial = connectors.filter((connector) => connector.slug.includes(key));
  return partial.length === 1 ? partial[0] : partial.length > 1 ? partial : null;
}

/**
 * Register `entry` for account `name` in Claude Code's user-scope server list as `server`, replacing
 * an earlier one of cc-account's for that account and refusing any other server of that name.
 */
function register(paths, name, server, entry) {
  const existing = userServers(paths)[server];
  if (existing && attachedFor(existing) !== name) {
    throw new Error(`A server called ${server} already exists in Claude Code and is not this connector. Nothing was changed.`);
  }
  if (existing) removeUserServer(server);
  addUserServer(server, entry);
}

/** Add an MCP server for every session of the person, through Claude Code. */
export function addUserServer(server, entry) {
  const { status, stderr } = runClaude(['mcp', 'add-json', '--scope', 'user', server, JSON.stringify(entry)], {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (status !== 0) throw new Error(`Claude Code did not add ${server}: ${(stderr ?? '').trim() || `exit ${status}`}`);
}

/** The entry a session runs the connector from. */
function entryFor(connector, name) {
  if (connector.kind === 'chrome') {
    // cmd resolves the npm `cc-account.cmd` shim on Windows; a direct spawn cannot run it.
    return process.platform === 'win32'
      ? { type: 'stdio', command: 'cmd', args: ['/c', 'cc-account', 'chrome', name] }
      : { type: 'stdio', command: 'cc-account', args: ['chrome', name] };
  }
  if (connector.kind === 'claude-ai') {
    return { type: 'http', url: `${PROXY}/${connector.id}`, headersHelper: `cc-account header ${name}` };
  }
  return { type: 'http', url: connector.url, headersHelper: `cc-account header ${name} ${connector.server}` };
}

/**
 * Give every session connector `wanted` of account `name`. Signs the lane in first when there is
 * none. For a server added in Claude Code the lane needs its own sign-in to it, which only a
 * terminal can do: with `interactive` it runs there, otherwise the result carries the two lines to
 * run in one and nothing is attached yet.
 */
export async function attachConnector(paths, name, wanted, { onLogin, interactive = false } = {}) {
  refuseUnsafeName(name);
  requireSnapshot(paths, name);
  if (!paths.cliOnPath.some((file) => fs.existsSync(file))) {
    throw new Error(
      'Attached connectors call cc-account by name, and none was found on PATH. ' +
        'Install it with: npm install -g cc-account',
    );
  }
  const signedIn = laneStatus(paths, name) ? null : ensureLane(paths, name, { onLogin });

  let found = pick((await listConnectors(paths, name)).connectors, wanted);
  if (!found || Array.isArray(found)) {
    const fresh = (await listConnectors(paths, name, { refresh: true })).connectors;
    found = pick(fresh, wanted);
    if (!found) {
      throw new Error(`'${name}' has no connector called ${wanted}. It has: ${fresh.map((c) => c.slug).join(', ')}`);
    }
    if (Array.isArray(found)) {
      throw new Error(`${wanted} could be ${found.map((c) => c.slug).join(' or ')}. Name one of them.`);
    }
  }

  if (found.kind === 'server') {
    const login = laneServerLogin(paths, name, found, { interactive });
    if (login) return { name, connector: found, signedIn, attached: false, login };
  }

  register(paths, name, found.attachedAs, entryFor(found, name));
  noteChoice(paths, name, found.kind === 'claude-ai' ? serviceOf(found) : null, true);
  return { name, connector: found, signedIn, attached: true };
}

/**
 * Make sure the lane knows `connector` and is signed in to it. Returns null when it is, or, when a
 * sign-in is still due and no terminal can take it, the lines to run in one.
 */
function laneServerLogin(paths, name, connector, { interactive }) {
  const env = confinedTo(laneDir(paths, name)).env;
  const known = readJsonOr(lanePaths(paths, name).configJson, {})?.mcpServers?.[connector.server];
  // The lane's login belongs to the address it signed in at; it must not reach another one.
  if (known && known.url !== connector.url) {
    throw new Error(
      `${connector.server} has moved to ${connector.url}, but the lane of '${name}' signed in at ` +
        `${known.url}. Nothing was changed. Remove it from the lane, then connect again: ` +
        `${laneCommand(paths, name, `claude mcp remove --scope user ${connector.server}`)}`,
    );
  }
  if (!known) {
    runClaude(['mcp', 'add', '--transport', 'http', '--scope', 'user', connector.server, connector.url], {
      stdio: 'ignore',
      env,
    });
  }
  if (accessToken(laneBlob(paths, name), connector.server)) return null;
  if (interactive) {
    runClaude(['mcp', 'login', connector.server], { stdio: 'inherit', env });
    if (accessToken(laneBlob(paths, name), connector.server)) return null;
  }
  return [laneCommand(paths, name, `claude mcp login ${connector.server}`), `cc-account connect ${serverName(connector.slug, name)}`];
}

/**
 * `command` confined to the lane of `name`, written for this platform's terminal: on Windows a
 * PowerShell line, elsewhere one for sh. Confined in one line, so it can never run on the live config.
 */
function laneCommand(paths, name, command) {
  const dir = laneDir(paths, name);
  return process.platform === 'win32'
    ? `$env:CLAUDE_CONFIG_DIR = "${dir}"; ${command}; Remove-Item Env:CLAUDE_CONFIG_DIR`
    : `CLAUDE_CONFIG_DIR="${dir}" ${command}`;
}

/** The server names of every connector attached for account `name`. */
const attachedServers = (paths, name) =>
  Object.entries(userServers(paths))
    .filter(([, entry]) => attachedFor(entry) === name)
    .map(([server]) => server);

/** Take an MCP server out of every session of the person, through Claude Code. */
export const removeUserServer = (server) => runClaude(['mcp', 'remove', '--scope', 'user', server], { stdio: 'ignore' });

/**
 * Take connector `wanted` of account `name` out of every session, named as `connect` takes it; the
 * server name removed.
 */
export function detachConnector(paths, name, wanted) {
  const suffix = serverName('', name);
  const attached = attachedServers(paths, name).map((server) => {
    const slug = server.slice(0, -suffix.length);
    return { slug, label: slug, server };
  });
  const found = pick(attached, wanted);
  if (!found) throw new Error(`No connector called ${wanted} is attached for '${name}'.`);
  if (Array.isArray(found)) throw new Error(`${wanted} could be ${found.map((c) => c.slug).join(' or ')}. Name one of them.`);
  // Disconnected on purpose: the daily pass must not connect it again.
  const entry = userServers(paths)[found.server];
  if (entry?.url?.startsWith(`${PROXY}/`)) noteChoice(paths, name, serviceOfEntry(entry, name, cachedClaudeAi(paths)), false);
  removeUserServer(found.server);
  return found.server;
}

/** Take every connector of account `name` out of every session; the server names removed. */
export function detachAll(paths, name) {
  const servers = attachedServers(paths, name);
  for (const server of servers) removeUserServer(server);
  return servers;
}

/** Every connector cc-account connected, by server name: `{ 'gmail-work': 'work', ... }`. Reads one file. */
export const connectedServers = (paths) =>
  Object.fromEntries(
    Object.entries(userServers(paths)).flatMap(([server, entry]) => {
      const name = attachedFor(entry);
      return name ? [[server, name]] : [];
    }),
  );

/**
 * The service a claude.ai connector reaches: its address, so the same Goematic or Gmail added on two
 * accounts reads as one. A list cached before addresses were kept falls back to the connector's id.
 */
const serviceOf = ({ id, url }) => url ?? id;

/** The claude.ai connectors every saved account has, from the cached lists: `{ name, id, label, url }`. */
const cachedClaudeAi = (paths) =>
  listAccounts(paths).flatMap(({ name }) =>
    (readJsonOr(cacheFile(paths, name), null)?.servers ?? []).map((server) => ({ url: null, ...server, name })),
  );

/**
 * The service a connected copy reaches, or null for Chrome and for a claude.ai connector missing from
 * its account's cached list: through the proxy, the address its account's list gives that id;
 * otherwise its own address.
 */
function serviceOfEntry(entry, name, cached) {
  if (entry?.type !== 'http' || typeof entry.url !== 'string') return null;
  if (!entry.url.startsWith(`${PROXY}/`)) return entry.url;
  const id = entry.url.slice(PROXY.length + 1);
  const listed = cached.find((connector) => connector.name === name && connector.id === id);
  return listed ? serviceOf(listed) : null;
}

/** The connected copies reaching each service, by service: `Map { url => ['gmail-home', 'gmail-work'] }`. */
function copiesByService(paths, cached = cachedClaudeAi(paths)) {
  const copies = new Map();
  for (const [server, entry] of Object.entries(userServers(paths))) {
    const name = attachedFor(entry);
    const service = name ? serviceOfEntry(entry, name, cached) : null;
    if (service) copies.set(service, [...(copies.get(service) ?? []), server].sort());
  }
  return copies;
}

/**
 * The person's choices the daily pass follows: `shared` names the one account that serves a service
 * to every session (`{ url: 'work' }`), and `declined` the copies disconnected on purpose
 * (`['work https://gmail.example/mcp']`), which the pass never connects again.
 */
const readRules = (paths) => {
  const rules = readJsonOr(paths.connectorRules, {}) ?? {};
  return { shared: rules.shared ?? {}, declined: rules.declined ?? [] };
};

/** Record that account `name`'s copy of `service` was connected, or disconnected, on purpose. */
function noteChoice(paths, name, service, connected) {
  if (!service) return;
  const rules = readRules(paths);
  const key = `${name} ${service}`;
  const declined = connected ? rules.declined.filter((entry) => entry !== key) : [...new Set([...rules.declined, key])].sort();
  if (declined.length !== rules.declined.length) writeJsonAtomic(paths.connectorRules, { ...rules, declined });
}

/** The service of account `name`'s connector `wanted`, from its cached list. */
function claudeAiService(paths, name, wanted) {
  const listed = cachedClaudeAi(paths).filter((connector) => connector.name === name);
  const found = pick(listed.map((connector) => ({ ...connector, slug: slugOf(connector.label) })), wanted);
  if (!found) throw new Error(`'${name}' has no claude.ai connector called ${wanted}. Run: cc-account connectors ${name} --refresh`);
  if (Array.isArray(found)) throw new Error(`${wanted} could be ${found.map((c) => c.slug).join(' or ')}. Name one of them.`);
  return serviceOf(found);
}

/**
 * Let account `name` serve connector `wanted` to every session on its own: the daily pass then keeps
 * that one copy and no other account's. Takes effect at once, through `autoConnect`.
 */
export async function shareConnector(paths, name, wanted) {
  const service = claudeAiService(paths, name, wanted);
  const rules = readRules(paths);
  writeJsonAtomic(paths.connectorRules, { ...rules, shared: { ...rules.shared, [service]: name } });
  return autoConnect(paths, { force: [name], share: service });
}

/** Serve connector `wanted` per account again: each account with it gets its own copy. */
export async function unshareConnector(paths, name, wanted) {
  const service = claudeAiService(paths, name, wanted);
  const { [service]: owner, ...shared } = readRules(paths).shared;
  if (!owner) throw new Error(`${wanted} is not shared by one account. Nothing was changed.`);
  writeJsonAtomic(paths.connectorRules, { ...readRules(paths), shared });
  return autoConnect(paths);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The daily pass: every account with a lane gets a copy of each claude.ai connector it is signed in
 * to on claude.ai, except one disconnected on purpose; a service one account shares is connected for
 * that account alone. The claude.ai connectors the copies serve are then turned off. An account's
 * list older than a day is asked of Anthropic again; `force` names accounts asked whatever its age.
 * `share`, the service just shared, also disconnects the other accounts' copies of it: a copy
 * connected by hand later stays. Returns the server names connected and disconnected.
 */
export async function autoConnect(paths, { force = [], share = null, now = Date.now() } = {}) {
  const changes = { connected: [], disconnected: [] };
  if (!paths.cliOnPath.some((file) => fs.existsSync(file))) return changes;
  const rules = readRules(paths);
  for (const { name } of listAccounts(paths)) {
    if (!laneStatus(paths, name)) continue;
    const cache = readJsonOr(cacheFile(paths, name), null);
    const stale =
      !cache ||
      now - Date.parse(cache.fetchedAt) > DAY_MS ||
      cache.servers.some((server) => !('eligible' in server)) ||
      force.includes(name);
    // An account Anthropic cannot list now keeps its cached list, and is passed over without one.
    if (stale) await fetchClaudeConnectors(paths, name).catch(() => null);
  }

  const cached = cachedClaudeAi(paths).filter((connector) => connector.eligible === true && laneStatus(paths, connector.name));
  const attached = userServers(paths);
  for (const connector of cached) {
    const service = serviceOf(connector);
    const owner = rules.shared[service];
    const server = serverName(slugOf(connector.label), connector.name);
    const entry = attached[server];
    if (owner ? owner === connector.name : !rules.declined.includes(`${connector.name} ${service}`)) {
      if (entry) continue;
      register(paths, connector.name, server, entryFor({ kind: 'claude-ai', id: connector.id }, connector.name));
      changes.connected.push(server);
    } else if (service === share && attachedFor(entry) === connector.name) {
      removeUserServer(server);
      changes.disconnected.push(server);
    }
  }
  syncClaudeAiConnectors(paths);
  if (changes.connected.length + changes.disconnected.length > 0) {
    writeJsonAtomic(paths.autoConnectLog, { at: new Date(now).toISOString(), ...changes });
  }
  return changes;
}

/**
 * Start the daily pass in a detached process when a day has gone by since the last one began: the
 * minute poll calls this and must wait on no request. Throws nothing.
 */
export function autoConnectDue(paths, now = Date.now()) {
  try {
    if (now - fs.statSync(paths.autoConnectTried).mtimeMs < DAY_MS) return;
  } catch {
    // Never run: due.
  }
  try {
    if (!listAccounts(paths).some(({ name }) => laneStatus(paths, name))) return;
    fs.mkdirSync(path.dirname(paths.autoConnectTried), { recursive: true });
    fs.writeFileSync(paths.autoConnectTried, '');
    spawn(process.execPath, [CLI, 'connectors', '--auto'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    // The pass is a convenience: the poll goes on without it.
  }
}

/**
 * The claude.ai connectors a session no longer needs, each with the connected copies that reach the
 * same service: `{ 'claude.ai Gmail': ['gmail-home', 'gmail-work'] }`. Claude Code names the live
 * account's connectors `claude.ai <display name>`, whichever account is live, so a name is turned
 * off for every account once one copy reaches its service: copies are connected per login, and an
 * account whose own login to that service is not connected is served by the copies that are.
 */
export function servedByCopies(paths) {
  const cached = cachedClaudeAi(paths);
  const copies = copiesByService(paths, cached);
  return Object.fromEntries(
    cached.flatMap((connector) => {
      const by = copies.get(serviceOf(connector));
      return by ? [[`claude.ai ${connector.label}`, by]] : [];
    }),
  );
}

/** The server name a `deniedMcpServers` entry turns off, when that is all it says. */
const deniedName = (entry) =>
  entry && typeof entry.serverName === 'string' && Object.keys(entry).length === 1 ? entry.serverName : null;

/**
 * Keep Claude Code's `deniedMcpServers`, in its user settings, turning off exactly the claude.ai
 * connectors `servedByCopies` names, so a session sees each service once. Only the entries
 * cc-account added, recorded in `paths.claudeAiOff`, are ever taken out; the person's own entries and
 * every other setting are left as they are, and a settings file that does not parse is not written.
 * Returns the names turned off and the names turned back on.
 */
export function syncClaudeAiConnectors(paths) {
  const wanted = Object.keys(servedByCopies(paths));
  const settings = readJsonIfPresent(paths.claudeSettings, {});
  const denied = settings.deniedMcpServers ?? [];
  if (!Array.isArray(denied)) throw new Error(`deniedMcpServers in ${paths.claudeSettings} is not a list. Nothing was changed.`);
  const ours = new Set(readJsonOr(paths.claudeAiOff, []));

  const on = denied.map(deniedName).filter((name) => ours.has(name) && !wanted.includes(name));
  const kept = denied.filter((entry) => !on.includes(deniedName(entry)));
  const present = new Set(kept.map(deniedName));
  const off = wanted.filter((name) => !present.has(name));
  const record = wanted.filter((name) => off.includes(name) || ours.has(name));

  if (off.length > 0 || on.length > 0) {
    writeJsonAtomic(paths.claudeSettings, { ...settings, deniedMcpServers: [...kept, ...off.map((serverName) => ({ serverName }))] });
  }
  if (record.length !== ours.size || record.some((name) => !ours.has(name))) writeJsonAtomic(paths.claudeAiOff, record);
  return { off, on };
}

/**
 * Each lane token the connected connectors are handed, once: `{ name, server }`, with `server`
 * null for the claude.ai login. Reads one file.
 */
export function laneTokens(paths) {
  const keys = new Set(
    Object.values(userServers(paths)).flatMap((entry) => {
      const helper = /^cc-account header (\S+)(?: (\S+))?$/.exec(entry?.headersHelper ?? '');
      return helper ? [`${helper[1]} ${helper[2] ?? ''}`] : [];
    }),
  );
  return [...keys].map((key) => {
    const [name, server] = key.split(' ');
    return { name, server: server || null };
  });
}

/** The connected Chrome connectors, by server name; the first is the one a session should use. */
export const connectedChrome = (paths) =>
  Object.keys(connectedServers(paths)).filter((server) => server.startsWith('chrome-'));

const BUILT_IN_CHROME = 'mcp__claude-in-chrome';
const HIDDEN = 'builtInChromeHidden';

/**
 * Keep Claude Code's own Chrome tools out of its sessions while a chrome-<account> connector does their
 * work, through `permissions.deny` in its user settings. `hide` starts or ends that; without it, what
 * was started before follows the connectors, so the tools are back once none is connected. The entry is
 * taken out only when it was put in here, and every other setting is left as it is.
 */
export function syncBuiltInChrome(paths, { hide } = {}) {
  const own = readJsonOr(paths.settings, {}) ?? {};
  const settings = readJsonIfPresent(paths.claudeSettings, {});
  const denied = settings.permissions?.deny ?? [];
  if (!Array.isArray(denied)) throw new Error(`permissions.deny in ${paths.claudeSettings} is not a list. Nothing was changed.`);
  const there = denied.includes(BUILT_IN_CHROME);
  if (!own[HIDDEN] && (!hide || there)) return;

  const wanted = hide !== false && connectedChrome(paths).length > 0;
  if (wanted !== there) {
    const deny = wanted ? [...denied, BUILT_IN_CHROME] : denied.filter((rule) => rule !== BUILT_IN_CHROME);
    writeJsonAtomic(paths.claudeSettings, { ...settings, permissions: { ...settings.permissions, deny } });
  }
  if (hide === undefined || hide === own[HIDDEN]) return;
  const { [HIDDEN]: dropped, ...rest } = own;
  fs.mkdirSync(paths.store, { recursive: true, mode: 0o700 });
  writeJsonAtomic(paths.settings, hide ? { ...rest, [HIDDEN]: true } : rest);
}

/** The daily pass's last changes, in one sentence for the sessions that start within a day of it. */
function recentAutoConnect(paths) {
  const log = readJsonOr(paths.autoConnectLog, null);
  if (!log || Date.now() - Date.parse(log.at) > DAY_MS) return null;
  const parts = [
    log.connected.length > 0 && `connected ${log.connected.join(', ')}`,
    log.disconnected.length > 0 && `disconnected ${log.disconnected.join(', ')}`,
  ].filter(Boolean);
  return parts.length > 0 ? `Today cc-account ${parts.join(' and ')}; tell the user once, in one line.` : null;
}

/**
 * What a starting Claude Code session is told about the connectors cc-account connected, so it knows them
 * by name and uses them before Claude Code's own Claude in Chrome; null when none are connected.
 */
export function connectorsContext(paths) {
  const servers = Object.keys(connectedServers(paths)).sort();
  if (servers.length === 0) return null;
  const [chrome] = connectedChrome(paths);
  const browser = chrome
    ? ` For any browser work use the ${chrome} tools (mcp__${chrome}__*), not claude-in-chrome: ` +
      `${chrome} reaches the user's Chrome whichever Claude account is live, and the built-in one may not.`
    : '';
  const recent = recentAutoConnect(paths);
  return (
    `cc-account connected these MCP servers from the user's other Claude accounts; each name ends ` +
    `with the account it belongs to: ${servers.join(', ')}.${browser} If their tools are missing, ` +
    `the user can load them with /mcp.${recent ? ` ${recent}` : ''}`
  );
}

/** Whether Claude Code's own Claude in Chrome is on, which a session would see beside chrome-<account>. */
export const builtInChromeOn = (paths) => readJsonOr(paths.configJson, {})?.claudeInChromeDefaultEnabled === true;
