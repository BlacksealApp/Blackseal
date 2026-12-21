const { test } = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const trends = require("../core/trends.cjs"),
  native = require("../core/native.cjs");

const HOUR = 3600000;
const NOW = new Date(2026, 11, 12, 15, 30).getTime();
const program = native.find(os.tmpdir());

function random(seed) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n) => Math.floor(next() * n);
  return { below, pick: (list) => list[below(list.length)] };
}

const BODY = ["plain", 'says "usage" and "token_count"', "line\u2028break", "\ud83d", "\\\"\n", "{\"usage\":{}}"];
const JUNK = ["", "null", "[]", "not json \"usage\"", '"token_count"', '{"usage":', '{"timestamp":"soon","provider":"gemini","input":5}'];

function record(provider, { below, pick }) {
  const timestamp = new Date(NOW + HOUR - below(24 * 9 * HOUR)).toISOString(),
    count = () => pick([0, 1, below(5000), null, undefined]);
  if (below(8) === 0) return pick(JUNK);
  if (provider === "claude")
    return JSON.stringify({
      type: pick(["assistant", "assistant", "assistant", "user"]),
      timestamp,
      message: {
        id: pick(["", "m" + below(40), "m" + below(40), undefined]),
        content: [{ type: "text", text: pick(BODY) }],
        usage: pick([
          null,
          ...Array.from({ length: 4 }, () => ({
            input_tokens: count(),
            cache_creation_input_tokens: count(),
            cache_read_input_tokens: count(),
            output_tokens: count(),
          })),
        ]),
      },
    });
  if (provider === "codex")
    return JSON.stringify({
      timestamp,
      type: pick(["event_msg", "event_msg", "response_item"]),
      payload: {
        type: pick(["token_count", "token_count", "agent_message"]),
        text: pick(BODY),
        info: pick([
          null,
          ...Array.from({ length: 4 }, () => ({
            last_token_usage: pick([null, { input_tokens: count(), cached_input_tokens: count(), output_tokens: count() }]),
            total_token_usage: pick([null, {}, { total_tokens: below(4) }]),
          })),
        ]),
      },
    });
  const tokens = { input: count(), cached: count(), output: count(), thoughts: count() };
  return pick([
    JSON.stringify({ timestamp, id: "g" + below(30), type: "gemini", tokens }),
    JSON.stringify({ timestamp, type: "gemini", text: pick(BODY), tokens: pick([tokens, null]) }),
    JSON.stringify({ timestamp, id: "g" + below(30), provider: "gemini", input: count(), cached: count(), output: count() }),
    JSON.stringify({ timestamp, kind: "gemini_usage", input: count(), output: count() }, null, 1).replace(/\n/g, ""),
  ]);
}

function change(root, dice) {
  const { below, pick } = dice,
    provider = pick(["claude", "codex", "gemini"]),
    file = path.join(root, provider, pick(["a", "b", "b/c"]), pick(["one", "two"]) + ".jsonl"),
    text = Array.from({ length: below(12) }, () => record(provider, dice)).join("\n") + pick(["\n", "\n", ""]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  pick([
    () => fs.appendFileSync(file, text),
    () => fs.appendFileSync(file, text),
    () => fs.appendFileSync(file, text),
    () => fs.appendFileSync(file, "\n" + text),
    () => fs.appendFileSync(file, text.slice(0, below(text.length + 1))),
    () => size && fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/\d(?=\D{0,50}$)/, (d) => (Number(d) + 1) % 10)),
    () => fs.writeFileSync(file, text),
    () => size && fs.truncateSync(file, below(size)),
    () => fs.rmSync(file, { force: true }),
    () => (fs.writeFileSync(file + ".new", text), fs.renameSync(file + ".new", file)),
  ])();
}

test("the Rust usage scan gives the JavaScript totals after any change to the logs", { skip: !program }, async (t) => {
  for (let seed = 1; seed <= 24; seed++) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bs-usage-scan-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dice = random(seed),
      cache = path.join(root, "cache"),
      dir = {
        claude: path.join(root, "claude"),
        codex: path.join(root, "codex"),
        gemini: [path.join(root, "gemini", "a", "one.jsonl"), path.join(root, "gemini", "b")],
      };
    for (let step = 0; step < 25; step++) {
      for (let n = dice.below(4); n >= 0; n--) change(root, dice);
      if (dice.below(5) === 0) fs.rmSync(cache, { force: true });
      if (dice.below(8) === 0) fs.writeFileSync(cache, dice.pick(["", "BSUSAGE2", "BSUSAGE2short", "other"]));
      const ask = { days: dice.pick([1, 7, 28]), now: NOW, dir };
      const expected = await trends.scan(ask);
      const failures = t.mock.method(console, "error", () => {});
      const actual = await trends.scan({ ...ask, program, cache });
      assert.deepEqual(failures.mock.calls.map((c) => c.arguments), []);
      failures.mock.restore();
      assert.deepEqual(actual, expected, `seed ${seed}, step ${step}`);
    }
  }
});

test("usage falls back to JavaScript when the Rust scan fails", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bs-usage-fall-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dice = random(5),
    ask = { days: 7, now: NOW, dir: { claude: path.join(root, "claude"), codex: path.join(root, "codex"), gemini: [] } };
  for (let n = 0; n < 20; n++) change(root, dice);
  const failures = t.mock.method(console, "error", () => {});
  assert.deepEqual(await trends.scan({ ...ask, program: "/usr/bin/false" }), await trends.scan(ask));
  assert.equal(failures.mock.callCount(), 1);
});
