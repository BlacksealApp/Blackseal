require("../scripts/strip.cjs");
const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process");
const program = path.join(__dirname, "../build/blackseal");
const skip = !fs.existsSync(program);

function runHook(out, input, chained) {
  return new Promise((resolve) => {
    const child = cp.spawn(program, ["statusline", out, ...(chained ? [chained] : [])], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    let text = "";
    child.stdout.on("data", (d) => (text += d));
    child.on("close", (code) => resolve({ code, text }));
    child.stdin.end(input);
  });
}

test("parallel status line hooks each write limits without sharing a temp file", { skip }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, "claude-limits.json");
  const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 12 } } });
  const results = await Promise.all(Array.from({ length: 12 }, () => runHook(out, input)));
  assert.deepEqual(
    results.map((r) => r.code),
    Array(12).fill(0),
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")).rate_limits, {
    five_hour: { used_percentage: 12 },
  });
  assert.deepEqual(fs.readdirSync(dir), ["claude-limits.json"]);
});

test("a fixed .tmp file in the way no longer blocks the write", { skip }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, "claude-limits.json");
  fs.mkdirSync(out + ".tmp");
  await runHook(out, JSON.stringify({ rate_limits: { a: 1 } }));
  assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")).rate_limits, { a: 1 });
});

test("the user's own status line still prints", { skip }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = await runHook(path.join(dir, "l.json"), "{}", "echo mine");
  assert.equal(r.text.trim(), "mine");
});

test("Claude keeps a known 5-hour reset across partial chat and terminal reports", async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "bs-limits-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const claudeLimits = path.join(data, "limits.json");
  const usage = require("../core/usage.cjs")({ data, files: { claudeLimits }, state: {} });
  const next = Math.floor(Date.now() / 1000) + 7200;
  usage.claudeLimits({
    rateLimitType: "five_hour", resetsAt: String(next),
    unifiedWindows: { five_hour: { utilization: 0.25 }, seven_day: { utilization: 0.5, resetsAt: next + 86400 } },
  });
  usage.claudeLimits({ rateLimitType: "five_hour", utilization: 0.32 });
  assert.equal(usage.planResets({ provider: "claude" }), next * 1000 + 60000);
  await runHook(claudeLimits, JSON.stringify({ rate_limits: { five_hour: { used_percentage: 37 } } }));
  const saved = JSON.parse(fs.readFileSync(claudeLimits)).rate_limits;
  assert.deepEqual(saved.five_hour, { used_percentage: 37, resets_at: next });
  assert.equal(saved.seven_day.resets_at, next + 86400);
  usage.claudeLimits({ rateLimitType: "five_hour", resetsAt: next + 60 });
  assert.equal(usage.planUsed({ provider: "claude" }), 37);
  assert.equal(usage.planResets({ provider: "claude" }), (next + 120) * 1000);
});

test("Claude labels the last reset after expiry and never schedules it as the next reset", async () => {
  const { claudeWindow } = require("../core/claude-limits.cjs");
  const { resetLabel, clock } = await import("../ui/js/format.js");
  const at = Math.floor(Date.now() / 1000) * 1000 + 3600000;
  const report = { used_percentage: 99, resets_at: new Date(at).toISOString() };
  assert.equal(resetLabel(claudeWindow(report, 300, at - 1), at - 1), "resets " + clock(at));
  const expired = claudeWindow(report, 300, at);
  assert.equal(expired.used_percent, 0);
  assert.equal(expired.resets_at, null);
  assert.equal(resetLabel(expired, at), "last reset " + clock(at));
  assert.equal(resetLabel(claudeWindow({ used_percentage: 3 }, 300, at), at), "reset time pending");
});
