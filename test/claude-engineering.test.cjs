const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { check, setup, meter } = require("../scripts/claude-engineering.cjs");

test("engineering quality gate requires a real fix, unchanged inputs and a regression that fails on old code", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engineering-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "case");
  setup(folder);
  assert.equal(check(folder), false);
  const implementation = path.join(folder, "covered.cjs");
  const fixed =
    "module.exports=spans=>{let n=0,x=-Infinity;for(let [a,b] of [...spans].sort((a,b)=>a[0]-b[0])){n+=Math.max(0,b-Math.max(a,x));x=Math.max(x,b)}return n}";
  fs.writeFileSync(implementation, fixed);
  fs.appendFileSync(
    path.join(folder, "covered.test.cjs"),
    'test("empty",()=>assert.equal(covered([]),0));\n',
  );
  assert.equal(check(folder), false);
  fs.appendFileSync(
    path.join(folder, "covered.test.cjs"),
    'test("nested",()=>assert.equal(covered([[0,4],[1,2]]),4));\n',
  );
  assert.equal(check(folder), true);
  fs.writeFileSync(implementation, fixed.replace("[...spans]", "spans"));
  assert.equal(check(folder), false);
});

const model = "claude-sonnet-5-5";
function stream(m, role, amount, name = model) {
  const stdout = new PassThrough();
  m.watch({ stdout }, role);
  const event = {
    type: "assistant",
    message: {
      id: role,
      model: name,
      content: [{ type: "tool_use", name: "Bash", id: role }],
    },
  };
  const result = {
    type: "result",
    total_cost_usd: amount,
    modelUsage: {
      [name]: {
        inputTokens: 1,
        cacheCreationInputTokens: 2,
        cacheReadInputTokens: 3,
        outputTokens: 4,
      },
    },
  };
  stdout.end(
    [event, event, result].map((e) => JSON.stringify(e) + "\n").join(""),
  );
}
test("all worker costs count and incomplete or mixed-model deliveries fail", () => {
  const m = meter();
  stream(m, "parent", 0.25);
  assert.equal(m.stats("blackseal").complete, false);
  stream(m, "worker", 0.125);
  assert.equal(m.stats("blackseal").complete, false);
  m.returned();
  const stats = m.stats("blackseal");
  assert.equal(stats.complete, true);
  assert.equal(stats.totalEstimate, 0.375);
  assert.equal(stats.calls, 2);
  assert.equal(stats.requests, 2);
  assert.deepEqual(stats.counters, {
    input: 2,
    writes: 4,
    reads: 6,
    output: 8,
  });
  const mixed = meter();
  stream(mixed, "worker", 0.25, "claude-haiku-5-5");
  stream(mixed, "parent", 0.25);
  mixed.returned();
  assert.equal(mixed.stats("blackseal").complete, false);
});

test("separate worker processes are billed individually even when the role repeats", () => {
  const m = meter();
  stream(m, "parent", 0.125);
  stream(m, "worker", 0.25);
  stream(m, "worker", 0.5);
  m.returned();
  assert.equal(m.stats("blackseal").totalEstimate, 0.875);
});

test("solo comparisons require one caller and no secondary model", () => {
  const m = meter();
  stream(m, "parent", 1);
  assert.ok(m.stats("blackseal-solo").complete);
  stream(m, "worker", 2);
  assert.equal(m.stats("blackseal-solo").complete, false);
  assert.equal(m.stats("solo").complete, false);
});
