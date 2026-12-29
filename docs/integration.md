# Use cc-account from your program

For any program that runs AI agents or talks to the person who owns the accounts: a task runner, a chat app, a dashboard,
another agent. It asks cc-account over MCP, so it needs no plugin and no knowledge of Claude Code, Codex or Antigravity.

What it gains:

- **No quota lost.** It works as fast as the weekly limits allow, and never faster than they last.
- **No work stopped.** It knows when to slow down, when to wait and until when.
- **No login that ends unnoticed.** It shows its person what needs doing, with a button that does it.

## Connect

Install cc-account on the computer that has the accounts, then start it as a stdio MCP server:

```json
{ "command": "cc-account", "args": ["mcp"] }
```

On Windows, a program that cannot start a `.cmd` file uses `"command": "cmd", "args": ["/c", "cc-account", "mcp"]`.

Keep the connection open while your program runs. Meanwhile cc-account reads the limits, switches account when one is used
up, renews what it can and sends its mails, all by itself. Open a new connection every few hours, so that you get the
version an update has installed.

Give `instructions`, from the answer to `initialize`, to your model if it talks to the person.

## The four things to build

Each one works without the others. The first is the one no program should leave out.

### 1. Show the warnings

`status` and `fuel` both answer with `warnings`, the most pressing first:

```json
{
  "id": "login:work:warn",
  "kind": "login",
  "level": "warn",
  "account": "work",
  "text": "'work' login expires in 2d. Renew: cc-account renew work",
  "action": { "tool": "renew_login", "arguments": { "account": "work", "lane": false } }
}
```

- Show `text` where the person looks: a banner, a message, a push notification.
- Show each `id` once. It changes when the warning gets more pressing, so a login says it again in its last hour.
  Forget an `id` when it is no longer in the list.
- With an `action`, offer a button. When the person agrees, call that tool with those arguments. Without one, only the
  person can settle it, as `text` says.
- `urgent` deserves an interruption, `warn` a visible line, `info` a quiet note.

| `kind` | Means | What to do |
|---|---|---|
| `login` | An account's login ends within three days, or has ended | Offer to renew |
| `lane-login` | The same for its second login, which gives turns and connectors | Offer to renew |
| `no-quota` | No account can take work | Hold new work until `freeAt` of `fuel` |
| `question` | cc-account stopped switching and needs an answer | Ask which account, then `switch_account` |
| `free-reset` | A free weekly reset is about to be lost, or its account is full | Tell the person: only they can press it, on claude.ai |
| `switched` | cc-account has just moved to another account | Nothing |
| `update` | A new version is installed, could not be, or waits for a yes | Offer the `action`, if there is one |

`renew_login` answers at once and opens the browser on the computer cc-account runs on, where the person signs in. Ask
`status` every few seconds after it: `renewal.state` goes from `waiting` to `done` or `failed`, and `renewal.text` says why.

### 2. Work at the right speed

Ask `fuel` once a minute and follow it. Amounts are dollars of work per hour at API prices, so divide by your model's price
for tokens.

| Field | Use it to |
|---|---|
| `free` | Add work when it is above zero, by that much. Slow down when it is below zero. |
| `target` | Know the speed that wastes nothing. |
| `most` | Never go faster than this. |
| `freeAt` | Wait until then when there is nothing to use now. It is null otherwise. |
| `estimated` | Know that the dollars are a first guess. Report costs (part 3) and they are learned. |

- `free` is null while the last hour is not measured yet: work at `target`.
- Say what you use with `program` and `taking`. Other programs then see that much less for ten minutes, and two programs never
  spend the same quota twice.
- With several machines on the same accounts, `pool` is the same on each: count its room once, and give each machine its
  `share`.

### 3. Run each turn on the best account

For programs that start `claude` themselves. cc-account chooses the account, and several can work at once.

1. `take_account` with your `program`, a name for the `work` and an id for the `turn`.
2. When `granted` is true, start `claude` with the environment variable `CLAUDE_CONFIG_DIR` set to `configDir`, for that
   process alone.
3. `renew_account` once a minute while it runs. A lease ends by itself after five minutes, so a crash blocks nothing.
4. `give_back_account` with `costUsd`, the `total_cost_usd` that `claude -p` reports.

Work stays on its account until that one is full. To go on with a conversation, pass its `session` id: when
`allowAccountSwitch` is true, resume it with `claude -p --resume <id> --allow-account-switch`.

When `granted` is false, `refused` says why:

| `refused` | What to do |
|---|---|
| `nothing-free`, `full` | Wait until `freeAt`, a unix second |
| `no-lane`, `lane-shut`, `login-ended` | The account needs its second login: offer `renew_login` with `"lane": true` |
| `not-saved` | The account you named does not exist |
| `no-lease` | The lease has ended: take the account again |

Each account needs that second login once: `cc-account lane <name>`.

### 4. Show the limits

`status` holds what a status bar or a dashboard shows: `summary` in one line, `accounts` with every limit and the unix
second it starts again, and `pace` with how fast all of them are used, what lasts and when they run out. Codex and
Antigravity on this computer are among the accounts.

A settings page can be drawn from `settings`: each has a `key`, a `label`, a `value` and, where the choice is fixed, its
`options`. Save with `change_setting`.

## Be told instead of asking

Subscribe to the resource `cc-account://status` to hear of a new warning or a switch, and to `cc-account://fuel` to hear
when the speed changes enough to act on. The message is `notifications/resources/updated`, without the answer: ask the tool
again when it comes. cc-account looks once a minute.

## A complete example

Shows each warning once and prints the speed to work at. Node 22, no packages:

```js
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const server = spawn('cc-account mcp', { shell: true, stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map();
let lastId = 0;

const send = (message) => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const call = (method, params) =>
  new Promise((resolve) => {
    waiting.set(++lastId, resolve);
    send({ id: lastId, method, params });
  });
const tool = async (name, args = {}) => {
  const { result, error } = await call('tools/call', { name, arguments: args });
  if (error || result.isError) throw new Error(error?.message ?? result.content[0].text);
  return result.structuredContent;
};

const shown = new Set();
async function look() {
  const { target, free, freeAt, warnings } = await tool('fuel');
  for (const { id, level, text, action } of warnings) {
    if (!shown.has(id)) console.log(`[${level}] ${text}${action ? ` (button: ${action.tool})` : ''}`);
  }
  shown.clear();
  for (const { id } of warnings) shown.add(id);
  if (freeAt) console.log(`Nothing to use until ${new Date(freeAt * 1000).toLocaleString()}.`);
  else console.log(`Work at $${target.toFixed(2)} an hour${free === null ? '' : free < 0 ? ': slow down' : ': there is room for more'}.`);
}

readline.createInterface({ input: server.stdout }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined) {
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  } else if (message.method === 'notifications/resources/updated') look().catch(console.error);
});

await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'my-program', version: '1.0.0' } });
send({ method: 'notifications/initialized' });
await call('resources/subscribe', { uri: 'cc-account://status' });
await look();
setInterval(() => look().catch(console.error), 60_000);
```

## Limits

- cc-account runs on the computer that has the accounts. A program elsewhere needs a part of its own there to ask it.
- `take_account` gives Claude accounts only. Codex and Antigravity appear in `status`, and run on their own login.
- `renew_login` does not run on macOS: `action` is null there, and `text` says how to sign in.
- An MCP server speaks only when asked, at the start of a session, or to a client that subscribes. An agent that does none of
  these in the middle of a session hears a new warning at its next question to cc-account.
- No answer holds a token. The browser that signs an account in is set in a terminal only.
