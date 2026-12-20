const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const { fakeClaude, makeDesk, until, install } = require("./fakes.cjs");

async function setup(t) {
  const made = makeDesk(t, fakeClaude);
  made.desk.begin();
  return { ...made, ops: made.desk.ops };
}
const add = async (ops, extra = {}) =>
  (await ops.run("addAgent", { name: "Vega", provider: "claude", model: "opus", ...extra })).id;
const snapshot = (desk, id) => JSON.stringify(desk.agent(id));

test("a bad provider change leaves the agent exactly as it was", async (t) => {
  const { desk, ops } = await setup(t);
  const id = await add(ops, { effort: "high" });
  const before = snapshot(desk, id);
  const bad = [
    { provider: "command", command: "" },
    { provider: "command", command: "x".repeat(501) },
    { provider: "nonsense" },
    { provider: "claude", model: "has spaces" },
    { provider: "local", url: "http://127.0.0.1:8080/v1", model: "m" },
    { provider: "local", url: "ftp://127.0.0.1", model: "m" },
    { provider: "openrouter", harness: "codex", model: "" },
  ];
  for (const change of bad) {
    await assert.rejects(ops.run("configure", { id, ...change }), (e) => e instanceof Error, JSON.stringify(change));
    assert.equal(snapshot(desk, id), before, JSON.stringify(change));
  }
});

test("a good provider change applies whole, and stale endpoint and command fields go", async (t) => {
  const { desk, ops } = await setup(t);
  const id = await add(ops);
  await ops.run("configure", { id, provider: "command", command: "echo hi" });
  assert.equal(desk.agent(id).provider, "command");
  assert.equal(desk.agent(id).command, "echo hi");
  await ops.run("configure", { id, provider: "shell" });
  assert.equal(desk.agent(id).provider, "shell");
  assert.equal(desk.agent(id).command, undefined);
  assert.equal(desk.agent(id).endpoint, undefined);
  await ops.run("configure", { id, provider: "local", url: "http://127.0.0.1:8080", model: "tiny", harness: "claude" });
  assert.deepEqual(desk.agent(id).endpoint, { kind: "local", preset: "other", url: "http://127.0.0.1:8080" });
  assert.equal(desk.agent(id).provider, "claude");
});

test("a running agent keeps its provider when a change is refused", async (t) => {
  const { desk, events, ops } = await setup(t);
  const id = await add(ops);
  await ops.run("send", { id, text: "slow work" });
  const before = snapshot(desk, id);
  await assert.rejects(ops.run("configure", { id, provider: "shell" }), /Stop Vega before changing its provider/);
  assert.equal(snapshot(desk, id), before);
  await until(() => events.some((e) => e.event === "finished"));
});

test("a model change that fails validation keeps the old model and effort", async (t) => {
  const { desk, ops } = await setup(t);
  const id = await add(ops, { effort: "low" });
  await assert.rejects(ops.run("model", { id, model: "bad model!", effort: "high" }), /valid model/);
  assert.equal(desk.agent(id).model, "opus");
  assert.equal(desk.agent(id).effort, "low");
  await ops.run("model", { id, model: "sonnet", effort: "high" });
  assert.equal(desk.agent(id).model, "sonnet");
  assert.equal(desk.agent(id).effort, "high");
});

test("adding an agent with bad settings adds nothing", async (t) => {
  const { desk, ops } = await setup(t);
  await assert.rejects(ops.run("addAgent", { name: "Vega", provider: "command" }), /command/);
  await assert.rejects(ops.run("addAgent", { name: "all", provider: "claude" }), /reserved/);
  assert.equal(desk.state.panes.length, 0);
});

test("unknown operations and non-object arguments are refused", async (t) => {
  const { ops } = await setup(t);
  await assert.rejects(ops.run("nope", {}), /Unknown operation/);
  await assert.rejects(ops.run("constructor", {}), /Unknown operation/);
  await assert.doesNotReject(ops.run("snapshot", null));
});

test("a deleted note can be undone, and the undo refuses to overwrite or escape", async (t) => {
  const { desk, ops } = await setup(t);
  const root = desk.state.brainRoot;
  await ops.run("saveNote", { name: "Idea", text: "first draft" });
  const file = path.join(root, "Notes", "Idea.md");
  assert.equal(fs.readFileSync(file, "utf8"), "first draft");
  const note = (await ops.run("notes")).find((n) => n.name === "Notes/Idea");

  await assert.rejects(ops.run("removeNote", { name: "Notes/Idea", rev: "stale" }), /changed on disk/);
  assert.ok(fs.existsSync(file));
  await assert.rejects(ops.run("removeNote", { name: "Notes/Missing", rev: "x" }), /already gone/);

  const { undo, name } = await ops.run("removeNote", { name: "Notes/Idea", rev: note.rev });
  assert.equal(name, "Notes/Idea");
  assert.equal(fs.existsSync(file), false);
  assert.ok(undo.startsWith(path.join(root, ".trash") + path.sep));
  assert.equal(fs.readFileSync(undo, "utf8"), "first draft");
  assert.equal((await ops.run("notes")).some((n) => n.name === "Notes/Idea"), false);

  const restored = await ops.run("restoreNote", { undo, name });
  assert.ok(restored.some((n) => n.name === "Notes/Idea"));
  assert.equal(fs.readFileSync(file, "utf8"), "first draft");
  assert.equal(fs.existsSync(undo), false);

  const again = await ops.run("removeNote", { name: "Notes/Idea", rev: restored.find((n) => n.name === "Notes/Idea").rev });
  fs.writeFileSync(file, "a new note with the same name");
  await assert.rejects(ops.run("restoreNote", { undo: again.undo, name }), /exists again/);
  assert.equal(fs.readFileSync(file, "utf8"), "a new note with the same name");
  assert.ok(fs.existsSync(again.undo));
});

test("restoring cannot reach outside the trash or the Brain", async (t) => {
  const { desk, ops, home } = await setup(t);
  const outside = path.join(home, "outside.md");
  fs.writeFileSync(outside, "x");
  await assert.rejects(ops.run("restoreNote", { undo: outside, name: "Notes/Out" }), /can't be restored/);
  fs.mkdirSync(path.join(desk.state.brainRoot, ".trash"), { recursive: true });
  const kept = path.join(desk.state.brainRoot, ".trash", "1-a.md");
  fs.writeFileSync(kept, "x");
  await assert.rejects(ops.run("restoreNote", { undo: kept, name: "../../escape" }), /can't be restored/);
  assert.ok(fs.existsSync(kept));
  assert.ok(!fs.existsSync(path.join(home, "escape.md")));
});

test("model and effort updates preserve harness and endpoint in either order", async (t) => {
  const { desk } = makeDesk(t, home => {
    fakeClaude(home);
    install(home, "codex", "#!/bin/sh\nexit 1\n");
  });
  desk.begin();
  const { ops } = desk;
  const id = await add(ops);
  for (const harness of ["claude", "codex"]) {
    for (const endpoint of [
      { kind: "local", url: "http://127.0.0.1:11434", preset: "ollama", serve: "ollama serve" },
      { kind: "openrouter" },
    ]) {
      for (const effort of ["", "low", "medium", "high", "xhigh", "max"]) {
        const changes = [{ effort }, { model: "maker/new-model" }];
        for (const order of [changes, changes.toReversed()]) {
          await ops.run("configure", { id, ...endpoint, provider: endpoint.kind, harness, model: "maker/old-model", effort: "high" });
          const agent = desk.agent(id);
          agent.endpoint.extra = { label: "keep" };
          const before = structuredClone(agent.endpoint);
          for (const change of order) {
            await ops.run("model", { id, ...change });
            assert.deepEqual(agent.endpoint, before);
            assert.equal(agent.provider, harness);
          }
          assert.equal(desk.agent(id).effort, effort);
          assert.equal(desk.agent(id).model, "maker/new-model");
        }
      }
    }
  }
});

test("a vault switch and symlinked trash or restore parent never redirect note writes", async t => {
  const { desk, ops, home } = await setup(t);
  const root = desk.state.brainRoot;
  const outside = path.join(home, "other");
  fs.mkdirSync(outside);
  const name = "Notes/Original";
  const [note] = (await ops.run("saveNote", { name, text: "before" })).filter(n => n.name === name);
  await assert.rejects(ops.run("saveNote", { ...note, text: "different", root: outside }), /folder changed/);
  await assert.rejects(ops.run("renameNote", { ...note, to: "../Elsewhere" }), /separator/);
  const trash = path.join(root, ".trash");
  fs.symlinkSync(outside, trash);
  await assert.rejects(ops.run("removeNote", note), /trash folder/);
  fs.unlinkSync(trash);
  const token = await ops.run("removeNote", note);
  fs.symlinkSync(outside, path.join(root, "Other"));
  await assert.rejects(ops.run("restoreNote", { ...token, name: "Other/Original" }), /restored/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.readFileSync(token.undo, "utf8"), "before");
});

test("delivery access stops when the saved file or a parent is redirected", async t => {
  const { desk, ops, home } = await setup(t);
  for (const redirect of ["leaf", "parent", "directory"]) {
    const folder = path.join(home, redirect), file = path.join(folder, "report.txt");
    fs.mkdirSync(folder);
    fs.writeFileSync(file, "original");
    desk.state.mail.unshift({ id: redirect, kind: "delivery", files: [file] });
    const read = () => ops.run("mailFile", { id: redirect, n: 0 });
    assert.deepEqual(await read(), { path: file, exists: true, opens: true });
    const other = path.join(home, redirect + "-moved");
    fs.renameSync(folder, other);
    if (redirect === "parent") fs.symlinkSync(other, folder);
    else {
      fs.mkdirSync(folder);
      if (redirect === "leaf") fs.symlinkSync(path.join(other, "report.txt"), file);
      else fs.mkdirSync(file);
    }
    assert.ok(!(await read())?.exists, redirect);
  }
});

test("OpenRouter keeps the selected model and exposes the compact delegation and code tools on both harnesses", async t => {
  const {desk} = makeDesk(t, home => {
    fakeClaude(home);
    install(home, "codex", "#!/bin/sh\nexit 1\n");
  });
  const {ops} = desk;
  desk.state.keys = {openrouter:"sealed-fixture"};
  desk.secrets.learn({"sealed-fixture":"test-value"});
  await ops.run("setting",{usagePilot:true});
  await ops.run("addAgent",{name:"Lyra",provider:"claude",tier:1,model:"haiku"});
  const id = await add(ops,{tier:3});
  for (const harness of ["claude","codex"]) {
    await ops.run("configure",{id,provider:"openrouter",harness,model:"maker/model"});
    const launch = await desk.launch.prepare(desk.agent(id),desk.state.cwd);
    try {
      const ticket = JSON.parse(fs.readFileSync(launch.ticket,"utf8"));
      assert.equal(ticket.delegate,true);
      assert.equal(ticket.usagePilot,true);
      assert.ok(launch.args.includes("maker/model"));
      assert.ok(launch.args.some(arg=>arg.includes("Batch independent lookups")));
      assert.ok(!JSON.stringify(launch.args).includes("test-value"));
      assert.equal(launch.env[harness==="codex"?"BLACKSEAL_ENDPOINT_KEY":"ANTHROPIC_AUTH_TOKEN"],"test-value");
    } finally { launch.cleanup(); }
  }
});
