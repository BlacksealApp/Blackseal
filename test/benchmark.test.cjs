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

test("swarm evidence requires distinct workers, positive overlap and matched sizes", async () => {
  const { schedule, overlap, workerTimes, report } = await import("../scripts/bench/score.mjs");
  assert.equal(schedule(4, "all", true).length, 48);
  const windows = workerTimes("a:0-500 b:200-700 c:300-900", 1);
  assert.equal(overlap(windows), 500);
  assert.equal(overlap(workerTimes("a:0-300 b:300-500", 1)), 0);
  assert.equal(workerTimes("?", 1), null);
  for (const line of ["a:0-500 a:100-300", "a:1-900 b:20-1001", "a:0-100 b:8-8", "a:0-100", "0:1-100 b"])
    assert.throws(() => workerTimes(line, 1));
  const plan = schedule(1, "trace", true);
  const rows = plan.map((r) => ({
    ...r,
    agents: r.arm === "solo" ? 1 : 4,
    result: "pass",
    workers: windows,
    seconds: 1,
    usd: null,
  }));
  const output = () => report({ swarm: true }, plan, rows);
  assert.match(output(), /swarm vs native · USD\/pass —/);
  assert.match(output(), /1-trace-swarm \| pass \| 1.00 \| 4 \| — \| 500/);
  const swarm = rows.find((r) => r.arm === "swarm");
  swarm.workers = windows.slice(0, 2);
  assert.match(output(), /inconsistent concurrent/);
  swarm.agents = 3;
  assert.match(output(), /unequal swarm sizes/);
  swarm.workers = null;
  assert.match(output(), /Comparison withheld/);
});

test("optional swarm runs resume with both teams' intervals and preserve unknown usage", async (t) => {
  const { run } = await import("../scripts/bench/run.mjs");
  const { tasks } = await import("../scripts/bench/tasks.mjs");
  const dir = join(scratch(t), "swarm");
  const answers = ["official", "blackseal", "model", "unknown", "300", "q"];
  const ask = async (q) => {
    if (q.startsWith("Enter when finished")) {
      const trial = answers.shift();
      for (const [file, expected] of Object.entries(tasks.rollout.expected))
        writeFileSync(join(dir, "1-rollout-" + trial, file), JSON.stringify(expected));
      await new Promise((resolve) => setTimeout(resolve, 20));
      return "";
    }
    assert.ok(answers.length, q);
    return answers.shift();
  };
  await run(dir, 1, "rollout", ask, () => {}, true);
  answers.push(
    "",
    "solo",
    "1 0 0 ? ? ? ?",
    "",
    "native",
    "3 0 0 ? ? ? ?",
    "a:0-4 b:2-6",
    "",
    "blackseal",
    "1 0 0 ? ? ? ?",
    "",
    "swarm",
    "3 0 0 ? ? ? ?",
    "a:0-4 b:2-6",
  );
  await run(dir, 1, "rollout", ask, () => {});
  assert.equal(answers.length, 0);
  const report = readFileSync(join(dir, "report.md"), "utf8");
  assert.match(report, /Recorded 4 of 4/);
  assert.match(report, /swarm vs native · USD\/pass —/);
  assert.doesNotMatch(report, /Comparison withheld/);
});

test("history probe selects the linked hit behind newer matches and rejects leaks and incorrect reads", async (t) => {
  const { fixture, lookup } = await import("../scripts/bench/search.mjs");
  const { tasks } = fixture(scratch(t));
  const task = tasks[1];
  const { root, latest, noise, target, n, question, answer } = task;
  const hit = { id: target, n, snippet: question, thread: { root } };
  const unrelated = noise.map((id) => ({ id, n, snippet: question }));
  const excerpt = {
    id: target,
    thread: { root },
    messages: [
      { n, speaker: "user", text: question },
      { n: n + 1, speaker: "Vesper", text: answer },
    ],
  };
  const calls = [];
  const call = async (ask) => {
    calls.push(ask);
    if (ask.action === "read") return JSON.stringify(excerpt);
    return JSON.stringify({ matches: ask.id ? [hit] : [...unrelated, hit] });
  };
  const broad = await lookup(call, task, false);
  const scoped = await lookup(call, task, true);
  assert.ok(broad.searchBytes > scoped.searchBytes);
  assert.equal(broad.readBytes, scoped.readBytes);
  assert.deepEqual(
    calls.map((ask) => ask.id),
    ["", target, latest, target],
  );
  assert.deepEqual(calls[1], { action: "read", id: target, from: n, to: n + 1, all: false });
  assert.deepEqual(calls[1], calls[3]);
  await assert.rejects(
    lookup(() => call({ id: "" }), task, true),
    assert.AssertionError,
  );
  hit.n++;
  await assert.rejects(lookup(call, task, true), assert.AssertionError);
  hit.n--;
  excerpt.messages[1].text = "Superseded decision";
  await assert.rejects(lookup(call, task, false), assert.AssertionError);
});
