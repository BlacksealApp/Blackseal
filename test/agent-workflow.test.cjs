const test = require("node:test");
const assert = require("node:assert/strict");
const { fakeClaude, makeDesk } = require("./fakes.cjs");
const agents = require("../core/agents.cjs");
const brain = require("../core/brain.cjs");

async function setup(t) {
  const { desk } = makeDesk(t, fakeClaude);
  desk.begin();
  const { id } = await desk.ops.run("addAgent", { name: "Vega", provider: "claude", model: "opus" });
  return { desk, id };
}

test("new briefs and roles share the plan-first workflow once per prompt", async (t) => {
  const { desk, id } = await setup(t);
  const root = desk.state.brainRoot;
  const brief = brain.tool(root, { action: "brief", name: "Briefs/Vega" });
  assert.match(brief.text, /Docket only after making a plan/);
  assert.match(brief.text, /Always reply in chat/);
  assert.match(brief.text, /only finished files for review to Inbox/);
  assert.match(brief.text, /Reuse unchanged excerpts/);
  for (const phrase of ["literal", "conversations search", "semantic=true", "returned cursor"]) {
    assert.ok(brief.text.includes(phrase));
    assert.equal(agents.instructions({ ...desk.state, usagePilot: true }, desk.agent(id)).split(phrase).length, 2);
  }
  assert.match(agents.instructions({ ...desk.state, usagePilot: false }, desk.agent(id)), /semantic=true/);
  agents.createRole(root, "custom");
  for (const role of ["frontend", "custom"])
    assert.ok(brain.tool(root, { action: "read", name: "Roles/" + role }).text.includes(agents.WORKFLOW));
  for (const roles of [[], ["frontend", "custom"]]) {
    const prompt = agents.instructions(desk.state, { ...desk.agent(id), roles });
    assert.equal(prompt.split(agents.WORKFLOW).length, 2);
    assert.equal(prompt.split("Reuse unchanged excerpts").length, 2);
    assert.doesNotMatch(prompt, /the code tool/);
    assert.match(agents.instructions({ ...desk.state, usagePilot: true }, { ...desk.agent(id), roles }), /the code tool/);
  }
});

test("Inbox requires files and does not mirror the delivery into chat", async (t) => {
  const { desk, id } = await setup(t);
  desk.jobs.set(id, { key: "k", cwd: __dirname });
  try {
    const send = (files) => desk.tools.call({
      token: "k", name: "team", args: { action: "send", to: "@user", message: "Ready for review", files },
    });
    const before = desk.state.mail.length;
    await assert.rejects(send(), /Reply in chat/);
    await assert.rejects(send([]), /Reply in chat/);
    assert.equal(desk.state.mail.length, before);
    const result = await send([__filename]);
    assert.equal(desk.state.mail.length, before + 1);
    const delivery = desk.state.mail[0];
    assert.equal(delivery.id, result.id);
    assert.deepEqual(delivery.files, [__filename]);
    assert.equal(delivery.noticeChat, undefined);
  } finally {
    desk.jobs.delete(id);
  }
});

test("small tasks stay local and parallel assignments require a review", () => {
  for (const provider of ["claude", "codex", "antigravity"]) {
    const text = agents.instructions({}, { name: "Vega", provider });
    assert.match(text, /Handle small tasks yourself unless asked to delegate/);
    assert.match(text, /independent parallel work/);
    assert.match(text, /rerun checks for gaps or changes/);
  }
});
