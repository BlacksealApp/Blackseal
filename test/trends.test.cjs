const { test, after } = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const trends = require("../core/trends.cjs");

const line = (o) => JSON.stringify(o);
const made = [];
const temp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
function fixture(now) {
  const home = temp("bs-trend-"),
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
        message: { id: "a", usage: { input_tokens: 7, cache_creation_input_tokens: 3, cache_read_input_tokens: 5, output_tokens: 5 } },
      }),
      line({
        type: "assistant",
        timestamp: at(1),
        message: { id: "a", usage: { input_tokens: 10, output_tokens: 5 } },
      }),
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
  assert.deepEqual(Object.fromEntries(Object.entries(t.claudeUsage).map(([name, hours]) =>
    [name, hours.reduce((a, b) => a + b, 0)])), { input: 7, writes: 3, reads: 5, output: 5 });
  assert.equal(t.hours.claude.reduce((a, b) => a + b), 20);
  assert.equal(t.hours.codex.reduce((a, b) => a + b), 8 + 10);
  const s = trends.summarize(t, [], {}, now);
  assert.equal(s.heatmap.length, 7);
  assert.equal(s.heatmap[6][14], 20);
  assert.equal(s.heatmap[5][13], 18);
  assert.equal(s.daily.reduce((a, b) => a + b), 38);
});

test("limit log records changes, dedupes, persists and summarizes left", () => {
  const file = path.join(temp("bs-lim-"), "l.json");
  const log = trends.limitLog(file),
    stats = (u) => ({
      claude: { limits: { primary: { window_minutes: 300, used_percent: u, resets_at: 1 } } },
    });
  log.record(stats(10), 1000);
  log.record(stats(10), 2000);
  log.record(stats(30), 3000);
  log.save();
  const again = trends.limitLog(file);
  assert.equal(again.rows().length, 2);
  const s = trends.summarize({ start: 0, days: 0, hours: { claude: [], codex: [] } }, again.rows(), stats(30), 4000);
  assert.equal(s.limits[0].left, 70);
  assert.equal(s.limits[0].label, "5h");
  assert.deepEqual(s.limits[0].series, [[1000, 10], [3000, 30]]);
});

test("parseGeminiLimits maps agy usage --json into 5h and 7-day limits", () => {
  const now = Date.parse("2026-12-15T18:00:00Z");
  const parsed = trends.parseGeminiLimits(
    {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0.9613,
                  reset_time: "2026-12-22T06:46:46Z",
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.9182,
                  reset_time: "2026-12-15T22:05:15Z",
                },
              ],
            },
          ],
        },
      },
    },
    now,
  );
  assert.equal(parsed.primary.window_minutes, 300);
  assert.equal(parsed.primary.used_percent, 8.2);
  assert.equal(parsed.primary.resets_at, Date.parse("2026-12-15T22:05:15Z") / 1000);
  assert.equal(parsed.secondary.window_minutes, 10080);
  assert.equal(parsed.secondary.used_percent, 3.9);
  assert.equal(parsed.secondary.resets_at, Date.parse("2026-12-22T06:46:46Z") / 1000);

  const expired = trends.parseGeminiLimits(
    {
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.2,
                  reset_time: "2026-12-15T17:00:00Z",
                },
              ],
            },
          ],
        },
      },
    },
    now,
  );
  assert.equal(expired.primary.used_percent, 0);
  assert.equal(expired.primary.resets_at, null);
});

test("scan and summarize include Gemini tokens and rate limits alongside Claude and Codex", async () => {
  const now = new Date(2026, 11, 15, 15, 30).getTime(),
    home = temp("bs-gem-trend-"),
    at = (h) => new Date(now - h * 3600000).toISOString();
  const gemFile = path.join(home, "gemini-usage.jsonl");
  fs.writeFileSync(
    gemFile,
    [
      line({ timestamp: at(1), kind: "gemini_usage", provider: "gemini", id: "g1", input: 100, cached: 60, output: 25 }),
      line({ timestamp: at(1), kind: "gemini_usage", provider: "gemini", id: "g1", input: 100, cached: 60, output: 25 }),
    ].join("\n"),
  );
  const gemDir = path.join(home, "tmp", "proj", "chats");
  fs.mkdirSync(gemDir, { recursive: true });
  fs.writeFileSync(
    path.join(gemDir, "s.jsonl"),
    line({ timestamp: at(1), id: "cli1", type: "gemini", tokens: { input: 40, cached: 10, output: 10, thoughts: 5 } }),
  );
  const t = await trends.scan({
    days: 3,
    now,
    dir: { claude: path.join(home, "none-c"), codex: path.join(home, "none-x"), gemini: [gemFile, path.join(home, "tmp")] },
  });
  assert.equal(t.hours.gemini.reduce((a, b) => a + b), 125 + 55);
  const file = path.join(home, "limits.json");
  const log = trends.limitLog(file);
  const stats = {
    gemini: {
      limits: {
        primary: { window_minutes: 300, used_percent: 12, resets_at: 9999999999 },
        secondary: { window_minutes: 10080, used_percent: 4, resets_at: 9999999999 },
      },
    },
  };
  log.record(stats, now);
  const s = trends.summarize(t, log.rows(), stats, now);
  assert.equal(s.daily.reduce((a, b) => a + b), 180);
  assert.equal(s.limits.length, 2);
  assert.equal(s.limits[0].provider, "gemini");
  assert.equal(s.limits[0].label, "5h");
  assert.equal(s.limits[0].left, 88);
  assert.equal(s.limits[1].provider, "gemini");
  assert.equal(s.limits[1].label, "7-day");
  assert.equal(s.limits[1].left, 96);
});

test("hour buckets follow the local clock across a daylight saving change", () => {
  const dir = temp("bs-dst-");
  const claude = path.join(dir, "c", "p");
  fs.mkdirSync(claude, { recursive: true });
  const times = ["2026-10-31T12:30:00", "2026-11-01T23:30:00", "2026-11-02T08:15:00"];
  const script = `
    const fs = require("fs"), path = require("path");
    const trends = require(${JSON.stringify(path.join(__dirname, "../core/trends.cjs"))});
    const times = ${JSON.stringify(times)};
    const rows = times.map((t, k) => JSON.stringify({
      type: "assistant", timestamp: new Date(t).toISOString(),
      message: { id: "m" + k, usage: { input_tokens: 10 * (k + 1) } },
    }));
    fs.writeFileSync(${JSON.stringify(path.join(claude, "s.jsonl"))}, rows.join("\\n"));
    const now = new Date("2026-11-02T10:00:00").getTime();
    trends.scan({ days: 7, now, dir: { claude: ${JSON.stringify(path.join(dir, "c"))}, codex: "/none", gemini: [] } })
      .then((t) => {
        const s = trends.summarize(t, [], {}, now);
        console.log(JSON.stringify({ cells: s.heatmap.map((r, d) => r.map((v, h) => v ? [d, h, v] : null).filter(Boolean)).flat(), total: t.hours.claude.reduce((a, b) => a + b) }));
      });
  `;
  const out = require("node:child_process").execFileSync(process.execPath, ["-e", script], {
    env: { ...process.env, TZ: "America/New_York" },
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(out), { cells: [[4, 12, 10], [5, 23, 20], [6, 8, 30]], total: 60 });
});

test("Gemini usage lines written with spaces in the JSON are still counted", async () => {
  const dir = temp("bs-gem-space-");
  const file = path.join(dir, "u.jsonl");
  const now = new Date(2026, 11, 15, 15, 30).getTime();
  fs.writeFileSync(
    file,
    '{"timestamp": "' + new Date(now - 3600000).toISOString() + '", "provider": "gemini", "id": "s1", "input": 30, "output": 4}\n',
  );
  const t = await trends.scan({ days: 2, now, dir: { claude: "/none", codex: "/none", gemini: [file] } });
  assert.equal(t.hours.gemini.reduce((a, b) => a + b), 34);
});

test("the limit log is capped and saves through its own temp file", () => {
  const file = path.join(temp("bs-cap-"), "l.json");
  const rows = Array.from({ length: 25000 }, (_, k) => ({ t: 1000 + k, provider: "claude", window: 300, used: k % 100, resets: null }));
  fs.writeFileSync(file, JSON.stringify(rows));
  const log = trends.limitLog(file);
  log.record({ claude: { limits: { primary: { window_minutes: 300, used_percent: 55, resets_at: 1 } } } }, 1000 + 26000);
  assert.ok(log.rows().length <= 20000);
  fs.mkdirSync(file + ".tmp");
  log.save();
  assert.ok(Array.isArray(JSON.parse(fs.readFileSync(file, "utf8"))));
});

test("damaged rows in the limit log are dropped and new ones are still recorded", () => {
  const file = path.join(temp("bs-damaged-"), "l.json");
  fs.writeFileSync(file, '[null, 7, "x"]');
  const log = trends.limitLog(file);
  log.record({ claude: { limits: { primary: { window_minutes: 300, used_percent: 5 } } } }, 1000);
  assert.deepEqual(log.rows().map((r) => r.used), [5]);
});

test("a token count that is not a number counts as nothing", () => {
  const line = { type: "assistant", message: { id: "m", usage: { input_tokens: "5", output_tokens: 2 } } };
  assert.equal(trends.tokens("claude", line, new Set()), 2);
});
