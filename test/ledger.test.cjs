const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const { meter } = require("../core/ledger.cjs");

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-ledger-"));
  const saved = { c: process.env.CLAUDE_CONFIG_DIR, x: process.env.CODEX_HOME };
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, "c");
  process.env.CODEX_HOME = path.join(dir, "x");
  t.after(() => {
    if (saved.c === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved.c;
    if (saved.x === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved.x;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
const row = (id, input, at = Date.now() + 5000) =>
  JSON.stringify({
    timestamp: new Date(at).toISOString(),
    provider: "gemini",
    id,
    input,
    output: 1,
  }) + "\n";

test("a log that is truncated or rotated is metered again from its start", (t) => {
  const dir = setup(t);
  const file = path.join(dir, "gemini.jsonl");
  const m = meter(() => {}, () => {}, { geminiFile: file });
  fs.writeFileSync(file, row("a", 100) + row("b", 100) + row("c", 100));
  m.tick();
  const before = m.stats.gemini.input;
  fs.writeFileSync(file, row("d", 7));
  m.tick();
  assert.equal(m.stats.gemini.input - before, 7);
});

test("a log already huge at startup is read from its tail, not from offset 0", (t) => {
  const dir = setup(t);
  const file = path.join(dir, "gemini.jsonl");
  const line = row("old", 1000000, 1000);
  fs.writeFileSync(file, line.repeat(Math.ceil((9 * 1024 * 1024) / line.length)));
  const m = meter(() => {}, () => {}, { geminiFile: file });
  fs.appendFileSync(file, row("fresh", 5));
  m.tick();
  assert.equal(m.stats.gemini.input, 5);
});

test("an event id seen twice counts once", (t) => {
  const dir = setup(t);
  const file = path.join(dir, "gemini.jsonl");
  const m = meter(() => {}, () => {}, { geminiFile: file });
  fs.writeFileSync(file, row("same", 40) + row("same", 40));
  m.tick();
  assert.equal(m.stats.gemini.input, 40);
});
