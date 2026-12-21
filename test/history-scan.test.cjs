const { test } = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const history = require("../core/history.cjs"),
  native = require("../core/native.cjs"),
  { key } = require("../core/search-budget.cjs");

const program = native.find(os.tmpdir());
const NOW = Date.now();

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

const TEXTS = [
  "Share the roster",
  "ROSTER and wallpaper",
  "relay drift in the wallpaper",
  "We agreed to keep transcripts offline.",
  "Keep transcripts.",
  "motor vehicle",
  "x".repeat(79) + "\u{1f980} crab",
  "y".repeat(239) + "\u{1f980} roster " + "z".repeat(300),
  "roster ".repeat(400),
  "wallpaper ".repeat(1100),
  "  spaced\u00a0out\u2028roster\ufeff ",
  "\u0085roster\u0085",
  "<system-reminder>hidden roster</system-reminder>visible",
  "<system-reminder>open roster",
  "<command-name>roster</command-name>",
  "<system-reminderish>roster",
  "# AGENTS.md roster",
  "İstanbul roster",
  "Ünïcödé 数字 ٣ decision",
  "",
  "   ",
  "x".repeat(234) + " ΛΟΓΟΣΤΙ roster",
];
const JUNK = ["", "null", "[]", '["user"]', "not json roster", '{"type":', "5"];

const at = ({ below, pick }) => pick([new Date(NOW - below(9e8)).toISOString(), undefined]);
const blocks = (dice, kind) =>
  Array.from({ length: dice.below(3) + 1 }, () =>
    dice.pick([
      { type: kind, text: dice.pick(TEXTS) },
      { type: kind, text: dice.pick(TEXTS) },
      { type: "thinking", thinking: "hidden roster" },
      null,
      { type: kind },
    ]),
  );

function record(provider, dice) {
  const { below, pick } = dice;
  if (below(10) === 0) return pick(JUNK);
  if (provider === "claude") {
    if (below(12) === 0) return JSON.stringify({ type: "ai-title", aiTitle: pick(["Roster plan", "", "\u{1f980}".repeat(50)]) });
    const type = pick(["user", "user", "assistant", "assistant", "system"]);
    const content =
      type === "user" && below(2) ? pick(TEXTS) : pick([blocks(dice, "text"), blocks(dice, "text"), null, { text: "roster" }]);
    return JSON.stringify({
      type,
      timestamp: at(dice),
      ...(below(10) === 0 ? { [pick(["isMeta", "isSidechain", "isCompactSummary"])]: true } : {}),
      message: { id: pick(["m1", "m1", "m2", "", undefined]), content },
    });
  }
  if (provider === "codex" && below(12) === 0)
    return JSON.stringify({ type: "session_meta", payload: { cwd: pick(["/work/Org", "/work/Two", "/elsewhere"]) } });
  if (provider === "codex")
    return JSON.stringify({
      type: pick(["response_item", "response_item", "event_msg"]),
      timestamp: at(dice),
      payload: {
        type: pick(["message", "message", "reasoning"]),
        role: pick(["user", "assistant", "assistant", "developer"]),
        content: pick([blocks(dice, "input_text"), blocks(dice, "output_text"), "plain roster", null]),
        ...(below(3) === 0 ? { phase: "commentary" } : {}),
      },
    });
  return JSON.stringify({
    kind: pick(["user", "text", "text", "tool"]),
    at: pick([NOW - below(9e8), NOW - below(9e8) + 0.75, -1.5, 1e20, 253402207199999.9, "5", undefined]),
    value: { text: pick(TEXTS) },
  });
}

function world(seed, context) {
  const dice = random(seed);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bs-history-scan-"));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const d = {
    claude: path.join(home, ".claude"),
    codex: path.join(home, ".codex"),
    antigravity: path.join(home, "antigravity"),
    indexDir: path.join(home, "index"),
  };
  const folders = ["/work/Org", "/work-Org", "/work/Two"];
  const uuid = (n) => "c0ffee00-0000-4000-8000-" + String(n).padStart(12, "0");
  const chats = [];
  for (let n = 0; n < 12; n++) {
    const provider = dice.pick(["claude", "claude", "codex", "antigravity"]);
    const id = provider === "antigravity" ? dice.pick(["agent-" + n + "-chat", "bad" + n]) : uuid(n);
    const dir =
      provider === "claude"
        ? path.join(d.claude, "projects", history.slug(dice.pick(folders)))
        : provider === "codex"
          ? dice.pick(history.codexDays(d).slice(0, 2))
          : d.antigravity;
    const name = provider === "codex" ? "rollout-2026-12-12T08-00-00-" + id + ".jsonl" : id + ".jsonl";
    chats.push({ provider, id, file: path.join(dir, name), rest: "" });
  }
  const state = {
    cwd: folders[0],
    projects: folders.slice(1),
    panes: [
      { id: "p1", name: "Ada" },
      { id: "p2", name: "Bo" },
    ],
    sessions: {
      [chats[3].id]: { agent: "Cy", agentId: "gone", cwd: "/work/Two" },
      [chats[4].id]: { agent: "Di", agentId: "p2" },
    },
  };
  const jobs = new Map([
    ["p1", { provider: chats[0].provider, session: { conversation: chats[0].id } }],
    ["p2", { provider: chats[1].provider, session: { conversation: chats[1].id } }],
  ]);
  return { dice, d, folders, chats, state, jobs };
}

function step({ dice, d, folders, chats }) {
  const chat = dice.pick(chats);
  const exists = fs.existsSync(chat.file);
  const op = exists ? dice.pick(["append", "append", "append", "edit", "touch", "delete", "cache"]) : "create";
  if (op === "create") {
    fs.mkdirSync(path.dirname(chat.file), { recursive: true });
    const head =
      chat.provider === "codex"
        ? JSON.stringify({ type: "session_meta", payload: { id: chat.id, cwd: dice.pick([...folders, "/elsewhere", null]) } }) + "\n"
        : "";
    fs.writeFileSync(chat.file, head);
    chat.rest = "";
  }
  if (op === "create" || op === "append") {
    const lines = Array.from({ length: dice.below(6) }, () => record(chat.provider, dice));
    let text = chat.rest + dice.pick(["", "\n"]) + lines.join("\n") + dice.pick(["\n", "\n", ""]);
    chat.rest = "";
    if (dice.below(4) === 0) {
      const cut = dice.below(text.length + 1);
      chat.rest = text.slice(cut);
      text = text.slice(0, cut);
    }
    fs.appendFileSync(chat.file, text);
  }
  if (op === "edit") {
    const stat = fs.statSync(chat.file);
    const text = fs.readFileSync(chat.file, "latin1");
    const at = text.lastIndexOf("roster");
    if (at >= 0) fs.writeFileSync(chat.file, text.slice(0, at) + "ruster" + text.slice(at + 6), "latin1");
    fs.utimesSync(chat.file, stat.atime, stat.mtime);
  }
  if (op === "delete") fs.unlinkSync(chat.file);
  if (op === "cache") {
    fs.mkdirSync(d.indexDir, { recursive: true });
    fs.writeFileSync(path.join(d.indexDir, "history"), dice.pick(["", "BSTALKS2\0\0\0", "BSTALKS3", "BSTALKS3\0\0\0", "BSTALKS3\0\0\0\0\0\0\0\0\0\0\0\0", "junk"]));
  }
  if (fs.existsSync(chat.file) && op !== "edit") {
    const when = new Date(NOW - dice.below(30) * 3600000 - 1800000);
    fs.utimesSync(chat.file, when, when);
  }
}

const plain = (value) => JSON.parse(JSON.stringify(value));
async function both(w, action, args, related, page) {
  const js = { list: history.list, search: history.search, read: history.read }[action];
  const outcome = async (run) => {
    try {
      return { value: plain(await run()) };
    } catch (error) {
      return { error: error.message };
    }
  };
  const javascript = (d) => outcome(() =>
    js(w.state, w.jobs, "p1", ...(action === "list" ? [] : [args]), d, related, page && { seen: new Set(page) }),
  );
  const expected = await javascript({ ...w.d, indexDir: undefined });
  const filtered = await javascript(w.d);
  assert.equal(JSON.stringify(filtered), JSON.stringify(expected), "JavaScript filter " + JSON.stringify({ action, args }));
  const actual = await outcome(async () => {
    const answer = await history.rust(program, action, w.state, w.jobs, "p1", args, w.d, related, page && { seen: new Set(page) });
    assert.notEqual(answer, null, "the Rust history failed");
    return answer;
  });
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), JSON.stringify({ action, args }));
  return expected.value;
}

test("Rust history lists, searches and reads exactly what JavaScript does after any change to the logs", { skip: !program }, async (t) => {
  const failures = [];
  const original = console.error;
  console.error = (...line) => failures.push(line.join(" "));
  t.after(() => {
    console.error = original;
  });
  for (let seed = 1; seed <= 16; seed++) {
    const w = world(seed, t);
    for (let n = 0; n < 20; n++) {
      step(w);
      const listed = await both(w, "list", {});
      const query = w.dice.pick(["roster", "ROSTER wallpaper", "crab", "relay drift", "istanbul", "visible", "数字", "the", "λογοσ", "zzqx"]);
      const args = {
        query,
        ...(w.dice.below(4) === 0 ? { agent: w.dice.pick(["unknown", "Cy", "di", "Ada"]) } : {}),
        ...(w.dice.below(5) === 0 ? { days: 0.5 } : {}),
      };
      const found = await both(w, "search", args);
      const seen = found?.matches?.slice(0, w.dice.below(4)).map(key);
      if (seen?.length) await both(w, "search", args, undefined, seen);
      await both(
        w,
        "search",
        { query: w.dice.pick(["What storage decision did we make about local chats?", "automobile", "keep the roster", "λογος"]), semantic: true },
        { automobile: ["vehicle"] },
      );
      const id = w.dice.pick([...(listed || []).map((c) => c.id), "c0ffee00-0000-4000-8000-999999999999", "bad", 5]);
      const edge = () => w.dice.pick([undefined, -3, 0, 1, 2, 5, 50, 400, 1.5]);
      await both(w, "read", { id, from: edge(), to: edge(), ...(w.dice.below(3) === 0 ? { all: true } : {}) });
    }
  }
  assert.deepEqual(failures, []);
});

test("Rust history sees a same-size edit that keeps the modified time", { skip: !program }, async (t) => {
  const w = world(7, t);
  const file = path.join(w.d.claude, "projects", history.slug("/work/Org"), "c0ffee00-0000-4000-8000-000000000077.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: "user", message: { content: "Share the roster" } }) + "\n");
  const find = async (query) => (await history.rust(program, "search", w.state, w.jobs, "p1", { query }, w.d)).matches.length;
  assert.equal(await find("share"), 1);
  const { mtime } = fs.statSync(file);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Share", "Print"));
  fs.utimesSync(file, mtime, mtime);
  assert.equal(await find("share"), 0);
  assert.equal(await find("print"), 1);
});

test("history falls back to JavaScript when the Rust program fails", async (t) => {
  const w = world(99, t);
  for (let n = 0; n < 10; n++) step(w);
  const original = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = original;
  });
  assert.equal(await history.rust("/usr/bin/false", "list", w.state, w.jobs, "p1", {}, w.d), null);
  await assert.rejects(history.rust("/usr/bin/false", "read", w.state, w.jobs, "p1", { id: 5 }, w.d), /conversation id/);
});
