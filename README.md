# cc-account

Keep your own separate Claude Code accounts, such as work and personal, on one computer, and switch
between them in one command, or automatically when you turn that on. No browser, no magic link, no
re-authorization - until a login expires, and then one command signs that account in again. Zero
dependencies; install from npm or as a Claude Code plugin.

It is for accounts that are all yours: logins stay on your computer and go only to Anthropic. It is not
made by Anthropic or affiliated with it, and
[Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance) apply to each account you use.

![cc-account use work: the outgoing account is saved, then the terminal reports it is now on work,
me@company.com, on a max plan](docs/images/switch.svg)

Running sessions pick up the new account on their next API call, so nothing needs restarting.

Each account keeps its own snapshot, and `list` says how long each login still refreshes for:

![cc-account list: personal, active, expires in 2 days; work expires in 18 days; a warning offers to
renew personal now, numbered 1 renew, 2 not now, 0 leave the rest](docs/images/list.svg)

## Why it takes a tool

Signing in mints an OAuth token. Every step of that flow - the web login, the emailed link, the
authorization window - exists only to produce it. Save the token once per account and every later
switch is a copy.

Claude Code splits one account across two places, and moving only the first leaves a stale
identity behind:

| | Location |
|---|---|
| Tokens | macOS Keychain service `Claude Code-credentials`, elsewhere `~/.claude/.credentials.json` |
| Identity | `~/.claude.json` → `oauthAccount` |

`CLAUDE_CONFIG_DIR` relocates both, and cc-account follows it.

## Install

Requires Node 22+ and the `claude` CLI on `PATH`.

```console
npm install -g cc-account
cc-account setup
```

`setup` finds Claude Code, Codex and Antigravity on this computer and connects cc-account to each over MCP, through that
agent's own program. From then on, ask any of them: "how much quota is left?", "switch to work", "renew my login". Claude Code
also gets the [status line](#status-line) if it has none, and uses a connected `chrome-<account>` instead of its own Chrome
tools, which are hidden while one is connected. Run it again whenever you add an agent; what is there already stays.
`cc-account setup --remove` takes it all out.

Or as a Claude Code plugin, which needs no `PATH` entry and adds a slash command:

```
/plugin marketplace add poisons77/cc-account
/plugin install cc-account@cc-account
```

Restart the session; the command registers at startup:

```
/cc-account              list snapshots
/cc-account rotate       switch to the best next account
/cc-account personal     switch to that account
/cc-account current      re-sync identity after a manual /login
/cc-account add work     sign a new account in through the browser and save it
/cc-account renew work   sign that account in again through the browser
/cc-account fuel         how much to use now, and with which account
/cc-account config       open the settings menu: arrows move, Enter opens, Esc goes back
/cc-account connect gmail-work
                         give every session the gmail of work, as gmail-work
/cc-account connectors   what each account can lend every session, and what is attached
```

The plugin also checks every saved login when a session starts, and names any that expire within
three days. Such a login also stays in yellow above the prompt of every open session, and in red in its
last hour, until it is renewed. With `cc-account offer email <address>` a mail says it too.

With the npm install alone, a command file of your own gives `/cc-account` in every project.
Save this as `~/.claude/commands/cc-account.md`:

````markdown
---
description: Switch the active Claude Code account, rotate to the next one, add or renew a login, connect an account's connectors, or show which is in use
argument-hint: "[rotate | current | status | connectors | connect connector-account | disconnect connector-account | lane account-name | add [account-name] | renew account-name | account-name]"
allowed-tools: Bash(cc-account:*)
---

Arguments given: `$1` `$2`

Run exactly one command, matching the first case that applies, then report its output verbatim:

- `$1` is empty: `cc-account list`
- `$1` is `rotate`: `cc-account rotate`
- `$1` is `current`: `cc-account current`
- `$1` is `status`: `cc-account status`
- `$1` is `renew`: `cc-account renew $2`, with a 10-minute timeout. It opens a browser and waits for
  the sign-in, so say a browser window is opening first.
- `$1` is `add`: `cc-account add $2`, with a 10-minute timeout. It opens a private browser window and
  waits for the sign-in, so say a browser window is opening first.
- `$1` is `connectors`: `cc-account connectors $2`
- `$1` is `connect`: `cc-account connect $2`, with a 10-minute timeout. The first connector of an
  account opens a private browser window for its sign-in, so say one may open first.
- `$1` is `disconnect`: `cc-account disconnect $2`
- `$1` is `lane`: `cc-account lane $2`, with a 10-minute timeout. It opens a private browser window
  and waits for the sign-in, so say a browser window is opening first.
- `$1` is anything else, treat it as an account name: `cc-account use $1`

Report the resulting account and nothing more.
````

It calls `cc-account` on `PATH`, so it needs the npm install rather than the plugin one.

## Updating

The npm install looks for a new version a few times a day, through npm, while an agent uses it. By default your agent
tells you and asks. To have new versions installed by themselves:

```console
cc-account config set updates auto
```

It waits until a version is a day old, installs it, starts it once, and goes back to the version before it if the new one
does not answer. Your agent then says "cc-account is now X". `updates off` looks for nothing. To install the newest at
once, ask your agent, or:

```console
cc-account update
```

Agents that are open keep the version they started with until you open them again.

The plugin, from inside Claude Code:

```
/plugin marketplace update cc-account
/plugin update cc-account@cc-account
/reload-plugins
```

The plugin updates when a release raises its version. To have Claude Code fetch new releases at
startup, turn on auto-update for the marketplace under `/plugin` > Marketplaces > cc-account.

With both installed, update both. [`CHANGELOG.md`](CHANGELOG.md) lists what each version changes.

## Use

Save the account you are logged in as, then add each other one:

```console
$ cc-account save personal
Saved 'personal'  <-  me@example.com [max]

$ cc-account add work
Opening chrome.exe to sign in as the account to add.
Added 'work'  <-  me@company.com [max], good until 2026-12-01
Switch to it: cc-account use work
```

`add` signs in through a private browser window and a throwaway config directory, the same way as
`renew`, so the live account stays logged in throughout. The name defaults to the email local part.

From then on, switching needs no browser:

```console
$ cc-account use personal
```

## Logins expire

Every Claude Code login carries a date after which it stops refreshing, and a snapshot is that
login. A login lasts 30 days, and refreshing keeps the date, so only signing in again moves it.
`list` shows it for every account, and `use`, `rotate`, `list` and `check` name each login due
within three days:

```console
$ cc-account use work
Now on 'work'  ->  me@company.com [max]
! 'personal' login expires in 2d. Renew it now? A browser window opens.
  1: Renew    2: Not now    0: Leave the rest
  >
```

The question appears only in a terminal. Run from a script or a scheduled task, the warning line
stands alone.

`renew` signs one account in again without disturbing the live session:

![cc-account renew personal: Chrome opens to sign in as me@example.com, the login succeeds, and the
account is renewed and made live](docs/images/renew.svg)

1. The login runs in a throwaway config directory, so the live account is untouched while it waits.
2. The sign-in page opens in a private window, with the account's email already filled in. A private
   window holds no claude.ai session, so it signs in the account asked for rather than whichever one
   the everyday browser is logged in to.
3. The result is kept only when `claude auth status` reports the snapshot's own email. Any other
   account is discarded and the snapshot stays as it was.
4. Renewing the live account makes the new login live as well.

A browser profile that stays signed in to one account turns the sign-in into a single click. Give
that account the profile once:

```console
$ cc-account browser work "C:\Program Files\Google\Chrome\Application\chrome.exe" --profile-directory="Profile 2"
$ cc-account browser work --reset      # back to a private window
```

The plugin runs `cc-account check --hook` when a session starts. With the npm install, the same
warning comes from a hook in `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      { "matcher": "startup", "hooks": [{ "type": "command", "command": "cc-account check --hook" }] }
    ]
  }
}
```

## Connectors from every account

A session on any account can use another saved account's connectors: its Claude in Chrome, the
claude.ai connectors it set up (Gmail, Drive and the rest), and HTTP servers added in Claude Code.
Each appears in every session as `<connector>-<account>`, such as `gmail-work` or `chrome-work`, whichever
account is live. A switch never moves them.

```console
$ cc-account connectors work
$ cc-account connect gmail-work
$ cc-account disconnect gmail-work
```

Or, inside a session: `/cc-account connect gmail-work`. The name is the one the session then shows.

The first connector of an account signs in a second login of it, its lane, through a private
browser window. The lane serves that account's connectors and is separate from the snapshot, so `use`
and `rotate` never touch it. `connectors` lists each name an account can lend and marks what is
connected; `connectors --refresh` asks Anthropic for an account's claude.ai connectors again.

New sessions have a connector at once. In a running session, run `/mcp`.

The plugin's `/cc-account config` has a Connectors screen per account, with a tick beside each
connected one; Enter connects or disconnects it.

A lane login lasts 30 days, like any other, and is named in the same warnings three days ahead, in
red for its last hour. `cc-account lane work` signs it in again.

- Connectors call `cc-account` by name, so they need the npm install (`npm install -g cc-account`);
  the plugin alone is not enough.
- A server added in Claude Code needs its own sign-in once per account, made in a terminal. `connect`
  makes it there when run in one, and otherwise prints the lines to run.
- Claude in Chrome starts its browser server when a session first uses it, so an idle session holds
  only a small process.
- Each service appears once. Claude Code shows the live account's own claude.ai connectors as
  `claude.ai Gmail` and the like; once a connected copy reaches the same service, `connect` turns
  that name off in every session, for whichever account is live, and `disconnect` turns it back on
  when no copy reaches it any more. `connectors` marks a connector served this way with the copy
  that serves it.
- With the plugin, once a day every account with a lane gets a copy of each claude.ai connector it
  is signed in to there, so a connector added on claude.ai reaches every session by the next day.
  Sessions that start after a change are told what was connected. A copy you `disconnect` stays
  out. `cc-account connectors --auto` runs the pass now.
- A service every account signs in to as the same user, such as one Goematic, needs one copy:
  `cc-account share goematic-work` serves it from `work` alone and disconnects the other accounts'
  copies; `unshare` gives each account its own again.
- Once `chrome-<account>` is connected, turn Claude Code's built-in Claude in Chrome off from `/chrome`
  to keep one browser. With the plugin, a session that still reaches for the built-in one is sent to
  the same tool on `chrome-<account>`.
- With the plugin, every session that starts or resumes is told its connectors by name.

What a lane stores and the one request it makes: [`docs/account-storage.md`](docs/account-storage.md).

## How much to use now

`fuel` asks Anthropic how full each account is and plans the days ahead, so that no week and no free
reset ends with something left in it:

```console
$ cc-account fuel
Use work now, at 2.8% of its week per hour. Up to 3.9% lasts until Sun 27 Dec 23:00.
The last hour used 1.1%: 1.7% an hour more is free.

The pace that wastes nothing:
  until Sun 27 Dec 23:00  2.8% an hour
  until Sun 3 Jan 23:00  1.2% an hour

  Tue 22 Dec 12:08  use work: its free reset ends first
  Wed 23 Dec 21:23  use the free weekly reset of work
  Wed 23 Dec 21:23  use personal: its week ends first
  Sun 27 Dec 07:00  personal starts a new week

* work      weekly 6%, resets Sun 27 Dec 23:00; Fable 0%; weekly-reset until Thu 24 Dec 16:00
  personal  weekly 86%, resets Sun 27 Dec 07:00; Fable 0%
```

The first pace is the slowest one that loses nothing, the second the fastest one that never runs dry.
What a reset is about to take away is used in time, and the days after it go slower.
The paces after it cover the weeks still to start, two weeks ahead at most.
The reading comes from Anthropic, so it holds every use of the account: headless runs, other machines
and claude.ai included, with or without the status line. An account other than the live one is read through
its lane: `cc-account lane <name>`. The switching limits of `config` are respected.

Free resets and boosts show only on claude.ai, under Settings > Usage, so note them once:

```console
$ cc-account offer add all weekly-reset 2026-12-25 15:59
```

A boost such as `2x` counts too: a week it mostly covers is used up before the boost ends, and noted for all
accounts it raises the dollars [other programs](#for-other-programs-over-mcp) are given.

With the plugin, every session is told when a free reset is worth taking: when its account is full, or
on its last day. A weekly reset you take is noticed and removed from the list by itself.

Only you can press a free weekly reset, so cc-account can also write to you when it is time:

```console
$ cc-account offer email me@example.com
Test mail sent to me@example.com with gmail-work.
```

An account about to need its reset brings three mails:

1. About five hours before it is full, at your usual pace: in so many hours you will be called. For the hours
   between 20:00 and 08:00 this one comes by the evening before and says it happens in the night. You need
   not wait up: at 99% the rotation moves the work to another account by itself.
2. Half an hour before.
3. At 99%: press it now.

A reset about to end unused, on an account used at least 10%, is announced five hours and half an hour before.
The same address gets a mail three days before a login ends, and one on its last day.

A Gmail connected with `cc-account connect gmail-<account>` sends the mail, through a short run of `claude -p`
that costs under a cent. With two connected, the one of another address sends, and the other steps in when it
fails. Mails go out while Claude Code is open on this computer. To keep them out of spam, add a filter in your
Gmail for `subject:"cc-account:"` with "Never send it to Spam". `cc-account offer email off` ends them.

While an account has a free weekly reset waiting, its weekly switching limit is lifted to 99%: the reset
gives the whole week back, so what the limit keeps aside would be lost. Once you take the reset, the
limit counts again. The 5-hour limit always counts.

### Codex and Antigravity

When Codex or Google Antigravity is used on the same computer, `fuel` and `status` show its account below the Claude
ones:

```
Codex [plus]  5-hour 12%, resets Tue 22 Dec 14:08; weekly 40%, resets Thu 24 Dec 14:08; free resets: 1
  Up to 1.2% of its weekly limit per hour lasts until Thu 24 Dec 14:08.

Antigravity  weekly 30%, resets Sat 26 Dec 16:08
  Up to 0.7% of its weekly limit per hour lasts until Sat 26 Dec 16:08.
```

cc-account asks each agent's own program, which uses no model for it, so the `codex` or `agy` command has to be on
`PATH`. It never opens their logins. Only the account an agent is signed in to is shown: cc-account does not switch
their accounts, and the MCP `fuel` tool answers for the Claude accounts alone.

### Automatic switching

With a rotation set in `/cc-account config`, the live account is left for the next one of the plan when it
reaches its limit, and every open session is told. It is also left when its week starts again while another
account's quota ends sooner; an account you choose after that stays. A background check decides this on the newest reading of
each account. The status line starts it within half a minute of the limit; once an account has a lane, a session
with the plugin, headless included, or a program connected over MCP starts it about every five minutes, and at
once when that program asks `fuel` or `status`. With none of them running, nothing switches.

An account without a lane is read only while it is the live one, so it is chosen on its last reading.

### For other agents and programs, over MCP

`cc-account setup` connects Claude Code, Codex and Antigravity. Any other agent or program that speaks MCP can use
cc-account too. It starts `cc-account mcp` as a stdio MCP server, which ends with it:

```json
{ "command": "cc-account", "args": ["mcp"] }
```

While one is connected, the background check, the mails and the daily pass of the connectors run as they do with
the plugin. An agent hears at the start what its person should know, such as a login about to end.

For an agent, on behalf of its person:

| Tool | Answer |
|---|---|
| `status` | What the status line shows: every account's limits and when each starts again, how fast all are used and what lasts, when they run out, and the warnings to show. The Codex and Antigravity accounts of this computer are in it too. |
| `switch_account` | Moves Claude Code to a named account, or to the one that loses its quota first. |
| `renew_login` | Opens the browser to sign an account in again. `status` says in `renewal` how it went. |
| `settings`, `change_setting` | The settings of `/cc-account config`, read and changed. The browser that signs an account in is a command, so it is set in a terminal only. |
| `update` | Installs the newest cc-account. |

For a program that runs agents itself:

| Tool | Answer |
|---|---|
| `fuel` | How much to push now, in dollars of work per hour at API prices: `free` is how much more than now (below zero, slow down), `target` the pace that wastes nothing, `most` the fastest that never runs out, `push` how many times the present pace. Divide by your model's price for tokens. `pool` is the same on every machine that holds the same accounts, whose room counts once. A program that says what it is `taking` leaves less for the others. |
| `take_account` | Somewhere to run one turn: cc-account chooses the account and answers with the `CLAUDE_CONFIG_DIR` to run `claude` with, so two programs can work on two accounts at once. That folder has your global `CLAUDE.md`, your notes on each project and your own skills and agents; settings and permissions are the program's to give. Work stays on its account until that is full; a turn can also ask for one account by name. |
| `renew_account` | Keeps it while the turn runs: a lease ends by itself after five minutes. |
| `give_back_account` | Ends it, with what the turn cost. From these costs `fuel` learns what your plan is worth in dollars; until then it answers from the plan's size, with `estimated: true`. |

The accounts handed out are the ones with a lane, and no answer ever holds a token. A client subscribed to the resource `cc-account://fuel` or
`cc-account://status` is told when that answer changes enough to act on.

`status` and `fuel` also carry the warnings for the person, such as a login to renew, each with the call that settles it.
**Building a program on this?** [`docs/integration.md`](docs/integration.md) says what to show, how fast to work and
which account to run on, with a complete example.

When work moves to another account, its conversation is copied there, and `allowAccountSwitch` says to
resume it with `claude -p --resume <id> --allow-account-switch`.

## Commands

| Command | Effect |
|---|---|
| `setup [--remove]` | Connect cc-account to Claude Code, Codex and Antigravity over MCP, those that are on this computer, and give Claude Code the status line. `--remove` takes it all out again. |
| `update` | Install the newest version now, and go back to the one before it if the new one does not start. |
| `add [name]` | Sign a new account in through a private browser window and save it, leaving the live account logged in. Name defaults to the email local part. |
| `save [name]` | Snapshot the logged-in account. Name defaults to the email local part. |
| `remove <name>` | Delete a snapshot. The live account cannot be removed. |
| `use <name>` | Switch. Re-snapshots the outgoing account first. |
| `rotate` | Switch to the account the rotation ranks best; without a ranking, to the one switched away from longest ago. |
| `list` | Show snapshots and when each login expires; `*` marks the active one. With a rotation set, also each account's use and the forecast for all of them. |
| `current` | Show who is logged in now, and re-publish it after a manual `/login`. |
| `status` | Each account's last read use, when each window resets, how long ago it was read, and whether rotation would switch into it; `*` marks the active one. |
| `fuel [model]` | How much to use now and with which account, so nothing is lost before the weeks and the free resets end. With a model that has a limit of its own, such as `fable`, the plan is for that model. |
| `offer` | List the free resets and boosts noted. `offer add <name\|all> <weekly-reset\|fable-reset\|2x> <yyyy-mm-dd> [hh:mm]` notes one, `offer remove <name\|all> <kind>` takes one out, `offer email <address\|off>` sets who gets a mail when a weekly reset is worth pressing. |
| `mcp` | Answer other agents and programs over MCP: what each account has left, how much to use, which account to work on; switch, renew a login or change a setting for them. The program that asks starts it. |
| `renew <name>` | Sign that account in again through the browser, resetting its expiry. |
| `browser <name> [command]` | Set the browser `renew` opens for that account; no command shows it, `--reset` returns to a private window. |
| `lane <name>` | Sign in the lane of that account, a second login that serves its connectors; run again to renew it. |
| `connectors [name]` | List what each account can lend and what is attached. `--refresh` asks Anthropic for the claude.ai connectors again; `--auto` runs the daily pass now; `--json` for the menu. |
| `share <connector>-<name>` | Serve that connector from this account alone, to every session. `unshare` gives each account its own copy again. |
| `connect <connector>-<name>` | Give every session that account's connector under that name, such as `gmail-work`. Signs the lane in first when there is none. |
| `disconnect <connector>-<name>` | Take it out of every session again. |
| `check` | Name the logins that expire within three days. `--hook` prints it as SessionStart hook output; `--json` prints every alert the plugin draws. |
| `config` | Show the rotation, notice and sign-in settings. `config set <key> <value>` changes one; the plugin's `/cc-account config` is the same list as a menu. |
| `--creds-only` | Swap tokens only, leaving `oauthAccount` untouched. |

`rotate`, `current`, `status`, `renew`, `add`, `remove`, `config`, `lane`, `connectors`, `connect`, `disconnect`, `share`, `unshare`, `fuel` and `offer` cannot be used as account names. `save` refuses them, so the
`/cc-account` slash command can treat them as subcommands without ever hiding an account.

`save` also refuses a name whose snapshot already holds a different email, so one account's token
never lands under another account's name. `add` refuses a name that is already taken, and an
account that is already saved, which `renew` signs in again instead.

## Status line

`cc-account statusline` draws Claude Code's status line: how much of each window is used, the burn pace,
how long the accounts together last, the size of the conversation, and git. It needs the npm install.
`cc-account statusline --setup` prints the setting for `~/.claude/settings.json`:

```json
{ "statusLine": { "type": "command", "command": "cc-account statusline", "refreshInterval": 60 } }
```

Its settings are in `~/.config/cc-account/config.json`, which needs no file to start with. `cc-account
statusline --help` explains each part. Without a status line, `fuel`, the alerts and
automatic switching work all the same.

**Coming from [cc-pace](https://github.com/poisons77/cc-pace)?** This is the same line and the same rotation, in
one install. Its settings and history are copied once, the first time cc-account runs, and its own files
stay as they are. Set `cc-account statusline` as the status line, then remove cc-pace: from then on
`/cc-account config` changes cc-account's settings only.

## Rotation

Set it in `/cc-account config`: which accounts take turns, and how full each may get. When the switch comes
is under [Automatic switching](#automatic-switching).

In the last 5 hours before its weekly reset an account is used up to 99%, because what is left then is lost. Change
that, or turn it off, for all accounts or for one, in the same place.

`rotate` picks the best account at any moment, `status` shows each account's last reading, and `list` adds a
forecast for all of them, up to their switching limits, from what the last hour used, the hours you work and the free
weekly resets noted with `offer`. After an idle hour it goes by your usual pace:

```
* work      me@company.com  [max]  weekly 8%, resets Sun 8 Nov 07:00  login expires in 7d
  personal  me@example.com  [max]  weekly 99%, resets Sun 1 Nov 23:00  login expires in 25d

All accounts together: 2.9% of an account per hour of work; 2.4% lasts. At this pace every account runs out Sat 7 Nov 14:00, back Sun 8 Nov 07:00.
```

With the plugin, when no account has quota left, every open session shows it in red above the
prompt, with the account that frees up first, and says so again the moment one has quota. Each
session tells itself, so no model is woken to spend the quota that is gone. Turn it off with
`cc-account config set sessionNotices off`, or from `/cc-account config`.

When rotation chose an account on an old reading and finds it already at its limit, it stops instead of moving on, and every
session shows the question in red until you pick an account with `/cc-account <name>`. `/cc-account
config` can also make it ask before switching into an account whose last reading is too old to
trust.

The same settings in `~/.config/cc-account/config.json`:

```json
{
  "rotation": {
    "accounts": ["work", "personal"],
    "buckets": { "five_hour": 95, "seven_day": { "at": 95, "lateAt": 99, "lateWithinSecs": 129600 } }
  }
}
```

```
Session: 95% (2h18m) | Weekly: 67% (4d20h)
Session: 2% (5h0m)   | Weekly: 61% (4d2h)  | ✓ on personal
```

`add`, `save` and `remove` keep that `accounts` list in step: a new account joins it and a removed
one leaves it, and nothing else in the file changes. `XDG_CONFIG_HOME` moves the folder, and
`CC_ACCOUNT_CONFIG` names another file.

Name `primary` and `fallback` instead of `accounts` for a reserve you return to rather than peers
you rotate between. The snapshots must exist first.

Setup, the identity file this publishes, and the limits: [`docs/rotation.md`](docs/rotation.md).

## What `use` does

1. Target already active → report and stop, nothing written.
2. Re-snapshot the outgoing account. Refresh tokens rotate, so a snapshot left behind goes dead;
   an account that has no snapshot yet gets one here rather than costing a browser login later.
3. Write the target's tokens atomically - temp file plus rename, or a Keychain update in place -
   so a live session reads either the old set or the new one, never a partial write.
4. Replace only the `oauthAccount` key of `~/.claude.json`. Unrelated state in that file,
   including MCP server logins, is left alone.
5. Drop `daemon-auth-status.json` and `daemon-auth-cooldown`, regenerable caches that would
   otherwise report the previous account.

## Storage

```
~/.claude-accounts/
  personal/
    .credentials.json    token blob, copied verbatim and never parsed
    oauthAccount.json    identity
    meta.json            email, plan, authMethod, savedAt, browser
    lane/                second login, only when connectors are attached
    connectors.json      cached list of the account's claude.ai connectors
  usage.json             last reading of each account
  outlook.json           the best next account and the forecast, made from the readings
  agents.json            last reading of the Codex and Antigravity accounts
  offers.json            free resets and boosts you noted
  reset-mails.json       which mails about free resets went out
  leases.json            which program works on which account, over MCP
~/.config/cc-account/
  config.json            the status line's and the rotation's settings
  ...                    the readings and history the status line keeps
```

`meta.json` is the index: the active account is the one whose email matches
`claude auth status --json`. Set `CC_ACCOUNT_HOME` to store snapshots elsewhere.

These are live credentials. Keep the directory out of synced folders and repositories.

Everything a switch reads, writes and deletes: [`docs/account-storage.md`](docs/account-storage.md).

## Platforms

| | Tokens | Pickup |
|---|---|---|
| Windows | `~/.claude/.credentials.json` | immediate |
| Linux, WSL | `~/.claude/.credentials.json`, mode 600 | immediate |
| macOS | Keychain, service `Claude Code-credentials` | ~30s cache; restart Claude Code to apply at once |

Verified on Windows against subscription accounts on the first-party API. The macOS Keychain path
is written but untested, and `renew` and lanes are not available on macOS: the login they run would
write to the shared Keychain rather than to its own directory.

## Licence

MIT. See [LICENSE](LICENSE).

Not affiliated with Anthropic. "Claude" and "Claude Code" are trademarks of their respective owner.
