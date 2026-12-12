// Proof-of-firing tests for keep-warm.mjs. Run: node --test test/
// Each test plants a fake Claude config dir (sessions registry + state) and drives
// the Stop hook with millisecond timings, so a wake, a refusal or a cancel is
// observed, not assumed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { TICK_TEXT, armStop, cli, isTick, isTickLine, main, readState, sessionStartOutput } from "../scripts/keep-warm.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/keep-warm.mjs", import.meta.url));
const SID = "11111111-2222-4333-8444-555555555555";

function fixture({ status = "idle", kind = "interactive", record = true, interval = 150, lease = 60_000 } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "keep-warm-"));
  const config = path.join(home, ".claude");
  const sessions = path.join(config, "sessions");
  mkdirSync(sessions, { recursive: true });
  const env = {
    CLAUDE_CONFIG_DIR: config,
    KEEP_WARM_INTERVAL_MS: String(interval),
    KEEP_WARM_LEASE_MS: String(lease),
    KEEP_WARM_POLL_MS: "20",
    CLAUDE_CODE_SESSION_ID: SID,
  };
  const setStatus = (s) =>
    writeFileSync(path.join(sessions, "4242.json"), JSON.stringify({ pid: 4242, sessionId: SID, kind, status: s }));
  if (record) setStatus(status);
  const errs = [];
  const stateFile = path.join(config, "keep-warm-plugin", `${SID}.json`);
  return {
    home,
    env,
    errs,
    setStatus,
    stateFile,
    state: () => readState(stateFile),
    stop: (last, extra = {}) =>
      main({ stdin: JSON.stringify({ session_id: SID, cwd: home, last_assistant_message: last, ...extra }), env: { ...env, ...extra.env }, home, err: (s) => errs.push(s) }),
    done: () => rmSync(home, { recursive: true, force: true }),
  };
}

test("classifier: a lone dot and a keep-warm tick line are ticks; real text is not", () => {
  assert.equal(isTickLine("."), true);
  assert.equal(isTickLine("**.**"), true);
  assert.equal(isTickLine("keep-warm tick: nothing to do"), true);
  assert.equal(isTickLine("Done. The tests pass."), false);
  const now = Date.now();
  // a one-line reply within 2 minutes of the wake is a tick, whatever it says
  assert.equal(isTick("Nothing to do here.", { wokeAt: now - 60_000, now }), true);
  assert.equal(isTick("Nothing to do here.", { wokeAt: now - 3 * 60_000, now }), false);
  assert.equal(isTick("line one\nline two", { wokeAt: now - 1000, now }), false);
  assert.equal(isTick("", { wokeAt: now - 1000, now }), false);
});

test("wake: an idle interactive session is woken with exit 2 and the tick text on stderr", async () => {
  const f = fixture();
  try {
    const t0 = Date.now();
    const code = await f.stop("Here is the refactor you asked for.");
    assert.equal(code, 2);
    assert.ok(Date.now() - t0 >= 140, "woke before the interval");
    assert.deepEqual(f.errs, [`${TICK_TEXT}\n`]);
    assert.ok(f.state().wokeAt, "wokeAt recorded so a reworded reply is still a tick");
  } finally {
    f.done();
  }
});

test("wake end-to-end: the script run as a hook process exits 2 with the tick on stderr", async () => {
  const f = fixture();
  try {
    const child = spawn(process.execPath, [SCRIPT], { env: { ...process.env, ...f.env, CLAUDE_CODE_REMOTE: "" } });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end(JSON.stringify({ session_id: SID, cwd: f.home, last_assistant_message: "Real work." }));
    const code = await new Promise((r) => child.on("exit", r));
    assert.equal(code, 2);
    assert.match(stderr, /^keep-warm \[tick\]:/);
  } finally {
    f.done();
  }
});

test("lease: a tick reply never renews it, so the lease runs out and the timer goes quiet", async () => {
  // lease 400 ms, interval 150 ms: room for two ticks after the real turn
  const f = fixture({ interval: 150, lease: 400 });
  try {
    assert.equal(await f.stop("Real work."), 2);
    const realAt = f.state().lastRealAt;
    assert.equal(await f.stop("."), 2); // tick 1, at ~150 ms: still room
    assert.equal(f.state().lastRealAt, realAt, "a tick moved lastRealAt");
    assert.equal(f.state().ticks, 1);
    const t = Date.now();
    const code = await f.stop("."); // at ~300 ms: 300 + 150 > 400, no room
    assert.equal(code, 0);
    assert.ok(Date.now() - t < 100, "a lease-over Stop must not sleep");
    assert.equal(f.state().leaseOver, true);
    assert.equal(f.state().lastRealAt, realAt);
    // a dot after the lease ended starts no new lease
    assert.equal(await f.stop("."), 0);
    assert.equal(f.state().leaseOver, true);
    // a real turn does
    assert.equal(await f.stop("Back at work: fixed the bug."), 2);
    assert.ok(f.state().lastRealAt > realAt);
    assert.equal(f.errs.length, 3);
  } finally {
    f.done();
  }
});

test("generation: a newer Stop cancels the older sleeper, so only one wake fires", async () => {
  const f = fixture({ interval: 200 });
  try {
    const older = f.stop("First turn.");
    await new Promise((r) => setTimeout(r, 60));
    const newer = f.stop("Second turn.");
    assert.equal(await older, 0, "the older sleeper woke the session");
    assert.equal(await newer, 2);
    assert.equal(f.errs.length, 1);
  } finally {
    f.done();
  }
});

test("busy: a session busy at wake time is not woken", async () => {
  const f = fixture();
  try {
    const p = f.stop("Real work.");
    f.setStatus("busy");
    assert.equal(await p, 0);
    assert.deepEqual(f.errs, []);
  } finally {
    f.done();
  }
});

test("headless and cloud sessions never arm", async () => {
  const headless = fixture({ record: false });
  const worker = fixture({ kind: "sdk" });
  const cloud = fixture();
  try {
    assert.equal(await headless.stop("Real work."), 0);
    assert.equal(headless.state(), null);
    assert.equal(await worker.stop("Real work."), 0);
    assert.equal(await cloud.stop("Real work.", { env: { CLAUDE_CODE_REMOTE: "true" } }), 0);
    assert.equal(cloud.state(), null);
  } finally {
    headless.done();
    worker.done();
    cloud.done();
  }
});

test("park --until: no tick before the time, a running sleeper stops, unpark resumes", async () => {
  const f = fixture({ interval: 200 });
  const out = [];
  const io = { env: f.env, home: f.home, out: (s) => out.push(s), err: (s) => out.push(s) };
  try {
    // a park issued while a sleeper is running stops it
    const running = f.stop("Real work.");
    await new Promise((r) => setTimeout(r, 40));
    const until = new Date(Date.now() + 60 * 60_000).toISOString();
    assert.equal(cli(["park", "--until", until], io), 0);
    assert.equal(await running, 0);
    // and the next Stop arms nothing while the park holds
    const t = Date.now();
    assert.equal(await f.stop("More real work."), 0);
    assert.ok(Date.now() - t < 100);
    assert.equal(cli(["unpark"], io), 0);
    assert.equal(await f.stop("Even more work."), 2);
    assert.equal(f.errs.length, 1);
    // a park needs a UTC time in the future
    assert.equal(cli(["park", "--until", "2026-11-09T22:00"], io), 2);
    assert.equal(cli(["park", "--until", "2000-01-01T00:00Z"], io), 2);
  } finally {
    f.done();
  }
});

test("park at arm time: a parked Stop owes no tick at all", () => {
  const f = fixture();
  try {
    mkdirSync(path.dirname(f.stateFile), { recursive: true });
    const now = Date.now();
    const park = { until: new Date(now + 60 * 60_000).toISOString() };
    const opts = { j: { last_assistant_message: "Real work." }, file: f.stateFile, intervalMs: 50 * 60_000, leaseMs: 24 * 3600_000, now };
    assert.equal(armStop({ gen: 1, lastRealAt: now, leaseOver: false, park }, opts), undefined);
    assert.ok(armStop({ gen: 1, lastRealAt: now, leaseOver: false }, opts)?.wakeAt);
    // a park that ends before the wake does not hold
    const short = { until: new Date(now + 60_000).toISOString() };
    assert.ok(armStop({ gen: 1, lastRealAt: now, leaseOver: false, park: short }, opts)?.wakeAt);
  } finally {
    f.done();
  }
});

test("park --until-message: holds through the parking turn, ends at the next real turn", async () => {
  const f = fixture();
  const io = { env: f.env, home: f.home, out: () => {}, err: () => {} };
  try {
    assert.equal(cli(["park", "--until-message"], io), 0);
    assert.equal(await f.stop("Parked, as you asked."), 0); // the turn that parked
    assert.equal(await f.stop("You wrote again: here's the answer."), 2);
  } finally {
    f.done();
  }
});

test("cli refuses outside a session and on bad usage", () => {
  const out = [];
  const io = { env: {}, home: tmpdir(), out: (s) => out.push(s), err: (s) => out.push(s) };
  assert.equal(cli(["park", "--until-message"], io), 2);
  assert.equal(cli(["frobnicate"], { ...io, env: { CLAUDE_CODE_SESSION_ID: SID } }), 2);
});

test("session-start prints the tick instruction with the script path", () => {
  const j = JSON.parse(sessionStartOutput("/x/keep-warm.mjs"));
  assert.equal(j.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(j.hookSpecificOutput.additionalContext, /single dot/);
  assert.match(j.hookSpecificOutput.additionalContext, /node "\/x\/keep-warm\.mjs"/);
});

test("hooks.json wires the Stop hook as asyncRewake within its timeout", () => {
  const hooks = JSON.parse(readFileSync(new URL("../hooks/hooks.json", import.meta.url), "utf8")).hooks;
  const stop = hooks.Stop[0].hooks[0];
  assert.equal(stop.asyncRewake, true);
  assert.equal(stop.timeout, 3300);
  assert.match(stop.command, /\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/keep-warm\.mjs"$/);
  assert.match(hooks.SessionStart[0].hooks[0].command, /keep-warm\.mjs" session-start$/);
});
