const test = require("node:test"),
  assert = require("node:assert/strict");
const { fakeClaude, makeDesk } = require("./fakes.cjs");

async function setup(t) {
  const made = makeDesk(t, fakeClaude);
  made.desk.begin();
  const { ops } = made.desk;
  const { id } = await ops.run("addAgent", { name: "Vega", provider: "claude", model: "opus" });
  const use = (args) => made.desk.docket.tool(id, args);
  return { ...made, ops, id, use };
}

test("the user and agents share one docket, and either can check an item off", async (t) => {
  const { desk, ops, id, use } = await setup(t);
  await ops.run("docketAdd", { text: "  Fix   the toolbar " });
  const mine = use({ action: "add", text: "Write the parser", start: true });
  assert.deepEqual(mine, { id: 2, text: "Write the parser", state: "doing", agent: "Vega" });
  assert.equal(use({ action: "add", text: "fix the toolbar" }).id, 1);
  use({ action: "done", id: 1 });
  await ops.run("docketMark", { id: "2", to: "done" });
  assert.deepEqual(desk.snapshot().docket.map((d) => [d.text, d.state, d.doneBy]), [
    ["Fix the toolbar", "done", id],
    ["Write the parser", "done", null],
  ]);
  const { items, recently_done } = use({ action: "list" });
  assert.equal(items.length, 0);
  assert.deepEqual(recently_done.map((d) => d.done_by).sort(), ["Vega", "the user"]);
  use({ action: "reopen", id: 1 });
  await ops.run("docketClear");
  assert.deepEqual(desk.state.docket.map((d) => [d.id, d.state, "doneAt" in d]), [[1, "open", false]]);
});

test("the docket refuses bad input and survives a restart", async (t) => {
  const { ops, id, use, restart } = await setup(t);
  assert.throws(() => use({ action: "add", text: " " }), /1 to 300/);
  assert.throws(() => use({ action: "done", id: 9 }), /isn't on the docket/);
  assert.throws(() => use({ action: "remove", id: 1 }), /Use action/);
  use({ action: "add", text: "Ship it", start: true });
  await ops.run("removeAgent", { id });
  const again = restart();
  assert.deepEqual(again.state.docket.map((d) => [d.text, d.state, d.who]), [["Ship it", "open", null]]);
  assert.equal(again.docket.add("Next").id, 2);
});

test("an agent reaches the docket through its session token", async (t) => {
  const { desk, id } = await setup(t);
  desk.jobs.set(id, { key: "k" });
  await desk.tools.call({ token: "k", name: "docket", args: { action: "add", text: "From a tool call" } });
  desk.jobs.delete(id);
  assert.equal(desk.state.docket[0].by, id);
});
