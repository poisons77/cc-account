# Automatic rotation

Optional. A background check compares the newest reading of each account with your limits, switches when the
live one reaches its own, and publishes which account is live. The status line, the plugin and programs
connected over MCP start it: see Automatic switching in the README.

## Set the status line

The status line hands over each reading Claude Code gives it and starts the check within half a minute of a
limit. It needs the global install, `npm install -g cc-account`. Point Claude Code at it, in
`~/.claude/settings.json`:

```json
{ "statusLine": { "type": "command", "command": "cc-account statusline", "refreshInterval": 60 } }
```

`cc-account statusline --setup` prints that snippet. `/cc-account config` sets the rotation; the settings are
in `~/.config/cc-account/config.json`.

## One command at a threshold

The status line can run one command per window when a bucket crosses a percentage:

```json
{
  "onThreshold": { "bucket": "five_hour", "at": 95, "run": "cc-account rotate" }
}
```

`rotate` moves to the account switched away from longest ago, or to the one the rotation
ranks best when one is set, so no names appear in the config and
nothing is stored beyond a latch that clears when the window resets. This is all it takes
for a two-account setup that only needs to get off a spent window.

## The rotation settings

For more than one watched window, a target chosen on evidence, and the outcome shown in the line,
use the `rotation` block instead. Two shapes, depending on how the accounts relate.

**Peers.** Accounts of equal worth. Spend the one you are on down to its bar, then move to the one the
`fuel` plan uses next: the one with the most to lose if it waits.

```json
{
  "rotation": {
    "accounts": ["work", "personal"],
    "buckets": { "five_hour": 95, "seven_day": { "at": 95, "lateAt": 99, "lateWithinSecs": 129600 } }
  }
}
```

**Primary and reserve.** A smaller plan whose 5-hour window fills fast, held next to a larger one
kept back. Burn the primary, move to the fallback when a window runs dry, return the moment it
refills.

```json
{
  "rotation": {
    "primary": "work",
    "fallback": "personal",
    "buckets": { "five_hour": 95, "seven_day": 99 }
  }
}
```

Account names are cc-account snapshot names, so each must exist - run `cc-account save` once per
account first.

A bucket takes a plain percentage, or `{ "at", "lateAt", "lateWithinSecs" }` to raise the bar as the
reset nears: percent abandoned early in a weekly window is gone for days, while the same percent
just before a refill is nearly worthless.

In the last 5 hours of its week every account may be used up to 99%, whatever its other limits: what is
left then is lost at the reset. `"lastAt"` in the `seven_day` bucket changes that percentage and `false`
turns it off, for every account or, under `perAccount`, for one.

One account can have limits of its own: in `/cc-account config`, open that account under
**Limits** and pick its bars. Each one reads "as all accounts" until changed, and picking that again
returns it to the shared value. Every other account keeps following the shared limits. In the config file
this is `perAccount`, for example `"perAccount": { "work": { "seven_day": 80 } }`.

`returnGraceSeconds` is how long to wait after the primary's window resets before returning to it, and
`askIfUnreadSecs` how old a reading may be before rotation asks instead of switching. A return to the primary
only undoes a switch the rotation made: on a fallback you chose by hand, you stay until it is full.

Each switch, failure and question adds a line to `rotate.log` beside the settings; `"log": false` turns it off.

## Why cc-account publishes identity

The statusline payload carries `session_id`, `cwd`, `model`, `cost`, `context_window` and
`rate_limits` - and **no account identity**. Nothing in it says whose limits are being rendered, so
a status line cannot know which account it is looking at.

cc-account writes the answer on every switch, with the unix second each saved login stops
refreshing, rewritten whenever a snapshot or the live login changes:

```
~/.claude-accounts/rotation-state.json
{ "active": "personal", "email": "…", "switchedAt": 1786412323,
  "logins": { "personal": 1788900000, "work": 1789500000 } }
```

The rotation skips an account whose login ends within the hour, the same hour in which cc-account
alerts in red.

## What the rotation tells you

After each reading, cc-account ranks the accounts and makes the forecast; both count for six hours.

- `status` shows the last reading of every account, when it was taken, and whether it can be used next.
- `list` shows when the quota of all accounts together runs out at the current pace.
- `rotate` takes the best-ranked account that is not live.
- Rotation stops and asks when it chose an account on an old reading and finds it already spent or, with
  "Ask before switching into an account last read more than" set, before it moves to one read too long ago.

When no ranked account is eligible, every session with the plugin is told so in red, with the
account that frees up first, and told again when one has quota.

When rotation stops to ask, every session with the plugin shows the question in red above the
prompt until an account is picked:

```
! Rotation stopped: 'work' was already at 99% when it switched there. Pick an account with /cc-account <name>; /cc-account status compares them.
```

`/cc-account <name>` switches and answers it; `/cc-account rotate` takes the best-ranked
account.

## After a manual login

Signing in with `/login` or `claude auth login` changes the account without going through
cc-account, leaving the published identity stale. Re-sync it:

```console
$ cc-account current
```

Run this any time the status line names an account you are not on.

## Rotating without a ranking

With no ranking to follow, `rotate` switches to the account switched away from longest ago:

```console
$ cc-account rotate
```

For a one-shot return at a known reset time, a scheduled task covers it. On Windows:

```powershell
$tr = '"' + (Get-Command cc-account.cmd).Source + '" use work'
schtasks /Create /TN "cc-account-switchback" /SC ONCE /ST 17:32 /TR $tr /F

schtasks /Query  /TN "cc-account-switchback" /FO LIST /V   # Last Result: 0 means it ran
schtasks /Delete /TN "cc-account-switchback" /F
```

`Get-Command` puts the global install's full path in the task: a scheduled task does not inherit
the interactive `PATH`.
Created this way the task runs only while the user is logged on; add `/RU` and `/RP` for a stored
credential if it must fire from a locked session. The reset time to aim at is the one the status
line already shows.

On Linux and macOS the same job is a `systemd` timer, a `launchd` agent, or an `at` entry.

## Limits

Something has to start the check. Work that uses neither the status line, the plugin nor the MCP is counted in the
next reading, but nothing switches while it runs alone.

A long turn can use the last percent of an account between two checks. Set the limit a few percent under
100, or **Switch early when the burn rate hits 100% within**, which needs the status line.

An account without a lane is known only from the last time it was live. Never read, it counts as usable, with all
of its quota left.

Without a `rotation` block there is no ranking, so `rotate` can land on an account that is spent or whose
login has ended. `cc-account list` shows every expiry; `cc-account renew <name>` resets one.
