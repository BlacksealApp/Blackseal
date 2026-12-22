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
