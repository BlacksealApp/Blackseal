const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const workspace = require("../core/workspace.cjs"), brain = require("../core/brain.cjs");
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-brain-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test("all providers default to Brain, existing projects and instructions survive", (t) => {
  const root = fixture(t), org = path.join(root, "Org"), project = path.join(root, "Project");
  fs.mkdirSync(org); fs.mkdirSync(project);
  fs.mkdirSync(path.join(org, "Brain"));
  fs.writeFileSync(path.join(org, "Brain/AGENTS.md"), "User instructions");
  const state = { cwd: project, organization: org, vaults: {} };
  workspace.initialize(state, org);
  for (const provider of ["claude", "codex", "shell"])
    assert.equal(workspace.workingDirectory(state, { provider }), fs.realpathSync(path.join(org, "Brain")));
  assert.equal(workspace.workingDirectory(state, { cwd: project }), fs.realpathSync(project));
  assert.equal(fs.readFileSync(path.join(org, "Brain/AGENTS.md"), "utf8"), "User instructions");
  state.panes = [{ id: "a1", name: "Vega" }];
  require("../core/agents.cjs").seedBriefs(state);
  assert.ok(brain.load(state.brainRoot).some((n) => n.name === "Briefs/Vega"));
  const index = brain.tool(state.brainRoot, { action: "list" });
  assert.equal(index.notes.find((n) => n.name === "Briefs/Vega").kind, "fresh-chat brief");
  assert.equal(index.notes.find((n) => n.name === "AGENTS").kind, "instructions");
});
test("existing selected vault migrates without creating instructions in it", (t) => {
  const root = fixture(t), state = { cwd: "project", vaults: { project: root } };
  workspace.initialize(state, root + "/Org");
  assert.equal(state.brainRoot, fs.realpathSync(root));
  assert.deepEqual(fs.readdirSync(root), []);
});
test("shared notes reject stale edits and invalidate cached reads", (t) => {
  const root = fixture(t);
  brain.tool(root, { action: "write", name: "Handoff", text: "first" });
  const first = brain.tool(root, { action: "read", name: "Handoff" });
  brain.tool(root, { action: "write", name: "Handoff", text: "second", rev: first.rev });
  assert.throws(() => brain.tool(root, { action: "write", name: "Handoff", text: "lost edit", rev: first.rev }), /changed/);
  assert.equal(brain.tool(root, { action: "read", name: "Handoff" }).text, "second");
  assert.throws(() => brain.tool(root, { action: "write", name: "../escape", text: "bad" }));
  fs.symlinkSync(path.join(root, "Handoff.md"), path.join(root, "secret.md"));
  assert.throws(() => brain.tool(root, { action: "read", name: "secret" }), /not found/);
});
test("index and fresh-chat brief stay bounded and exclude unrelated note text", (t) => {
  const root = fixture(t);
  brain.write(root, { name: "Handoff", text: "[[Decision]] " + "a".repeat(10000) });
  brain.write(root, { name: "Decision", text: "selected" });
  brain.write(root, { name: "Private", text: "unrelated" });
  const list = brain.tool(root, { action: "list" });
  assert.ok(!JSON.stringify(list).includes("unrelated"));
  const brief = brain.tool(root, { action: "brief" });
  assert.ok(brief.characters <= 3400);
  assert.ok(brief.text.includes("selected"));
  assert.ok(!brief.text.includes("unrelated"));
  const prior = list.revision;
  fs.writeFileSync(path.join(root, "Decision.md"), "changed on disk");
  assert.notEqual(brain.tool(root, { action: "list" }).revision, prior);
});
test("organization control grant expires, single-pane grant stays scoped", () => {
  const all = { scope: "organization", until: 1000 };
  for (const i of ["a0", "a1", "a2", "a3"]) assert.equal(workspace.permits(all, i, 999), true);
  assert.equal(workspace.permits(all, "a1", 1000), false);
  assert.equal(workspace.permits(null, "a1", 0), false);
  assert.equal(workspace.permits({ agent: "a2", until: 1000 }, "a1", 999), false);
  assert.equal(workspace.permits({ agent: "a2", until: 1000 }, "a2", 999), true);
});

test("a missing selected Brain stays selected across saves without creating a substitute", t => {
  const base = fixture(t), org = path.join(base, "Organization"), chosen = path.join(base, "Drive", "Brain");
  fs.mkdirSync(org);
  for (const original of [{ brainRoot: chosen }, { cwd: "project", vaults: { project: chosen } }]) {
    workspace.initialize(original, org);
    const state = JSON.parse(JSON.stringify(original));
    workspace.initialize(state, org);
    assert.equal(state.brainRoot, chosen);
    assert.equal(workspace.folder(state, {}).missing, true);
    assert.throws(() => workspace.workingDirectory(state, { name: "Vega" }), /missing/);
    assert.throws(() => require("../core/agents.cjs").createRole(chosen, "writer"));
    assert.equal(fs.existsSync(chosen), false);
    assert.equal(fs.existsSync(path.join(org, "Brain")), false);
  }
  fs.mkdirSync(chosen, { recursive: true });
  const state = { brainRoot: chosen };
  workspace.initialize(state, org);
  assert.equal(workspace.workingDirectory(state, {}), fs.realpathSync(chosen));
  assert.deepEqual(fs.readdirSync(chosen), []);
});
