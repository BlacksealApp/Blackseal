const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "blackseal-comparison-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("all tasks need the complete deliverable and unchanged inputs", async (t) => {
  const { tasks, grade } = await import("../scripts/bench/tasks.mjs");
  const dir = scratch(t);
  for (const [task, spec] of Object.entries(tasks)) {
    const root = join(dir, task);
    for (const [file, source] of Object.entries(spec.files)) {
      const path = join(root, file);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, source);
    }
    assert.equal(grade(root, task, true), "pass");
    assert.notEqual(grade(root, task), "pass");
    for (const [file, value] of Object.entries(spec.expected)) writeFileSync(join(root, file), JSON.stringify(value));
    for (const [file, value] of Object.entries(spec.expected)) {
      writeFileSync(join(root, file), "{");
      assert.equal(grade(root, task), "Invalid JSON");
      writeFileSync(join(root, file), JSON.stringify(value));
    }
    assert.equal(grade(root, task), "pass");
    assert.notEqual(grade(root, task, true), "pass");
    writeFileSync(join(root, "extra"), "bad");
    assert.notEqual(grade(root, task), "pass");
  }
});

test("plausible wrong answers fail for each task", async (t) => {
  const { grade, tasks } = await import("../scripts/bench/tasks.mjs");
  const { prepare } = await import("../scripts/bench/run.mjs");
  const dir = scratch(t);
  for (const key of Object.keys(tasks)) {
    const root = join(dir, key);
    prepare(root, key);
    const wrong = structuredClone(tasks[key].expected);
    if (key === "trace") wrong["answer.json"].tests.push("test/window.test.js");
    if (key === "rollout") wrong["config/east.json"].sync.percent = 50;
    if (key === "audit") wrong["answer.json"].microUSD = 4080;
    for (const [file, value] of Object.entries(wrong)) writeFileSync(join(root, file), JSON.stringify(value));
    assert.match(grade(root, key), /^Incorrect/);
  }
});

test("rotates first position across repetitions and rejects invalid input", async () => {
  const { schedule, metrics } = await import("../scripts/bench/score.mjs");
  const plan = schedule(3);
  assert.equal(new Set(plan.map((p) => p.id)).size, 27);
  assert.deepEqual(
    schedule(3, "audit")
      .filter((_, i) => i % 3 === 0)
      .map((x) => x.arm),
    ["solo", "native", "blackseal"],
  );
  assert.throws(() => schedule(-1));
  assert.throws(() => schedule(1, "../"));
  for (const line of ["1 0 0 -2 0 0 0", "1 0 0 1 0.5 0 0", "2 0 0 1", "0 0 0 1 0 0 0"])
    assert.throws(() => metrics(line));
});

test("spend and elapsed time include failures, unknown costs stay unknown", async () => {
  const { summary, metrics } = await import("../scripts/bench/score.mjs");
  const pass = { ...metrics("3 0 1 0.5 100 20 10"), result: "pass", seconds: 40 };
  const fail = { ...metrics("2 1 0 0.25 60 0 5"), result: "timeout", seconds: 20 };
  const s = summary([pass, fail]);
  assert.equal(s.costPerPass, 0.75);
  assert.equal(s.secondsPerPass, 60);
  assert.equal(s.throughput, 60);
  assert.equal(s.fresh, 160);
  assert.equal(summary([fail]).costPerPass, null);
  assert.equal(summary([fail]).throughput, 0);
  const partial = summary([pass, { ...fail, ...metrics("2 1 0 ? ? ? ?") }]);
  assert.equal(partial.costPerPass, null);
  assert.equal(partial.fresh, null);
});

test("pause and resume a matched set, preserve failures and withhold invalid comparisons", async (t) => {
  const { run } = await import("../scripts/bench/run.mjs");
  const { report, schedule } = await import("../scripts/bench/score.mjs");
  const dir = join(scratch(t), "run");
  const answers = ["official", "blackseal", "model and budget", "synthetic", "300", "q"];
  const ask = async (q) => {
    if (q.startsWith("Enter when finished")) {
      const trial = answers.shift();
      if (trial === "timeout") return "f";
      writeFileSync(
        join(dir, "1-audit-" + trial, "answer.json"),
        JSON.stringify({
          microUSD: 4520,
          output: 100,
          cached: 520,
          uncached: 700,
          ids: ["r1", "r2", "r3", "r6"],
        }),
      );
      return "";
    }
    assert.ok(answers.length);
    return answers.shift();
  };
  const play = () => run(dir, 1, "audit", ask, () => {});
  const read = () => readFileSync(join(dir, "report.md"), "utf8");
  await play();
  assert.match(read(), /incomplete schedule/);
  answers.push("", "solo", "1 0 0 0.02 1 2 3", "", "native", "2 0 0 0.04 3 2 1", "", "timeout", "2 0 0 ? ? ? ?");
  await play();
  assert.equal(answers.length, 0);
  assert.match(read(), /solo \| 1\/1/);
  assert.match(read(), /blackseal \| 0\/1 \| —/);
  const original = read();
  await play();
  assert.equal(read(), original);
  const plan = schedule(1, "audit");
  assert.match(
    report(
      {},
      plan,
      plan.map((r) => ({ ...r, agents: 1 })),
    ),
    /wrong baseline/,
  );
});

test("report shows losses as well as savings and suppresses misleading deltas", async () => {
  const { schedule, report } = await import("../scripts/bench/score.mjs");
  const plan = schedule(1, "trace");
  const rows = plan.map((r) => ({
    ...r,
    agents: r.arm === "solo" ? 1 : 2,
    result: "pass",
    usd: r.arm === "blackseal" ? 1 : 2,
    seconds: r.arm === "blackseal" ? 30 : 20,
  }));
  const output = () => report({}, plan, rows);
  assert.match(output(), /vs solo · USD\/pass -50.0% · Seconds\/pass \+50.0%/);
  rows.find((r) => r.arm === "solo").usd = null;
  assert.match(output(), /vs solo · USD\/pass —/);
  rows.find((r) => r.arm === "native").result = "Timed out";
  assert.match(output(), /vs native · No shared pass/);
  rows.find((r) => r.arm === "native").result = "Interrupted";
  assert.match(output(), /Comparison withheld/);
});
