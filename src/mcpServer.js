import { createHash } from 'node:crypto';
import path from 'node:path';

import { accountDir } from './accounts.js';
import { switchIfDue } from './autoSwitch.js';
import { fuelReport } from './fuelReport.js';
import { readJson, readJsonOr } from './jsonFile.js';
import { parseLine, readLines } from './jsonLines.js';
import { boostNow, dollarsPerPercent, endLease, estimatedDollars, noteTake, readLeases, renewLease, takeLease } from './leases.js';
import { publishOutlook } from './outlook.js';
import { startMails } from './resetMail.js';
import { readUsage, refreshUsage } from './usage.js';

/**
 * `cc-account mcp`: the one way other programs ask cc-account. A stdio MCP server the program starts
 * and that ends with it, so nothing keeps running. A client subscribed to the fuel resource is told
 * when the answer changes enough to act on.
 */
const { version } = readJson(new URL('../package.json', import.meta.url));
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const FUEL_URI = 'cc-account://fuel';
const LOOK_EVERY_MS = 60 * 1000;
// How far `free` moves, as a part of `target`, before subscribers hear of it.
const WORTH_TELLING = 0.1;

const text = (description) => ({ type: 'string', minLength: 1, maxLength: 200, description });
const number = (description, limits = {}) => ({ type: 'number', description, ...limits });
const WORK = {
  work: text('Your own name for the piece of work, the same for all its turns.'),
  turn: text('Your own id for this turn. The same work and turn always mean the same lease.'),
};
const object = (properties, required = []) => ({ type: 'object', properties, required });
const LEASE_ANSWER = object({ granted: { type: 'boolean' }, refused: { type: 'string' }, text: { type: 'string' } });

const TOOLS = [
  {
    name: 'fuel',
    description:
      'How much to push now, for all programs together. Amounts are dollars of work per hour at API prices: divide by ' +
      'the price of your model for tokens. free: how much more than now; below zero, slow down. target: the pace that ' +
      'wastes nothing. most: the fastest pace that never runs out. using: the pace of the last hour. push: target ' +
      'divided by using, so 1.5 means half as much again. free, using and push are null while the last hour is not ' +
      'measured. freeAt: with nothing to use now, the unix second when there is again. estimated: true until the ' +
      'dollars are learned from the costs reported with give_back_account. pool: the same on every machine that ' +
      'shares these amounts, so count them once there.',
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
      },
      ['version', 'pool', 'free', 'target', 'most', 'using', 'push', 'freeAt', 'estimated'],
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

/** What is wrong with a tool's arguments, or null: required ones there, each of its type and limits. */
function problemWith(schema, args) {
  for (const key of schema.required) if (args[key] === undefined) return `'${key}' is missing.`;
  for (const [key, value] of Object.entries(args)) {
    const wanted = schema.properties[key];
    if (!wanted) return `'${key}' is not an argument of this tool.`;
    if (typeof value !== wanted.type) return `'${key}' must be a ${wanted.type}.`;
    if (wanted.type === 'string' && (value.length < wanted.minLength || value.length > wanted.maxLength)) return `'${key}' must have 1 to ${wanted.maxLength} characters.`;
    if (wanted.type === 'number' && !(value >= (wanted.minimum ?? -Infinity) && value <= (wanted.maximum ?? Infinity))) return `'${key}' is out of range.`;
  }
  return null;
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
  await refreshUsage(paths);
  try {
    switchIfDue(paths);
    publishOutlook(paths);
  } catch {
    // The amount is owed whether or not a switch could be made; the next question tries it again.
  }
  startMails(paths);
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
  };
}

const HANDLERS = {
  fuel: fuelAnswer,
  take_account: async (paths, args) => {
    await refreshUsage(paths);
    return takeLease(paths, args);
  },
  renew_account: renewLease,
  give_back_account: endLease,
};

/** Whether a program would act differently on `next` than on `last`. */
const worthTelling = (last, next) =>
  (last.freeAt === null) !== (next.freeAt === null) ||
  (last.free === null) !== (next.free === null) ||
  Math.abs((last.free ?? last.target) - (next.free ?? next.target)) >= WORTH_TELLING * Math.max(last.target, next.target, 1);

/** Serve one client until its input ends. */
export function runMcpServer(paths, { input, output, lookEveryMs = LOOK_EVERY_MS }) {
  return new Promise((resolve) => {
    const send = (message) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    let told = null;
    let timer = null;
    let pending = 0;
    let ended = false;
    const settle = () => {
      if (ended && pending === 0) resolve();
    };

    async function look() {
      try {
        const next = await fuelAnswer(paths);
        if (told && worthTelling(told, next)) send({ method: 'notifications/resources/updated', params: { uri: FUEL_URI } });
        else if (told) return;
        told = next;
      } catch {
        // A file being replaced or a busy lock: the next look finds it.
      }
    }

    async function callTool({ name, arguments: args = {} } = {}) {
      const tool = TOOLS.find((candidate) => candidate.name === name);
      if (!tool) throw Object.assign(new Error(`Unknown tool '${name}'.`), { code: -32602 });
      const failed = (message) => ({ content: [{ type: 'text', text: message }], isError: true });
      const problem = problemWith(tool.inputSchema, args);
      if (problem) return failed(problem);
      try {
        const answer = await HANDLERS[name](paths, args);
        return { content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer };
      } catch (error) {
        return failed(error.message);
      }
    }

    const methods = {
      initialize: ({ protocolVersion } = {}) => ({
        protocolVersion: PROTOCOLS.includes(protocolVersion) ? protocolVersion : PROTOCOLS[1],
        capabilities: { tools: {}, resources: { subscribe: true } },
        serverInfo: { name: 'cc-account', version },
      }),
      ping: () => ({}),
      'tools/list': () => ({ tools: TOOLS }),
      'tools/call': callTool,
      'resources/list': () => ({ resources: [{ uri: FUEL_URI, name: 'fuel', description: 'The answer of the fuel tool.', mimeType: 'application/json' }] }),
      'resources/templates/list': () => ({ resourceTemplates: [] }),
      'resources/read': async ({ uri } = {}) => {
        if (uri !== FUEL_URI) throw Object.assign(new Error(`Unknown resource '${uri}'.`), { code: -32002 });
        return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(await fuelAnswer(paths)) }] };
      },
      'resources/subscribe': () => {
        if (!timer) {
          void look();
          timer = setInterval(look, lookEveryMs);
        }
        return {};
      },
      'resources/unsubscribe': () => {
        clearInterval(timer);
        timer = null;
        told = null;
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
        clearInterval(timer);
        settle();
      },
    );
  });
}
