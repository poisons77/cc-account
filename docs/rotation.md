# Automatic rotation

Optional. The status line sees how full each window is at every render and decides when to move; cc-account
performs the switch and publishes which account is live. Without the status line, the plugin's own check
covers the same limits: see Automatic switching in the README.

## Set the status line

Rotation switches through the global install, `npm install -g cc-account`. Point Claude Code's status line at
it, in `~/.claude/settings.json`:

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

`rotate` moves to the account switched away from longest ago, or to the one the rotation engine
ranks best while it runs, so no names appear in the config and
nothing is stored beyond a latch that clears when the window resets. This is all it takes
for a two-account setup that only needs to get off a spent window.

## The rotation engine

For more than one watched window, a target chosen on evidence, and the outcome shown in the line,
use the `rotation` block instead. Two shapes, depending on how the accounts relate.

**Peers.** Accounts of equal worth. Spend the one you are on down to its bar, then move to whichever
peer has the most room.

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
account first. The switch runs `cc-account use <account>`; `command` names another path to it.

A bucket takes a plain percentage, or `{ "at", "lateAt", "lateWithinSecs" }` to raise the bar as the
reset nears: percent abandoned early in a weekly window is gone for days, while the same percent
just before a refill is nearly worthless.

One account can have limits of its own: in `/cc-account config`, open that account under
**Limits** and pick its bars. Each one reads "as all accounts" until changed, and picking that again
returns it to the shared value. Every other account keeps following the shared limits. In the config file
this is `perAccount`, for example `"perAccount": { "work": { "seven_day": 80 } }`.

`returnGraceSeconds` is how long to wait after the primary's window resets before returning to it, and
`askIfUnreadSecs` how old a reading may be before rotation asks instead of switching.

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

The engine skips an account whose login ends within the hour, the same hour in which cc-account
alerts in red.

## What the rotation publishes

Its judgement is in `~/.config/cc-account/rotation-state.json`, beside the settings, and counts for six hours
after the last render:

- `ranking`: every account, best first. `rotate` takes the first eligible one that is not live.
- `forecast`: when the quota of all accounts together runs out at the current burn, shown by `list`.
- `seen`: the last reading of every account and when it was taken, shown by `status`.
- `ask`: the question rotation stopped on - an account already spent when it landed there, or, with
  "Ask before switching into an account last read more than" set, a target read too long ago.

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

The status line rotates **when the status line renders**. Headless sessions, long subagent runs and other
programs are covered by cc-account's own check, which follows the same limits about every five minutes and
needs the plugin: see Automatic switching in the README.

With primary and fallback, the engine does not check whether the fallback is worth switching to
before moving. With both accounts near their weekly caps it moves anyway, then reports
`! both limited`. Peers move only to an account the ranking calls eligible.

Two sessions can cross a threshold at the same moment and both fire. The second lands on an
account that is already active and stops without writing.

A command at a threshold has no ranking, so `rotate` there can land on an account that is spent or whose
login has ended. `cc-account list` shows every expiry; `cc-account renew <name>` resets one.

An account never live since the status line was set is counted as full in the ranking and the forecast,
until its first turn shows its real use.
