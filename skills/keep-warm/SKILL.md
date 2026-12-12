---
name: keep-warm
description: Pause, resume or inspect the keep-warm ticks that keep this session's prompt cache warm while it is idle. Use when the user types /keep-warm, or asks to stop, pause, silence or resume the keep-warm ticks, or asks whether keep-warm is running.
argument-hint: "park --until <ISO UTC time> | park --until-message | unpark | status"
---

# /keep-warm

The keep-warm plugin's Stop hook wakes this session about every 50 minutes while
it is idle, with a message starting `keep-warm [tick]:`, so the one-hour prompt
cache does not expire. This command parks and unparks those ticks.

Find the script path in this session's KEEP-WARM context (the SessionStart hook
put it there: `node "<path>/keep-warm.mjs"`). Run it with the Bash tool, from
inside this session, so `CLAUDE_CODE_SESSION_ID` is set:

| The user wants | Run |
|---|---|
| no ticks until a time | `node "<script>" park --until <ISO time in UTC>`, e.g. `2026-11-09T22:00Z` |
| no ticks until their next message | `node "<script>" park --until-message` |
| ticks back on | `node "<script>" unpark` |
| to see the lease and any park | `node "<script>" status` |

Turn a local time the user names into UTC first, and say the UTC time back.
A park lasts at most 7 days. Report the script's one-line output to the user.

Arguments given with the command: $ARGUMENTS
