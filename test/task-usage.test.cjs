const test = require("node:test");
const assert = require("node:assert/strict");
const { begin, record } = require("../core/task-usage.cjs");

test("retries share counters, replayed requests and tool results count once", () => {
  const state = { docket: [{ id: 3, who: "a", state: "doing" }] };
  const task = begin(state, "a", "one", false);
  const session = { turn: { task } };
  const report = (id, output) => record(session, "usage", { request: { id, uncached: 6, cached: 9, output } });
  report(1, 2);
  report(1, 5);
  report(2, 3);
  report(1, 2);
  record(session, "tool", { id: "x", label: "secret" });
  for (let i = 0; i < 2; i++) record(session, "tool", { id: "x", output: "secret", bytes: 6, lines: 1 });
  session.turn = { task: begin(state, "a", "one", true) };
  report(3, 2);
  assert.deepEqual(state.taskUsage, [{
    id: "one", agent: "a", background: false, at: task.at, docket: 3,
    requests: 3, uncached: 18, cached: 27, output: 10, calls: 1, measured: 1, bytes: 6, lines: 1,
  }]);
});

test("concurrent agents and wakes stay separate with missing cache data", () => {
  const state = {};
  const a = begin(state, "a", "one", false);
  const b = begin(state, "b", "two", true);
  const first = { turn: { task: a } };
  record(first, "usage", { request: { id: 1, output: 3 } });
  record({ turn: { task: b } }, "usage", { request: { id: 1, cached: 0, uncached: 4, output: 2 } });
  record(first, "usage", { request: { id: 2, cached: 9, uncached: 3, output: 2 } });
  assert.deepEqual([a.cached, a.uncached, a.output, b.cached, b.uncached, b.background], [null, null, 5, 0, 4, true]);
});

test("delegation, nested work, retry and review link to one request without merging counters", () => {
  const state = { docket: [{ id: 8, state: "doing", who: "lead" }] };
  const primary = begin(state, "lead", "request", false);
  const worker = begin(state, "worker", "edit", true, primary.id);
  const nested = begin(state, "helper", "check", true, worker.id);
  const result = begin(state, "lead", "review", true, primary.id);
  assert.equal(begin(state, "worker", worker.id, true), worker);
  assert.equal(state.taskUsage.length, 4);
  for (const r of [worker, nested, result]) {
    assert.equal(r.rootId, primary.id);
    assert.equal(r.docket, 8);
  }
});
