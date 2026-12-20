const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os"),
  fs = require("node:fs"),
  path = require("node:path");
const { compare, profile } = require("../scripts/token-bench.cjs");
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "token-bench-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, rows) =>
    fs.writeFileSync(
      path.join(dir, name),
      rows.map((r) => JSON.stringify(r)).join("\n"),
    );
  const run = (pairs) => {
    write("private.json", [pairs]);
    return compare(path.join(dir, "private.json"));
  };
  return { dir, write, run };
}
function request(id, reads = 10, output = 2, model = "private-model") {
  return {
    type: "assistant",
    message: {
      id,
      model,
      usage: {
        input_tokens: 1,
        cache_creation_input_tokens: 3,
        cache_read_input_tokens: reads,
        output_tokens: output,
      },
      content: [{ type: "tool_use", id, name: "Bash", input: "secret" }],
    },
  };
}
test("profile counts unique requests, separates worker turns and exports only metrics", async (t) => {
  const { dir, write } = fixture(t);
  const result = (id) => ({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: id, content: "secret" }],
    },
  });
  write("secret.jsonl", [
    {
      type: "user",
      message: { content: "[Blackseal task · delegated by secret]" },
    },
    request("private", 160000),
    request("private", 160000, 4),
    result("a"),
    result("b"),
    { type: "user", message: { content: "next" } },
    ...Array.from({ length: 19 }, (_, i) => request(String(i))),
  ]);
  const r = await profile(dir);
  assert.equal(r.longCoding.requests, 20);
  assert.equal(r.longCoding.above160k, 1);
  assert.equal(r.longCoding.repeatedBytes, 6);
  assert.equal(r.shortWorkerOnly.processed, 160008);
  assert.equal(r.shortWorkerOnly.fresh, 8);
  assert.doesNotMatch(JSON.stringify(r), /private|secret/);
});
test("paired reports separate workflows, preserve regressions and include review", async (t) => {
  const { run, write } = fixture(t);
  function side(name, reads) {
    write(name, [
      request(name + "1", reads),
      request(name + "2", reads),
      request(name + "3", reads),
    ]);
    return {
      passed: true,
      caller: [{ file: name, last: 1 }],
      worker: [{ file: name, first: 2, last: 2 }],
      review: [{ file: name, first: 3 }],
    };
  }
  const pair = {
    workload: "shortDelegation",
    baseline: side("privateA", 14),
    candidate: side("privateB", 4),
  };
  const long = {
    workload: "longCoding",
    baseline: { passed: true, session: ["C"] },
    candidate: { passed: true, session: ["D"] },
  };
  side("C", 4);
  side("D", 14);
  const r = await run([pair, long]);
  assert.equal(r.shortDelegation.baseline, 60);
  assert.equal(r.shortDelegation.reductionPct, 50);
  assert.equal(r.shortDelegation.freshReductionPct, 0);
  assert.equal(r.longCoding.worstPct, -100);
  assert.doesNotMatch(JSON.stringify(r), /private|secret/);
  await assert.rejects(run([pair, pair]), /reused/);
  delete pair.candidate.review;
  await assert.rejects(run([pair]), /role/);
});
test("incomplete usage, mismatched models and failed checks cannot claim savings", async (t) => {
  const { run, write } = fixture(t);
  const pair = {
    workload: "longCoding",
    baseline: { passed: true, session: ["a"] },
    candidate: { passed: true, session: ["b"] },
  };
  write("a", [request("a")]);
  write("b", [request("b", null)]);
  await assert.rejects(run([pair]), /Incomplete/);
  write("b", [request("b", 1, 1, "other")]);
  await assert.rejects(run([pair]), /mismatch/);
  pair.candidate.passed = false;
  await assert.rejects(run([pair]), /acceptance/);
});

test("both exercises have deterministic prompts and reject incorrect totals and broken code", (t) => {
  const exercise = require("../scripts/token-fixture.cjs").fixture;
  const { dir } = fixture(t);
  for (const workload of ["longCoding", "shortDelegation"]) {
    const root = path.join(dir, workload);
    const prompts = exercise("setup", root, workload).split("\n\n");
    assert.equal(prompts.length, workload === "longCoding" ? 12 : 1);
    assert.throws(() => exercise("check", root, workload), /ENOENT/);
    for (let i = 1; i <= prompts.length; i++) {
      const data = JSON.parse(
        fs.readFileSync(path.join(root, "day-" + i + ".json")),
      );
      let total = 0;
      for (const row of data) if (!row.void) total += row.amount;
      fs.writeFileSync(path.join(root, "total-" + i + ".json"), String(total));
    }
    assert.throws(() => exercise("check", root, workload), /23 !== 4/);
    const file = path.join(root, "summary.cjs");
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, "utf8")
        .replace("row.amount", "(row.void ? 0 : row.amount)"),
    );
    delete require.cache[require.resolve(file)];
    assert.equal(exercise("check", root, workload), "PASS");
    fs.writeFileSync(path.join(root, "total-1.json"), "0");
    assert.throws(
      () => exercise("check", root, workload),
      assert.AssertionError,
    );
  }
});

test("tool reports count one follow-up for parallel calls and isolate image reads", async (t) => {
  const { dir, write } = fixture(t);
  const first = request("start");
  first.message.content.push(
    { type: "tool_use", name: "Read", id: "read" },
    { type: "tool_use", name: "private-name", id: "custom" },
  );
  const results = {
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "start", content: "abc" },
        {
          type: "tool_result",
          tool_use_id: "read",
          content: [{ type: "image", data: "private-image" }],
        },
      ],
    },
  };
  write("example.jsonl", [
    first,
    first,
    results,
    results,
    ...Array.from({ length: 19 }, (_, i) => request(String(i))),
  ]);
  const { tools } = (await profile(dir)).longCoding;
  assert.equal(tools.calls, 22);
  assert.equal(tools.followUps, 1);
  assert.equal(tools.followUpTokens, 16);
  assert.equal(tools.multiCallRequests, 1);
  assert.equal(tools.byTool.ReadWithImage.calls, 1);
  assert.equal(tools.byTool.Bash.bytes, 3);
  assert.equal(tools.byTool.other.calls, 1);
  assert.doesNotMatch(JSON.stringify(tools), /private/);
});
