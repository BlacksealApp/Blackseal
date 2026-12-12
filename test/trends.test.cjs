const { test } = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const trends = require("../core/trends.cjs");

const line = (o) => JSON.stringify(o);
function fixture(now) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bs-trend-")),
    dir = { claude: path.join(home, "c"), codex: path.join(home, "x") };
  const at = (h) => new Date(now - h * 3600000).toISOString();
  fs.mkdirSync(path.join(dir.claude, "p"), { recursive: true });
  fs.writeFileSync(
    path.join(dir.claude, "p", "s.jsonl"),
    [
      line({ type: "user", timestamp: at(1), message: { content: "secret body" } }),
      line({
        type: "assistant",
        timestamp: at(1),
        message: { id: "a", usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 5 } },
      }),
      // Same message id repeated: counted once.
      line({
        type: "assistant",
        timestamp: at(1),
        message: { id: "a", usage: { input_tokens: 10, output_tokens: 5 } },
      }),
      // Outside the window.
      line({
        type: "assistant",
        timestamp: at(24 * 40),
        message: { id: "old", usage: { input_tokens: 999 } },
      }),
      "not json {\"usage\"",
    ].join("\n"),
  );
  fs.mkdirSync(path.join(dir.codex, "2026", "12", "12"), { recursive: true });
  const tc = (total, input) =>
    line({
      type: "event_msg",
      timestamp: at(26),
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: input, output_tokens: 1 }, total_token_usage: { total_tokens: total } },
      },
    });
  fs.writeFileSync(
    path.join(dir.codex, "2026", "12", "12", "r.jsonl"),
    [tc(100, 7), tc(100, 7), tc(120, 9)].join("\n"),
  );
  return dir;
}

test("scan buckets tokens by hour and skips duplicates and old rows", async () => {
  const now = new Date(2026, 11, 12, 15, 30).getTime(),
    dir = fixture(now);
  const t = await trends.scan({ days: 7, now, dir });
  assert.equal(t.hours.claude.length, 7 * 24);
  assert.equal(t.hours.claude.reduce((a, b) => a + b), 20);
  assert.equal(t.hours.codex.reduce((a, b) => a + b), 8 + 10);
  const s = trends.summarize(t, [], {}, now);
  assert.equal(s.heatmap.length, 7);
  assert.equal(s.heatmap[6][14], 20); // today 14:30
  assert.equal(s.heatmap[5][13], 18); // yesterday 13:30
  assert.equal(s.daily.reduce((a, b) => a + b), 38);
});

test("limit log records changes, dedupes, persists and summarizes left", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bs-lim-")), "l.json");
  const log = trends.limitLog(file),
    stats = (u) => ({
      claude: { limits: { primary: { window_minutes: 300, used_percent: u, resets_at: 1 } } },
    });
  log.record(stats(10), 1000);
  log.record(stats(10), 2000); // unchanged, skipped
  log.record(stats(30), 3000);
  log.save();
  const again = trends.limitLog(file);
  assert.equal(again.rows().length, 2);
  const s = trends.summarize({ start: 0, days: 0, hours: { claude: [], codex: [] } }, again.rows(), stats(30), 4000);
  assert.equal(s.limits[0].left, 70);
  assert.equal(s.limits[0].label, "5h");
  assert.deepEqual(s.limits[0].series, [[1000, 10], [3000, 30]]);
});
