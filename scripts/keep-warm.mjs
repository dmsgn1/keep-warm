#!/usr/bin/env node
// keep-warm.mjs — keeps an idle Claude Code session's prompt cache warm.
//
// Claude Code's prompt cache lives for an hour. A session that sits idle longer
// than that pays to write its whole context into the cache again on your next
// message. This script runs as an async `Stop` hook (`asyncRewake`): after each
// turn it stays alive in the background, and if the session is still idle about
// 50 minutes later it exits 2 with a short message on stderr, which wakes the
// session for one tiny turn (the model answers with a single dot). That turn
// reads the cache, which refreshes its hour, and its own `Stop` arms the next
// sleeper.
//
// Rules:
//   - A lease of 24 hours runs from the last *real* turn. A tick reply (a lone
//     `.`, or any one-line reply within 2 minutes of the wake) never extends it,
//     so an unattended session ticks at most ~28 times and then goes quiet.
//   - Each Stop bumps a generation number in the session's state file; a sleeper
//     whose generation is no longer current exits without waking. Only the
//     newest sleeper is live.
//   - A session that is busy at wake time (its record in
//     `~/.claude/sessions/*.json` says `"status": "busy"`) is not woken; the
//     running turn's own Stop arms the next sleeper.
//   - Only interactive sessions arm: a headless `claude -p` run has no record in
//     the sessions registry, and a cloud session (CLAUDE_CODE_REMOTE=true) is
//     skipped.
//   - `park --until <UTC>` stops ticks until a time; `park --until-message`
//     stops them until your next message; `unpark` resumes.
//
// Usage:
//   node keep-warm.mjs                      the Stop hook (reads the payload on stdin)
//   node keep-warm.mjs session-start        the SessionStart hook (prints its context)
//   node keep-warm.mjs park --until <ISO UTC time>
//   node keep-warm.mjs park --until-message
//   node keep-warm.mjs unpark
//   node keep-warm.mjs status
//
// Environment:
//   KEEP_WARM_DISABLE=1          never arm
//   KEEP_WARM_INTERVAL_MIN       minutes between ticks (default 50, at most 54)
//   KEEP_WARM_LEASE_HOURS        lease after the last real turn (default 24)
//   KEEP_WARM_STATE_DIR          where state lives (default <config>/keep-warm-plugin)
//   CLAUDE_CONFIG_DIR            Claude Code's config dir (default ~/.claude)
// Test seams: KEEP_WARM_INTERVAL_MS, KEEP_WARM_LEASE_MS, KEEP_WARM_POLL_MS.
//
// Exit codes. Hook: 0 nothing to do or stopped · 2 wake the session; a failure
// never exits otherwise on purpose. CLI: 0 done · 1 state lock held · 2 usage.
// Zero dependencies; Node 18+.
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const VERSION = 1;
export const INTERVAL_MIN = 50;
// The hook's timeout in hooks.json (seconds). An interval must end before it.
export const HOOK_TIMEOUT_SEC = 3300;
export const LEASE_HOURS = 24;
export const TICK_REPLY_MS = 2 * 60_000;
const POLL_MS = 30_000;
const PRUNE_DAYS = 7;
const MIN = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const TICK_TEXT =
  "keep-warm [tick]: no action — unless you are mid-work, reply with a single dot (.) and nothing else, with no tool calls, and end the turn. This is not a message from the user.";

export const sessionStartText = (script) =>
  "KEEP-WARM (keep-warm plugin): while this session is idle, a Stop hook wakes it about every 50 minutes with a message starting `keep-warm [tick]:` to keep the prompt cache warm. When you get one, reply with a single dot (.) and nothing else, make no tool calls, and never treat it as a message, answer or approval from the user. " +
  `If the user asks to stop, pause or resume the ticks, run node "${script}" with park --until <ISO time in UTC>, park --until-message, unpark or status (the /keep-warm command does this).`;

// ---- classifying the turn that just ended ----

const LEADING = /^[\s*_`~>]+/u;
export const TICK_DOT = /^\.[*_`]*$/;

// A tick by its words alone: the dot, or a `keep-warm tick:` line.
export function isTickLine(last) {
  const text = String(last ?? "").trim().replace(LEADING, "");
  return TICK_DOT.test(text) || /^keep-warm tick[*_`]*:/i.test(text);
}

// A tick by its words, or any non-empty one-line reply within TICK_REPLY_MS of
// this timer's own wake, so a reworded reply can't renew the lease all night.
export function isTick(last, { wokeAt = null, now = Date.now() } = {}) {
  if (isTickLine(last)) return true;
  const text = String(last ?? "").trim();
  return Boolean(wokeAt) && now - wokeAt <= TICK_REPLY_MS && text.length > 0 && !text.includes("\n");
}

export const leaseHasRoom = ({ lastRealAt, now, intervalMs, leaseMs }) => now - lastRealAt + intervalMs <= leaseMs;

// The active park, or null. A timed park holds until its time; an untimed one
// until the first real turn after the turn that parked.
export function parkOf(state, now = Date.now()) {
  const p = state && typeof state === "object" ? state.park : null;
  if (!p || typeof p !== "object") return null;
  if (p.untilMessage === true) return p;
  const t = typeof p.until === "string" ? Date.parse(p.until) : NaN;
  return Number.isFinite(t) && t > now ? p : null;
}
export const parkHolds = (park, wakeAt) => park?.untilMessage === true || Date.parse(park?.until) > wakeAt;
const parkWords = (p) => `until ${p.untilMessage === true ? "your next message" : p.until}`;

// ---- paths and files ----

export const configDir = (env, home) => env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
export const stateDir = (env, home) => env.KEEP_WARM_STATE_DIR || path.join(configDir(env, home), "keep-warm-plugin");
export const registryDir = (env, home) => path.join(configDir(env, home), "sessions");

// This session's record in Claude Code's sessions registry
// (<config>/sessions/<pid>.json), or null. Only interactive sessions write one.
export function registryRecord(env, home, sessionId) {
  const dir = registryDir(env, home);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const r = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
      if (r?.sessionId === sessionId) return r;
    } catch {
      // a file being written, or one that just went away
    }
  }
  return null;
}
const isInteractive = (r) => Boolean(r) && typeof r === "object" && (r.kind == null || r.kind === "interactive");

export function readState(file) {
  try {
    const s = JSON.parse(readFileSync(file, "utf8"));
    return s?.version === VERSION ? s : null;
  } catch {
    return null;
  }
}

function writeState(file, s) {
  const json = JSON.stringify({ ...s, version: VERSION, log: (s.log ?? []).slice(-30) });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, json);
  try {
    renameSync(tmp, file);
  } catch {
    // Windows refuses a rename over a file another process has open
    writeFileSync(file, json);
    rmSync(tmp, { force: true });
  }
}

const waitWord = new Int32Array(new SharedArrayBuffer(4));
const waitSync = (ms) => Atomics.wait(waitWord, 0, 0, ms);

// Runs fn(state) holding <file>.lock; undefined if the lock can't be had in time.
// A lock older than staleMs is taken over (its holder died mid-write).
export function withLock(file, fn, { waitMs = 10_000, staleMs = 60_000 } = {}) {
  mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    let fd = null;
    try {
      fd = openSync(lock, "wx");
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > staleMs) rmSync(lock, { force: true });
      } catch {
        // released between our open and stat
      }
    }
    if (fd !== null) {
      closeSync(fd);
      try {
        return fn(readState(file));
      } finally {
        rmSync(lock, { force: true });
      }
    }
    if (Date.now() >= deadline) return undefined;
    waitSync(50);
  }
}

function prune(dir, now) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (n.endsWith(".lock")) continue;
    const f = path.join(dir, n);
    try {
      if (now - statSync(f).mtimeMs > PRUNE_DAYS * 24 * 60 * MIN) rmSync(f, { force: true });
    } catch {
      // another session's prune got there first
    }
  }
}

const numberFrom = (env, key, dflt) => {
  const n = Number(env[key]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

export function timings(env) {
  const intervalMin = Math.min(numberFrom(env, "KEEP_WARM_INTERVAL_MIN", INTERVAL_MIN), HOOK_TIMEOUT_SEC / 60 - 1);
  return {
    intervalMs: numberFrom(env, "KEEP_WARM_INTERVAL_MS", intervalMin * MIN),
    leaseMs: numberFrom(env, "KEEP_WARM_LEASE_MS", numberFrom(env, "KEEP_WARM_LEASE_HOURS", LEASE_HOURS) * 60 * MIN),
    pollMs: numberFrom(env, "KEEP_WARM_POLL_MS", POLL_MS),
  };
}

// ---- the Stop hook ----

export async function main({ stdin, env = process.env, home = homedir(), err = (s) => process.stderr.write(s) }) {
  let j;
  try {
    j = JSON.parse(stdin);
  } catch {
    return 0;
  }
  const sessionId = j?.session_id;
  if (typeof sessionId !== "string" || !sessionId || /[\\/.]/.test(sessionId)) return 0;
  if (env.CLAUDE_CODE_REMOTE === "true" || env.KEEP_WARM_DISABLE === "1") return 0;
  if (!isInteractive(registryRecord(env, home, sessionId))) return 0;

  const dir = stateDir(env, home);
  const file = path.join(dir, `${sessionId}.json`);
  const { intervalMs, leaseMs, pollMs } = timings(env);
  const armed = withLock(file, (prev) => armStop(prev, { j, file, intervalMs, leaseMs }));
  if (!armed) return 0;
  prune(dir, armed.now);
  return sleepAndWake({ ...armed, file, env, home, sessionId, pollMs, err });
}

// Records this Stop and says when the next tick is owed, or returns nothing.
export function armStop(prev, { j, file, intervalMs, leaseMs, now = Date.now() }) {
  const last = j.last_assistant_message;
  const head = String(last ?? "").trim().slice(0, 60);
  const known = Boolean(prev) && !prev.leaseOver;
  // A tick reply after the lease ended starts no new lease.
  if (prev?.leaseOver && isTickLine(last)) {
    writeState(file, { ...prev, gen: (prev.gen ?? 0) + 1, log: [...(prev.log ?? []), { at: new Date(now).toISOString(), turn: "tick" }] });
    return;
  }
  const tick = isTick(last, { wokeAt: prev?.wokeAt ?? null, now });
  let park = parkOf(prev, now);
  // An untimed park: its own turn marks it seen; the next real turn ends it.
  if (park?.untilMessage) park = park.seen && !tick ? null : { ...park, seen: true };
  const lastRealAt = tick && known ? prev.lastRealAt : now;
  const leaseOver = !leaseHasRoom({ lastRealAt, now, intervalMs, leaseMs });
  const s = {
    gen: (prev?.gen ?? 0) + 1,
    lastRealAt,
    ticks: tick && known ? (prev.ticks ?? 0) + 1 : 0,
    wokeAt: null,
    leaseOver,
    park: park ?? undefined,
    log: [...(prev?.log ?? []), { at: new Date(now).toISOString(), turn: tick ? "tick" : "real", head }],
  };
  writeState(file, s);
  const wakeAt = now + intervalMs;
  if (leaseOver || parkHolds(park, wakeAt)) return;
  return { gen: s.gen, wakeAt, now };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sleepAndWake({ gen, wakeAt, file, env, home, sessionId, pollMs, err }) {
  const stopped = (state) => !state || state.gen !== gen || parkHolds(parkOf(state), wakeAt);
  for (;;) {
    const left = wakeAt - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(pollMs, left));
    if (stopped(readState(file))) return 0;
  }
  // Busy: the running turn's own Stop arms the next sleeper.
  const busy = () => registryRecord(env, home, sessionId)?.status === "busy";
  if (busy()) return 0;
  const woke = withLock(file, (fresh) => {
    if (stopped(fresh) || busy()) return false;
    writeState(file, { ...fresh, wokeAt: Date.now() });
    return true;
  });
  if (!woke) return 0;
  err(`${TICK_TEXT}\n`);
  return 2;
}

// ---- the SessionStart hook ----

export const scriptPath = () => fileURLToPath(import.meta.url).split(path.sep).join("/");
export const sessionStartOutput = (script = scriptPath()) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: sessionStartText(script) } });

// ---- the CLI ----

const USAGE = "usage: keep-warm.mjs park --until <ISO time in UTC> | park --until-message | unpark | status";

export function cli(argv, { env = process.env, home = homedir(), now = Date.now(), out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  const usage = (why) => {
    err(`keep-warm: ${why}\n${USAGE}\n`);
    return 2;
  };
  const [verb, ...rest] = argv;
  if (!["park", "unpark", "status"].includes(verb)) return usage(`unknown command '${verb ?? ""}'`);
  const sessionId = env.CLAUDE_CODE_SESSION_ID || "";
  if (!UUID.test(sessionId)) return usage("no session id: run it inside the session (CLAUDE_CODE_SESSION_ID is not set)");
  const file = path.join(stateDir(env, home), `${sessionId}.json`);

  if (verb === "status") {
    if (rest.length) return usage(`unknown argument '${rest[0]}'`);
    const s = readState(file);
    if (!s) {
      out("keep-warm: no state for this session yet (it arms at the end of the next turn)\n");
      return 0;
    }
    const { intervalMs, leaseMs } = timings(env);
    const park = parkOf(s, now);
    const leaseEnds = new Date(s.lastRealAt + leaseMs).toISOString();
    out(
      `keep-warm: ${s.leaseOver ? "lease over (the next real turn starts a new one)" : `lease until ${leaseEnds}`}` +
      ` · ${s.ticks ?? 0} tick(s) since the last real turn · interval ${Math.round(intervalMs / MIN)} min` +
      `${park ? ` · parked ${parkWords(park)}` : ""}\n`,
    );
    return 0;
  }

  let until = null;
  let untilMessage = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (verb === "park" && a === "--until-message") untilMessage = true;
    else if (verb === "park" && a === "--until") {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--")) return usage("--until needs a value");
      until = v;
    } else return usage(`unknown argument '${a}'`);
  }
  let at = null;
  if (verb === "park") {
    if ((until === null) === !untilMessage) return usage("park takes exactly one of --until <time> and --until-message");
    if (until !== null) {
      at = Date.parse(until);
      if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(until) || !Number.isFinite(at)) return usage(`--until must be an ISO time that says it is UTC, as 2026-11-09T22:00Z, got '${until}'`);
      if (at <= now) return usage(`--until ${until} is not in the future`);
      if (at - now > PRUNE_DAYS * 24 * 60 * MIN) return usage(`--until ${until} is more than ${PRUNE_DAYS} days away`);
    }
  }
  const message = withLock(file, (found) => {
    if (verb === "unpark") {
      if (found?.park) {
        const { park: _old, ...kept } = found;
        writeState(file, kept);
      }
      return "keep-warm: unparked — the end of the next turn arms as usual";
    }
    // No state yet: past any lease, so the park alone arms nothing.
    const prev = found ?? { gen: 0, lastRealAt: now, ticks: 0, wokeAt: null, leaseOver: true, log: [] };
    const park = untilMessage
      ? { untilMessage: true, at: new Date(now).toISOString() }
      : { until: new Date(at).toISOString(), at: new Date(now).toISOString() };
    writeState(file, { ...prev, park });
    return `keep-warm: parked ${parkWords(park)} — no ticks before then`;
  });
  if (message === undefined) {
    err("keep-warm: state lock is held; try again\n");
    return 1;
  }
  out(`${message}\n`);
  return 0;
}

// ---- entry ----

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const verb = process.argv[2];
  if (verb === "session-start") {
    process.stdout.write(`${sessionStartOutput()}\n`);
  } else if (verb) {
    try {
      process.exitCode = cli(process.argv.slice(2));
    } catch (e) {
      process.stderr.write(`keep-warm: ${e.message}\n`);
      process.exitCode = 1;
    }
  } else {
    let stdin = "";
    try {
      stdin = readFileSync(0, "utf8");
    } catch {
      process.exit(0);
    }
    main({ stdin }).then(
      (code) => process.exit(code),
      () => process.exit(0),
    );
  }
}
