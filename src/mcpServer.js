import { createHash } from 'node:crypto';
import path from 'node:path';

import { accountDir } from './accounts.js';
import { ACCOUNT_TOOLS, accountHandlers } from './accountTools.js';
import { connectorsContext } from './connectors.js';
import { fuelReport } from './fuelReport.js';
import { readJson, readJsonOr } from './jsonFile.js';
import { parseLine, readLines } from './jsonLines.js';
import { boostNow, dollarsPerPercent, endLease, estimatedDollars, noteTake, readLeases, renewLease, takeLease } from './leases.js';
import { statusReport, warningsOf } from './statusReport.js';
import { number, object, problemWith, text } from './toolSchema.js';
import { bringUpToDate } from './upkeep.js';
import { readUsage, refreshUsage } from './usage.js';

/**
 * `cc-account mcp`: the one way other programs and agents ask cc-account. A stdio MCP server the program
 * starts and that ends with it, so nothing keeps running. A client subscribed to a resource is told
 * when its answer changes enough to act on.
 */
const { version } = readJson(new URL('../package.json', import.meta.url));
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const FUEL_URI = 'cc-account://fuel';
const STATUS_URI = 'cc-account://status';
const EVERY_MINUTE_MS = 60 * 1000;
// How far `free` moves, as a part of `target`, before subscribers hear of it.
const WORTH_TELLING = 0.1;

const WORK = {
  work: text('Your own name for the piece of work, the same for all its turns.'),
  turn: text('Your own id for this turn. The same work and turn always mean the same lease.'),
};
const LEASE_ANSWER = object({ granted: { type: 'boolean' }, refused: { type: 'string' }, text: { type: 'string' } });

const TOOLS = [
  ...ACCOUNT_TOOLS,
  {
    name: 'fuel',
    description:
      'How much to push now, for all programs together. Amounts are dollars of work per hour at API prices: divide by ' +
      'the price of your model for tokens. free: how much more than now; below zero, slow down. target: the pace that ' +
      'wastes nothing. most: the fastest pace that never runs out. using: the pace of the last hour. push: target ' +
      'divided by using, so 1.5 means half as much again. free, using and push are null while the last hour is not ' +
      'measured. freeAt: with nothing to use now, the unix second when there is again. estimated: true until the ' +
      'dollars are learned from the costs reported with give_back_account. pool: the same on every machine that ' +
      'shares these amounts, so count them once there. warnings: what your person should be told, the same as in status.',
    inputSchema: object({
      model: text('Plan for this model where it has a limit of its own, such as Fable.'),
      program: text('Your program\'s name. Needed with `taking`.'),
      taking: number('The pace you work at now, in dollars per hour. Other programs then see that much less free for ten minutes.', { minimum: 0 }),
      share: number('The part of `free` this machine may use, when several machines share it. 1 when left out.', { minimum: 0, maximum: 1 }),
    }),
    outputSchema: object(
      {
        version: { type: 'string' },
        pool: { type: 'string' },
        free: { type: ['number', 'null'] },
        target: { type: 'number' },
        most: { type: 'number' },
        using: { type: ['number', 'null'] },
        push: { type: ['number', 'null'] },
        freeAt: { type: ['number', 'null'] },
        estimated: { type: 'boolean' },
        warnings: { type: 'array', items: { type: 'object' } },
      },
      ['version', 'pool', 'free', 'target', 'most', 'using', 'push', 'freeAt', 'estimated', 'warnings'],
    ),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'take_account',
    description:
      'Somewhere to run one turn: cc-account chooses the account. Run claude with CLAUDE_CONFIG_DIR set to `configDir`, for that process alone. The account ' +
      'does not change during the turn; ask again for the next one. The lease ends at `endsAt` unless renewed. Refused: ' +
      'not-saved, full, no-lane, lane-shut, login-ended, nothing-free (see freeAt).',
    inputSchema: object({
      program: text('Your program\'s name.'),
      ...WORK,
      model: text('The model the turn needs.'),
      account: text('Only when the work must run on this one account, by its saved name.'),
      session: text('The Claude Code session id to resume. Its conversation is brought to the account; when `allowAccountSwitch` is true, resume it with claude -p --resume <id> --allow-account-switch.'),
    }, ['program', 'work', 'turn']),
    outputSchema: LEASE_ANSWER,
  },
  {
    name: 'renew_account',
    description: 'Keep a lease for five more minutes. Call it about once a minute while the turn runs.',
    inputSchema: object(WORK, ['work', 'turn']),
    outputSchema: LEASE_ANSWER,
  },
  {
    name: 'give_back_account',
    description: 'End a lease when its turn has ended, with what the turn cost.',
    inputSchema: object({ ...WORK, costUsd: number('What the turn cost at API prices: total_cost_usd of claude -p.', { minimum: 0 }) }, ['work', 'turn']),
    outputSchema: object({ ended: { type: 'boolean' }, account: { type: 'string' }, refused: { type: 'string' } }),
  },
];

const INSTRUCTIONS =
  "cc-account looks after the person's AI accounts on this computer and moves Claude Code to the next account when one is " +
  'used up. Use `status` when they ask about limits, quota or accounts, and before long work. Use `switch_account`, ' +
  '`renew_login`, `change_setting` and `update` when they ask for it. `fuel` and the tools that take, renew and give back an account ' +
  'are for programs that start agents themselves.';

/**
 * What an agent is told when it connects: what the tools are for, what its person should hear now, and in
 * Claude Code, the only one that has them, the connectors of the other accounts.
 */
function instructionsFor(paths, client) {
  const parts = [INSTRUCTIONS];
  try {
    const warnings = warningsOf(paths).filter(({ kind, level }) => level !== 'info' || kind === 'update');
    if (warnings.length > 0) parts.push(`Tell the person in your first reply:\n${warnings.map((warning) => `- ${warning.text}`).join('\n')}`);
    const connectors = client === 'claude-code' ? connectorsContext(paths) : null;
    if (connectors) parts.push(connectors);
  } catch {
    // A connection never fails for a warning; `status` says what is wrong.
  }
  return parts.join('\n\n');
}

/**
 * One code for the accounts planned with, the same on every machine that holds the same ones whatever
 * their names there, so a program on several machines counts their room once. It names no account.
 */
function poolOf(paths, accounts) {
  const ids = accounts
    .filter((account) => account.refused !== 'not-in-rotation')
    .map(({ name }) => readJsonOr(path.join(accountDir(paths, name), 'oauthAccount.json'), {})?.accountUuid ?? name);
  return createHash('sha256').update(ids.sort().join(' ')).digest('hex').slice(0, 16);
}

/** How much another program can push, in dollars per hour. Accounts stay out of it: choosing one is ours. */
async function fuelAnswer(paths, { model = null, program = null, taking, share = 1 } = {}) {
  if (taking !== undefined && !program) throw new Error("'taking' needs 'program'.");
  await bringUpToDate(paths);
  const learned = dollarsPerPercent(readLeases(paths).costs, readUsage(paths));
  const price = (learned ?? estimatedDollars(paths)) * boostNow(paths);
  if (taking !== undefined) await noteTake(paths, program, taking / price);
  const report = fuelReport(paths, { model });
  const declared = Object.values(readLeases(paths).takes);
  const taken = declared.reduce((total, take) => total + take.perHour, 0);
  // The last hour's use already holds what programs were taking; a pace just declared may not be in it yet.
  const using = report.using === null && declared.length === 0 ? null : Math.max(report.using ?? 0, taken);
  return {
    version,
    pool: poolOf(paths, report.accounts),
    free: using === null ? null : (report.rate - using) * price * share,
    target: report.rate * price,
    most: report.most * price,
    using: using === null ? null : using * price,
    push: using > 0 ? report.rate / using : null,
    freeAt: report.freeAt,
    estimated: learned === null,
    warnings: warningsOf(paths),
  };
}

const PROGRAM_HANDLERS = {
  fuel: fuelAnswer,
  take_account: async (paths, args) => {
    await refreshUsage(paths);
    return takeLease(paths, args);
  },
  renew_account: renewLease,
  give_back_account: endLease,
};

const toldBy = ({ accounts, warnings }) => JSON.stringify([accounts.find(({ active }) => active)?.name, warnings.map(({ id }) => id)]);

/**
 * What a client can subscribe to, by address: the tool that gives the answer, `look`, a quick reading of it, and
 * `changed`, whether anyone would act differently on the next reading than on the last.
 */
const RESOURCES = {
  [FUEL_URI]: {
    tool: 'fuel',
    look: fuelAnswer,
    changed: (last, next) =>
      (last.freeAt === null) !== (next.freeAt === null) ||
      (last.free === null) !== (next.free === null) ||
      Math.abs((last.free ?? last.target) - (next.free ?? next.target)) >= WORTH_TELLING * Math.max(last.target, next.target, 1),
  },
  [STATUS_URI]: {
    tool: 'status',
    // The other agents' programs are started for a question, not to keep watch.
    look: async (paths) => {
      await bringUpToDate(paths);
      return statusReport(paths, { agents: false });
    },
    changed: (last, next) => toldBy(last) !== toldBy(next),
  },
};

const resourceAt = (uri) => {
  if (!Object.hasOwn(RESOURCES, uri ?? '')) throw Object.assign(new Error(`Unknown resource '${uri}'.`), { code: -32002 });
  return RESOURCES[uri];
};

/** Serve one client until its input ends. `everyMinute` is run at once and each minute after; `run` starts cc-account. */
export function runMcpServer(paths, { input, output, lookEveryMs = EVERY_MINUTE_MS, everyMinute = null, run }) {
  return new Promise((resolve) => {
    const send = (message) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const handlers = { ...PROGRAM_HANDLERS, ...accountHandlers({ run }) };
    // The address of each resource the client follows, with its timer and the reading it was last told of.
    const followed = new Map();
    let pending = 0;
    let ended = false;
    const settle = () => {
      if (ended && pending === 0) resolve();
    };

    const keepGoing = () => {
      try {
        everyMinute();
      } catch {
        // A file being replaced: the next minute finds it.
      }
    };
    const minutes = everyMinute && setInterval(keepGoing, EVERY_MINUTE_MS);
    if (everyMinute) keepGoing();

    async function look(uri) {
      const { look: read, changed } = RESOURCES[uri];
      try {
        const next = await read(paths);
        const entry = followed.get(uri);
        if (!entry) return;
        if (entry.told && changed(entry.told, next)) send({ method: 'notifications/resources/updated', params: { uri } });
        else if (entry.told) return;
        entry.told = next;
      } catch {
        // A file being replaced or a busy lock: the next look finds it.
      }
    }

    function unfollow(uri) {
      clearInterval(followed.get(uri)?.timer);
      followed.delete(uri);
    }

    async function callTool({ name, arguments: args = {} } = {}) {
      const tool = TOOLS.find((candidate) => candidate.name === name);
      if (!tool) throw Object.assign(new Error(`Unknown tool '${name}'.`), { code: -32602 });
      const failed = (message) => ({ content: [{ type: 'text', text: message }], isError: true });
      const problem = problemWith(tool.inputSchema, args);
      if (problem) return failed(problem);
      try {
        const answer = await handlers[name](paths, args);
        return { content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer };
      } catch (error) {
        return failed(error.message);
      }
    }

    const methods = {
      initialize: ({ protocolVersion, clientInfo } = {}) => ({
        protocolVersion: PROTOCOLS.includes(protocolVersion) ? protocolVersion : PROTOCOLS[1],
        capabilities: { tools: {}, resources: { subscribe: true } },
        serverInfo: { name: 'cc-account', version },
        instructions: instructionsFor(paths, clientInfo?.name),
      }),
      ping: () => ({}),
      'tools/list': () => ({ tools: TOOLS }),
      'tools/call': callTool,
      'resources/list': () => ({
        resources: Object.entries(RESOURCES).map(([uri, { tool }]) => ({ uri, name: tool, description: `The answer of the ${tool} tool.`, mimeType: 'application/json' })),
      }),
      'resources/templates/list': () => ({ resourceTemplates: [] }),
      'resources/read': async ({ uri } = {}) => {
        const { tool } = resourceAt(uri);
        return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(await handlers[tool](paths, {})) }] };
      },
      'resources/subscribe': ({ uri } = {}) => {
        resourceAt(uri);
        if (!followed.has(uri)) {
          followed.set(uri, { told: null, timer: setInterval(look, lookEveryMs, uri) });
          void look(uri);
        }
        return {};
      },
      'resources/unsubscribe': ({ uri } = {}) => {
        unfollow(uri);
        return {};
      },
    };

    async function answer(line) {
      const message = parseLine(line);
      // Notifications and answers need no reply; a line that is not a request cannot get one.
      if (!message?.method || message.id === undefined) return;
      const { id, method, params } = message;
      if (!Object.hasOwn(methods, method)) return send({ id, error: { code: -32601, message: 'Method not found' } });
      try {
        send({ id, result: await methods[method](params) });
      } catch (error) {
        send({ id, error: { code: error.code ?? -32603, message: error.message } });
      }
    }

    readLines(
      input,
      (line) => {
        pending += 1;
        void answer(line).finally(() => {
          pending -= 1;
          settle();
        });
      },
      () => {
        ended = true;
        clearInterval(minutes);
        for (const uri of [...followed.keys()]) unfollow(uri);
        settle();
      },
    );
  });
}
