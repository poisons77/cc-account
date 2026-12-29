# Changelog

Every release since 0.4.0 is also on [GitHub Releases](https://github.com/poisons77/cc-account/releases),
and every release on npm as [`cc-account`](https://www.npmjs.com/package/cc-account). The plugin
carries the same version: `/plugin update cc-account` to get it.

## 0.21.1 - 2026-12-29

**Fixed**

- In the last 5 hours before the live account's weekly reset, the status line says what is left to use (`use 6% by 17:00`)
  instead of to slow down: that quota is lost at the reset, so slowing down saves nothing.
- `fuel` says to keep the pace when it is within a tenth of the best one.

## 0.21.0 - 2026-12-29

**Added**

- A guide for programs that use cc-account over MCP: [`docs/integration.md`](docs/integration.md).
- Every warning over MCP has an `id`, to show it once, and an `action`, the call that settles it, such as renewing a login.
  `fuel` carries the warnings too, so a program that only asks how fast to work hears them.

**Fixed**

- A program that follows `cc-account://status` hears of a warning once, not each time its remaining hours change.

## 0.20.0 - 2026-12-29

**Added**

- cc-account looks for its own new versions and asks before installing one. `cc-account config set updates auto` installs them
  by itself once they are a day old, and goes back if a new one does not start. `cc-account update` installs the newest at once.
- `cc-account setup` connects cc-account to Claude Code, Codex and Antigravity, those that are on the computer, and gives
  Claude Code the status line. `--remove` takes it all out again.
- After `setup`, Claude Code's own Chrome tools are hidden while a `chrome-<account>` connector is connected, so the right
  Chrome is used by itself. Over MCP, Claude Code also hears which connectors it has.

## 0.19.0 - 2026-12-29

**Added**

- In the last 5 hours before its weekly reset, every account is used up to 99%. `/cc-account config` changes that or turns
  it off, for all accounts or for one.
- Any agent or program connected over MCP gets what the status line shows, with `status`: every account's limits, the pace
  and when it runs out, and the warnings to show. It can follow `cc-account://status` to hear of a new warning.
- Over MCP an agent can switch account, open the sign-in that renews a login, and read and change the settings.
- An agent hears at the start of a session what its person should know, such as a login about to end.
- While a program is connected over MCP, the background check, the mails and the connectors' daily pass run without the plugin.

## 0.18.5 - 2026-12-28

**Fixed**

- The status line and `list` work out the stop from what the last hour used, the pace `fuel` gives other programs. They
  went by the last several hours of work, and still told you to slow down after you had.

## 0.18.4 - 2026-12-28

**Added**

- A mail tells you when a login is about to end: three days before and on its last day, by day rather than in the night. It
  goes to the address set with `cc-account offer email <address>`, like the mails about a free weekly reset.

**Fixed**

- A login that ends within three days now stays in yellow above the prompt of every open session until it is renewed. Only
  a session's start named it, so a session kept open said nothing until the last hour.

## 0.18.3 - 2026-12-28

**Fixed**

- Work another program runs on a lent account now has your global `CLAUDE.md`, your notes on each project, and your own
  skills, agents, commands, rules and output styles. A note written there is in your own sessions too.
- The mails about a weekly reset no longer ask you to tell cc-account that you pressed it: it sees that by itself.
- The forecast under the list of accounts shows the speed it is worked out from, that of all accounts together. It showed
  the one of the account in use, which could look slow next to a stop.
- When the account in use starts a new week, work moves to the account whose quota ends first. It stayed where it was
  until the next limit, and the week about to end was lost.
- `fuel` pushes for what a reset is about to take away. It held the pace at one that lasts all week, and part was lost.
- The forecast counts each account up to its switching limit. It counted to 100%, so the stop it showed was too late.
- Before the price is learned, the dollars `fuel` gives other programs are closer to what a plan is worth, and follow a
  boost such as `2x` while one is noted for every account.

## 0.18.2 - 2026-12-24

**Fixed**

- A mail about a weekly reset no longer comes late or not at all. When one Gmail does not send it, the next one does at
  once, and every open session, and every program connected over MCP, now looks each time whether a mail is due.
- The mails carry no web address any more, and calmer subjects that all begin with `cc-account:`. Gmail had put one in spam.

## 0.18.1 - 2026-12-23

**Changed**

- The mails about a free weekly reset are three short ones, for the one account about to need it: some hours before, half
  an hour before, and at 99%. The first only announces; the other two say where to press.

## 0.18.0 - 2026-12-23

**Added**

- `cc-account offer email <address>`: a mail tells you when to press a free weekly reset, about five hours before its
  account is full, when it is full, and before the reset ends. What happens in the night is announced the evening before,
  and the work moves to another account at 99% without waiting for you. A connected Gmail sends it. Also under
  `/cc-account config`.

**Fixed**

- A full 5-hour limit no longer brings the message to use the free weekly reset: only a full week does.

## 0.17.2 - 2026-12-22

**Fixed**

- The use of the last hour, in the status line's forecast, in `fuel` and over MCP, no longer jumps to many times the real
  one. Claude Code gives whole percents and Anthropic exact ones, and going from 38 to 37.8 counted as a new week with
  37.8% already used.

## 0.17.1 - 2026-12-22

**Fixed**

- The forecast in the status line and in `list` counts the free weekly resets not used yet, as `fuel` does. It showed a
  stop, and told you to slow down, while there was room.

## 0.17.0 - 2026-12-22

**Added**

- `fuel` and `status` show the Codex and Antigravity accounts of this computer too: how full each limit is, when it
  resets, the pace that lasts, and the free resets of Codex. Each agent's own program is asked; its login is never opened.

## 0.16.0 - 2026-12-22

**Changed**

- One background check decides every automatic switch, whether the status line, the plugin or a program over MCP
  started it. The status line hands over what it read and shows what was decided.
- `status`, `list` and `rotate` follow the newest reading of each account, Anthropic's or the status line's, so they are
  right in headless work too. They show the forecast and the best account without a status line.
- The forecast counts what every account used, at the same time or not, by any program.
- `rotate` and automatic switching follow the order of the `fuel` plan.
- Anthropic is asked less: not while the status line has just read the account, and after a refusal the wait doubles
  each time, up to an hour.
- With a primary and a fallback, the return never undoes a switch you made by hand, and the fallback is used only while
  it has room.
- `store` and `command` in the `rotation` settings have no effect any more.

**Fixed**

- Without a lane, an account last read by the status line is a target for automatic switching in headless work too.
- A damaged reset date can no longer keep `fuel` busy for minutes.
- An automatic switch never undoes one made by hand at the same moment.
- On Windows, two sessions writing the same file at once no longer make a command fail.

## 0.15.0 - 2026-12-22

**Changed**

- cc-account keeps its own settings for the status line and the rotation, in `~/.config/cc-account`. It no longer
  reads or writes cc-pace's: the first run copies its settings and history, and leaves its files as they are.
  If cc-pace still draws your status line, set `cc-account statusline` instead, so both follow the same settings.
- The status line's variables are `CC_ACCOUNT_CONFIG`, `CC_ACCOUNT_SEGMENTS`, `CC_ACCOUNT_SEPARATOR`,
  `CC_ACCOUNT_ETA`, `CC_ACCOUNT_ASCII` and `CC_ACCOUNT_COLOR`.

## 0.14.1 - 2026-12-22

**Fixed**

- A program that asks `fuel` over MCP keeps automatic switching going too; before, only one subscribed to
  `cc-account://fuel` did.

## 0.14.0 - 2026-12-22

**Added**

- `cc-account statusline`: Claude Code's status line, with usage, burn pace, how long the accounts last, the
  conversation's size and git. It is cc-pace's line, on the same settings file, so one install does both.
  `cc-account statusline --setup` prints the setting to paste.

**Fixed**

- On Windows, a switch asked for at the instant another one ended could stop with an error instead of waiting.

**Changed**

- `fuel` looks two weeks ahead: it shows the pace that wastes nothing until each week, free reset or
  boost ends, and when an account starts a new week.
- A boost noted with `offer`, such as `2x`, counts in the plan: a week it mostly covers is used up before
  the boost ends.
- `fuel` plans a free reset for the moment its account is used up, not for the last minutes before its deadline.

## 0.13.0 - 2026-12-22

**Added**

- Automatic switching no longer needs a status line: with a rotation set, cc-account leaves an account at
  its limit on its own readings, in headless sessions too, and tells every open session. It works
  beside cc-pace, on the same limits.

**Fixed**

- Two switches at the same moment wait for each other, so one account's login can never be saved under
  another's name.

## 0.12.0 - 2026-12-22

**Changed**

- An account with a free weekly reset waiting is used up to 99%, past its own weekly limit: the reset
  gives the week back, so what the limit kept aside was lost. The automatic switching does the same
  with cc-pace 0.8.0.
- Over MCP, `fuel` answers only how much to push, in dollars of work per hour at API prices, from the
  first reading on. Accounts and the days ahead are left out: choosing the account is cc-account's part.

**Fixed**

- Sessions are told an account is full only when it is, not when it reached your own switching limit.
- Sessions are no longer told to take a free reset when the account's week starts again by itself
  within a day, which would waste it.

## 0.11.1 - 2026-12-22

**Fixed**

- On Linux, a connected Chrome (`chrome-work`) is recognised again: `connectors` shows it, `disconnect`
  and `remove` take it out, and sessions are told to use it.

## 0.11.0 - 2026-12-22

**Added**

- `fuel` says how much to use now and with which account, so that no week and no free reset ends with
  something left in it, and lists which account to use when over the coming days. It reads how full
  each account is from Anthropic, so headless runs, other machines and claude.ai count too, and it
  needs no cc-pace. Accounts other than the live one are read through their lane.
- `offer` notes the free resets and boosts only claude.ai shows, with the moment they end. With the
  plugin, sessions are told when a reset is worth taking; one you take is removed by itself.
- `mcp` lets other programs ask over MCP: how much more to use and where (`fuel`), an account of their
  own for each turn (`take_account`, `renew_account`, `give_back_account`), so several accounts work at
  once without switching the whole machine. A conversation follows its work to another account.

**Changed**

- `fuel` and `offer` cannot be used as names for new accounts.

## 0.10.0 - 2026-11-30

**Added**

- Connectors set themselves up. With the plugin, once a day every account with a lane gets a copy of
  each claude.ai connector it is signed in to there, and the claude.ai duplicates are turned off;
  sessions that start after a change are told what was connected. A copy you disconnect stays out.
  `connectors --auto` runs the pass at once.
- `share <connector>-<name>` serves a service from one account alone, for one that every account
  signs in to as the same user, such as Goematic; `unshare` gives each account its own copy again.

## 0.9.0 - 2026-11-30

**Added**

- Each connector service appears once in a session. When a connected copy such as `gmail-work`
  reaches the same service as one of the live account's claude.ai connectors, `connect` turns that
  claude.ai connector off in every session through Claude Code's `deniedMcpServers` setting, and
  `disconnect` turns it back on when no copy reaches it any more. The same service under two names,
  such as one Goematic added to two accounts, is recognised by its address. `connectors` shows which
  copy serves a connector that is not connected itself.

## 0.8.2 - 2026-11-27

**Fixed**

- A connector whose login ran out while a session sat idle no longer turns into "needs sign-in":
  with the plugin, every open session renews connector logins in the background in their last half
  hour, and a login renewed on the spot is handed to the session the moment it is saved, inside
  Claude Code's 10-second limit.

## 0.8.1 - 2026-11-24

**Changed**

- `status` shows a window whose reset has passed as `0%, full again since <time>`, rather than the
  use read before the reset.

## 0.8.0 - 2026-11-16

**New**

- With the plugin, every session that starts or resumes is told the connectors it has from your
  other accounts, by name, and to browse through `chrome-<account>`.
- With the plugin, a session that reaches for Claude Code's own Claude in Chrome while a
  `chrome-<account>` connector is connected is sent to the same tool there, so the browser works
  whichever account is live.

## 0.7.1 - 2026-11-16

**Changed**

- A connector is connected by the name every session shows it under:
  `cc-account connect gmail-work`, or `/cc-account connect gmail-work` in a session, and
  `disconnect gmail-work` to take it out. `connectors` lists those names. They replace 0.7.0's
  `attach work gmail` and `detach work gmail`.

## 0.7.0 - 2026-11-16

**New**

- Every session can use the connectors of any saved account, whichever account is live: its Claude
  in Chrome, its claude.ai connectors (Gmail, Drive, Calendar...) and the HTTP servers added in
  Claude Code. `cc-account attach work gmail` makes it `gmail-work` in every session; `detach` takes
  it out, and `connectors` shows what each account can lend. Needs the npm install.
- The first connector of an account signs in a second login of that account, its lane, in a private
  browser window. It lasts 30 days; `cc-account lane work` renews it, and it is warned about three
  days ahead and in red in its last hour, like any other login.
- A Chrome connector costs a session about 45 MB until the session first uses the browser.
- `/cc-account config` has a Connectors screen per account: a tick beside each attached connector,
  Enter attaches or detaches it.
- Removing an account also takes its connectors out of every session.
- cc-account now makes one read-only request to Anthropic, to list an account's claude.ai
  connectors, and only when connectors are attached or listed afresh.

**Changed**

- The README says how to update the npm install and the plugin, and that cc-pace is updated with
  them.
- The rotation guide uses the global install throughout, the scheduled-task example included.

## 0.6.0 - 2026-11-13

**New**

- `/cc-account config`: limits per account. Under **Limits**, "All accounts" and each account in
  rotation open their own screen; an account's own limit wins, and each row reads "as all accounts"
  until changed. Needs cc-pace 0.7.0 or later.
- "Near" the weekly reset can be 3 days.

**Changed**

- `/cc-account config` works like Claude Code's own menus: one row per setting with its value,
  Enter opens its choices with the current one ticked, Esc goes back a screen and closes the menu
  from the main list.
- Removing an account also removes its own limits.

## 0.5.0 - 2026-11-06

See every account's last reading, and know when rotation stops to ask.

**New**

- `cc-account status` (and `/cc-account status`): each account's last saved use, when each window
  resets, how long ago it was read, and whether rotation would switch into it. Reads the published
  files only, so it starts no `claude` process.
- With cc-pace 0.5.0, when rotation stops on a question - it landed on an account already over its
  limit, or the account it would move to was read too long ago - every session shows it in red above
  the prompt, with a one-time toast, until you pick an account with `/cc-account <name>`. `status`
  and `check --json` carry it too.
- `/cc-account config`: "Ask before switching into an account last read more than" (12h, 1d, 2d,
  3d), and 95% as a choice for the bar near the weekly reset.

**Changed**

- `status` is a reserved account name, like the other subcommands.

## 0.4.0 - 2026-11-01

- Settings menu: `/cc-account config` opens a menu, each change saved at once. `cc-account config`
  and `config set <key> <value>` do the same from a terminal.
- With cc-pace, `rotate` switches to the account cc-pace ranks best; without it, to the account
  switched away from longest ago.
- With cc-pace, `list` shows each account's weekly use and reset, plus a forecast for all accounts
  together.
- With the plugin, every session shows in red when no account has quota left, and says again when
  work can resume. `sessionNotices` turns it off.
- A login in its last hour shows in red in every session, and cc-pace stops rotating onto it.

## 0.3.0 - 2026-10-31

- `add` signs a new account in through a private browser window, leaving the live account logged
  in.
- `remove` deletes a snapshot; the live account cannot be removed.
- `/cc-account` is registered from a hooks module, so it reads `/cc-account` rather than
  `/cc-account:cc-account`.
- `add`, `save` and `remove` keep cc-pace's `rotation.accounts` list in step.

## 0.2.0 - 2026-09-16

- First release on npm: `save`, `use`, `list`, `current` and `rotate`, swapping saved OAuth tokens
  so a switch needs no browser login.
- `renew` signs an account in again before its login expires; `check` and the SessionStart hook warn
  three days ahead.
- The `/cc-account` slash command; its subcommands are refused as account names.
