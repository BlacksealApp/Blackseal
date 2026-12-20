const test = require("node:test");
const assert = require("node:assert/strict");
const { totals } = require("../scripts/provider-engineering.cjs");

test("usage includes every worker and leaves missing counters unknown", () => {
  const row = { requests: 2, calls: 1, cached: 25, uncached: 10, output: 7 };
  assert.deepEqual(totals([row, row]), {
    requests: 4,
    calls: 2,
    cached: 50,
    uncached: 20,
    output: 14,
    tokens: 84,
  });
  assert.equal(totals([row, { ...row, cached: null }]).tokens, null);
  assert.equal(totals([]).tokens, null);
});

test("worker evidence includes only final test counts from this turn", () => {
  const summary = require("../core/test-summary.cjs");
  const tool = {
    kind: "tool",
    status: "done",
    testSummary: summary("# tests 4\n# pass 4\n# fail 0", 0),
  };
  assert.equal(
    summary.report([tool, { kind: "text" }]),
    "Last tool reported 4/4 tests passed (exit 0).",
  );
  for (const next of [
    { kind: "user" },
    { kind: "tool" },
    { ...tool, status: "error" },
    { ...tool, testSummary: "tests 1 · private text" },
    { ...tool, testSummary: "tests 2 · pass 1 · fail 1 · exit 1" },
  ])
    assert.equal(summary.report([tool, next]), "");
});

test("Codex wait results need an actual completed recipient", () => {
  const { nativeWorker } = require("../scripts/provider-engineering.cjs");
  const item = {
    type: "collab_tool_call",
    tool: "wait",
    status: "completed",
    receiver_thread_ids: ["worker"],
  };
  const call = (status) =>
    nativeWorker({
      type: "item.completed",
      item: { ...item, agents_states: { worker: { status } } },
    });
  assert.equal(call("running"), false);
  assert.equal(call("failed"), false);
  assert.equal(call("completed"), true);
  assert.equal(nativeWorker({ type: "item.completed", item }), false);
});

test("reports separate models, reject failed runs and never price missing counters", () => {
  const { report } = require("../scripts/provider-report.cjs");
  const row = {
    mode: "solo",
    provider: "codex",
    task: "code",
    model: "m",
    ms: 1000,
    correct: true,
    delegated: false,
    tokens: 100,
  };
  const app = { ...row, mode: "blackseal-solo", ms: 100, tokens: 25 };
  const [group, other] = report([row, app, { ...app, model: "another" }]);
  assert.equal(group.timeReduction, 90);
  assert.equal(group.tokenReduction, 75);
  assert.equal(group.costReduction, null);
  assert.equal(group.passed, false);
  assert.equal(other.timeReduction, null);
  const pair = [
    { ...row, totalEstimate: 1 },
    { ...app, totalEstimate: 0.01 },
  ];
  assert.equal(report(pair)[0].passed, true);
  assert.equal(report([...pair, { ...app, correct: false }])[0].passed, false);
});
