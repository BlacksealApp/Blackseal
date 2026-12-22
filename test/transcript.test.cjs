require("../scripts/strip.cjs");
const test = require("node:test"),
  assert = require("node:assert/strict");
const Transcript = require("../ui/js/transcript.js");

const play = (steps, extra) => {
  const t = Transcript.create(extra);
  steps.forEach(([kind, value, at], n) => Transcript.apply(t, kind, value, at ?? 1000 + n));
  return t;
};

test("streamed text grows by delta and a final text replaces it", () => {
  const t = play([
    ["text", { id: "a", delta: "Hel" }],
    ["text", { id: "a", delta: "lo" }],
  ]);
  assert.equal(t.items.length, 1);
  assert.equal(t.items[0].text, "Hello");
  assert.equal(t.items[0].streaming, true);
  Transcript.apply(t, "text", { id: "a", text: "Hello world" });
  assert.equal(t.items.length, 1);
  assert.equal(t.items[0].text, "Hello world");
  assert.equal(t.items[0].streaming, false);
});

test("separate ids make separate items", () => {
  const t = play([
    ["text", { id: "a", delta: "one" }],
    ["text", { id: "b", delta: "two" }],
  ]);
  assert.deepEqual(t.items.map((i) => i.text), ["one", "two"]);
});

test("a user message stays pending until it lands and is removed when handed back", () => {
  const t = play([["user", { key: "k1", text: "hi", pending: true }]]);
  assert.equal(t.items[0].pending, true);
  Transcript.apply(t, "landed", { key: "k1" });
  assert.equal(t.items[0].pending, false);
  Transcript.apply(t, "user", { key: "k2", text: "oops", pending: true });
  assert.equal(Transcript.apply(t, "returned", { keys: ["k2"] }), null);
  assert.deepEqual(t.items.map((i) => i.key), ["k1"]);
  assert.deepEqual(Transcript.apply(t, "landed", { key: "missing" }), []);
});

test("a tool call updates in place, appends output and ignores updates for unknown tools", () => {
  const t = play([
    ["tool", { id: "t1", name: "Bash", label: "ls", status: "running" }],
    ["tool", { id: "t1", append: "file1\n" }],
    ["tool", { id: "t1", append: "file2\n" }],
    ["tool", { id: "t1", status: "done", label: "" }],
    ["tool", { id: "ghost", status: "done" }],
  ]);
  assert.equal(t.items.length, 1);
  const tool = t.items[0];
  assert.equal(tool.status, "done");
  assert.equal(tool.label, "ls");
  assert.equal(tool.output, "file1\nfile2\n");
});

test("tool output keeps only its last 12,000 characters", () => {
  const t = play([
    ["tool", { id: "t1", name: "Bash", status: "running" }],
    ["tool", { id: "t1", append: "a".repeat(10000) }],
    ["tool", { id: "t1", append: "b".repeat(10000) }],
  ]);
  assert.equal(t.items[0].output.length, 12000);
  assert.ok(t.items[0].output.endsWith("b".repeat(10000)));
});

test("thinking accumulates, seals and finishes", () => {
  const t = play([
    ["think", { id: "k", delta: "hmm " }],
    ["think", { id: "k", delta: "ok" }],
    ["think", { id: "k", sealed: true, ms: 1200, done: true }],
  ]);
  assert.equal(t.items[0].text, "hmm ok");
  assert.equal(t.items[0].sealed, true);
  assert.equal(t.items[0].ms, 1200);
  assert.equal(t.items[0].done, true);
});

test("a turn runs from start to done, closes open items and records its length", () => {
  const t = play([
    ["start", {}, 1000],
    ["think", { id: "k", delta: "x" }, 1100],
    ["text", { id: "a", delta: "partial" }, 1200],
    ["tool", { id: "t1", name: "Bash", status: "running" }, 1300],
    ["status", "Compacting"],
    ["done", {}, 4000],
  ]);
  assert.equal(t.busy, false);
  assert.equal(t.status, "");
  assert.equal(t.startedAt, null);
  const by = (k) => t.items.find((i) => i.kind === k);
  assert.equal(by("think").done, true);
  assert.equal(by("think").ms, 2900);
  assert.equal(by("text").streaming, false);
  assert.equal(by("tool").status, "done");
  assert.deepEqual(by("turn"), { kind: "turn", ms: 3000, key: by("turn").key, at: 4000 });
});

test("done after a stop marks tools stopped and adds a note; an error adds an error item", () => {
  const stopped = play([
    ["start", {}, 0],
    ["tool", { id: "t1", name: "Bash", status: "running" }],
    ["done", { stopped: true }, 10],
  ]);
  assert.equal(stopped.items[0].status, "stopped");
  assert.ok(stopped.items.some((i) => i.kind === "note" && i.text === "Stopped"));
  const failed = play([["start", {}, 0], ["done", { error: "Not logged in" }, 5]]);
  assert.ok(failed.items.some((i) => i.kind === "error" && i.text === "Not logged in"));
});

test("start clears the todo list and permission requests are added once and cleared when answered or done", () => {
  const t = play([
    ["todos", [{ text: "a", status: "pending" }]],
    ["ask", { id: "q1", tool: "Bash" }],
    ["ask", { id: "q1", tool: "Bash" }],
    ["ask", { id: "q2", tool: "Edit" }],
  ]);
  assert.equal(t.asks.length, 2);
  Transcript.apply(t, "asked", { id: "q1" });
  assert.deepEqual(t.asks.map((a) => a.id), ["q2"]);
  Transcript.apply(t, "start", {}, 1);
  assert.equal(t.todos, null);
  Transcript.apply(t, "done", {}, 2);
  assert.deepEqual(t.asks, []);
});

test("usage merges, ignoring empty fields; model and status are stored", () => {
  const t = play([
    ["usage", { used: 100, window: 200000, cost: null }],
    ["usage", { cost: 0.5, window: undefined }],
    ["model", "claude-fake"],
    ["status", "Retrying"],
  ]);
  assert.deepEqual(t.usage, { used: 100, window: 200000, cost: 0.5 });
  assert.equal(t.model, "claude-fake");
  assert.equal(t.status, "Retrying");
});

test("an error item clears the status; unknown kinds change nothing", () => {
  const t = play([["status", "Working"], ["error", "Boom"], ["bogus", { x: 1 }]]);
  assert.equal(t.status, "");
  assert.deepEqual(t.items.map((i) => i.kind), ["error"]);
  assert.deepEqual(Transcript.apply(t, "bogus", {}), []);
});

test("items get unique keys and the time they happened", () => {
  const t = play([["note", "one", 5], ["note", "two", 9]]);
  assert.deepEqual(t.items.map((i) => i.at), [5, 9]);
  assert.notEqual(t.items[0].key, t.items[1].key);
});

test("fromEvents rebuilds a transcript and closes anything left open", () => {
  const t = Transcript.fromEvents([
    { kind: "user", value: { text: "hi" }, at: 1 },
    { kind: "think", value: { id: "k", delta: "hm" }, at: 2 },
    { kind: "text", value: { id: "a", delta: "part" }, at: 3 },
  ]);
  assert.equal(t.items[1].done, true);
  assert.equal(t.items[2].streaming, false);
  assert.equal(t.items[2].text, "part");
  assert.equal(t.busy, false);
  const next = Transcript.apply(t, "text", { id: "b", delta: "more" }, 9);
  assert.equal(next[0].key, "n4");
});

test("a saved transcript keeps its open items live, and the saved copy is not shared", () => {
  const saved = { items: [{ kind: "text", id: "a", text: "so far", streaming: true, key: "n1" }], count: 1 };
  const t = Transcript.create(saved);
  Transcript.apply(t, "text", { id: "a", delta: " and more" });
  assert.equal(t.items.length, 1);
  assert.equal(t.items[0].text, "so far and more");
  assert.equal(Object.keys(t).includes("open"), false);
  assert.equal(JSON.stringify(t).includes("open"), false);
});

test("output kept from the end never starts inside an emoji", () => {
  const t = play([["tool", { id: "a", name: "Bash" }], ["tool", { id: "a", append: "😀" + "a".repeat(11999) }]]);
  assert.equal(t.items[0].output, "a".repeat(11999));
});
