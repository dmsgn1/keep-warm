# keep-warm

A Claude Code plugin that keeps an idle session's prompt cache warm while you're
away, so coming back doesn't cost a full cache rewrite.

Claude Code caches your conversation for one hour. If a session sits idle longer
than that, your next message has to write the whole context into the cache again.
keep-warm wakes the idle session about every 50 minutes for one tiny turn: the
model replies with a single `.`. That turn reads the cache, which resets its hour.

## What it costs

Each tick is one small turn. It reads the session's context from the cache and
writes a one-character reply. A cache read is billed at about a tenth of the base
input price, and a one-hour cache write at about twice the base price. So one tick
costs roughly **1/20 of the cold rewrite** it prevents. On a subscription, ticks
count toward your usage limits instead of costing money.

Ticks stop **24 hours after your last real turn**. A tick reply never extends
that lease. A session you never return to costs at most about 28 ticks, roughly
1.4 cold rewrites. keep-warm pays off when you usually come back within the
lease. If you often leave sessions for good, park them (below) or don't install
it.

## Install

From a marketplace that lists it:

```
claude plugin marketplace add dmsgn1/keep-warm
claude plugin install keep-warm@keep-warm
```

For a local copy, run `claude --plugin-dir /path/to/keep-warm`.

Requirements: Node 18 or newer on `PATH`. Works on Windows, macOS and Linux. It
has no npm dependencies.

## How it behaves

- **The Stop hook** (`asyncRewake`, timeout 3300 s) runs after every turn and
  stays in the background. About 50 minutes later, if the session is still
  idle, it exits 2 with a `keep-warm [tick]:` message. That wakes the session.
- **The SessionStart hook** tells the model to answer a tick with a single dot
  and no tool calls, and never to treat a tick as a message from you.
- **One live sleeper.** Every turn bumps a generation number, and an older
  sleeper exits without waking.
- **Busy sessions are skipped.** If the session is working when the tick comes
  due, the tick is dropped. That turn's own Stop arms the next one. The check
  reads Claude Code's session registry, `~/.claude/sessions/*.json`.
- **What counts as a tick reply.** A lone `.` counts, and so does any one-line
  reply within 2 minutes of a wake. A rephrased reply can't keep the lease alive
  all night.
- **Only interactive sessions arm.** Headless `claude -p` runs have no registry
  record, so they never arm. Cloud sessions, where `CLAUDE_CODE_REMOTE=true`, are
  skipped too.

## Pausing it

Ask in the session ("stop the ticks until 9am"), or use `/keep-warm`:

| Command | Effect |
|---|---|
| `/keep-warm park --until 2026-11-09T22:00Z` | no ticks until that UTC time (at most 7 days) |
| `/keep-warm park --until-message` | no ticks until your next message |
| `/keep-warm unpark` | ticks resume after the next turn |
| `/keep-warm status` | lease end, tick count, any park |

## Settings (environment variables)

| Variable | Default | |
|---|---|---|
| `KEEP_WARM_DISABLE=1` | unset | never arm |
| `KEEP_WARM_INTERVAL_MIN` | 50 | minutes between ticks. Values above 54 are capped at 54, so the wake lands before the hook's timeout |
| `KEEP_WARM_LEASE_HOURS` | 24 | how long after your last real turn ticks continue |
| `KEEP_WARM_STATE_DIR` | `~/.claude/keep-warm-plugin` | one small JSON file per session. Files are pruned after 7 days |

If you already run another keep-warm Stop hook, don't install this too. Both
would tick.

## Tests

```
node --test test/
```

The tests prove each guard fires: a wake, a tick that doesn't renew the lease,
a newer Stop cancelling the old sleeper, a busy session skipped, headless and
cloud sessions skipped, and parks at arm time and mid-sleep.

## License

MIT. See [LICENSE](LICENSE).
