const test = require("node:test");
const assert = require("node:assert/strict");
const { compare } = require("../scripts/claude-pairs.cjs");

const base = { mode: "native", task: "poem", totalEstimate: 1, ms: 1000, correct: true };
const trial = { ...base, mode: "direct", totalEstimate: 0.01, ms: 100 };
const check = rows => compare(rows, "native", "direct");

test("the worst cost and latency must both pass even when order alternates", () => {
  assert.equal(check([base, trial, trial, base]).passed, true);
  const result = check([base, { ...trial, ms: 101 }, { ...trial, totalEstimate: 0.011 }, base]);
  assert.equal(result.worstCost, 0.011);
  assert.equal(result.worstTime, 0.101);
  assert.equal(result.passed, false);
  assert.equal(check([base, { ...trial, correct: false }]).passed, false);
});

test("incomplete, unpriced and mismatched pairs cannot pass", () => {
  for (const rows of [[], [base], [trial, trial], [base, { ...trial, totalEstimate: null }], [base, { ...trial, task: "other" }]])
    assert.throws(() => check(rows));
});

test("weighted cost and time retain a failing worst pair and reject different models", () => {
 const report=check([base,trial,{...base,totalEstimate:3},{...trial,totalEstimate:0.04}]);
 assert.equal(report.costRatio,0.0125);
 assert.equal(report.timeRatio,0.1);
 assert.equal(report.passed,false);
 assert.throws(()=>check([{...base,model:"one"},{...trial,model:"two"}]),/models/);
});
