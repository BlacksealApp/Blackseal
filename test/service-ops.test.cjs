const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const { SERVICES, service } = require("./services.cjs"),
  { fakeClaude, install, until } = require("./fakes.cjs"),
  { frames, send } = require("../core/wire.cjs");

const TIMEOUT = { timeout: 60000 };
const agent = async (c, id) => (await c.must("snapshot")).agents.find(a => a.id === id);
const add = c => c.must("addAgent", { name: "Vega", provider: "claude", model: "opus", effort: "low" });
const refused = async (c, op, args, pattern) => assert.match((await c.call(op, args)).error, pattern);

for (const kind of Object.keys(SERVICES)) {
  test(kind + ": invalid configuration and model changes leave the whole agent intact", TIMEOUT, async t => {
    const c = await service(t, kind).connect(), { id } = await add(c), before = await agent(c, id);
    for (const change of [
      { provider: "command", command: "" },
      { provider: "command", command: "x".repeat(501) },
      { provider: "nonsense" },
      { provider: "claude", model: "has spaces" },
      { provider: "local", url: "http://127.0.0.1:8080/v1", model: "m" },
      { provider: "local", url: "ftp://127.0.0.1", model: "m" },
      { provider: "openrouter", harness: "codex", model: "" },
    ]) {
      await refused(c, "configure", { id, ...change }, /./);
      assert.deepEqual(await agent(c, id), before, JSON.stringify(change));
    }
    await refused(c, "model", { id, model: "bad model!", effort: "high" }, /valid model/);
    assert.deepEqual(await agent(c, id), before);
    await c.must("model", { id, model: "sonnet", effort: "high" });
    assert.equal((await agent(c, id)).model, "sonnet");
    assert.equal((await agent(c, id)).effort, "high");
  });

  test(kind + ": provider changes apply together and remove obsolete command and endpoint fields", TIMEOUT, async t => {
    const s = service(t, kind), c = await s.connect(), { id } = await add(c);
    const saved = () => JSON.parse(fs.readFileSync(path.join(s.data, "workspace.json"), "utf8")).panes.find(a => a.id === id);
    await c.must("configure", { id, provider: "command", command: "echo hi" });
    assert.equal((await agent(c, id)).provider, "command");
    assert.equal(saved().command, "echo hi");
    await c.must("configure", { id, provider: "shell" });
    assert.equal(saved().command, undefined);
    assert.equal(saved().endpoint, undefined);
    await c.must("configure", { id, provider: "local", url: "http://127.0.0.1:8080", model: "tiny", harness: "claude" });
    assert.equal((await agent(c, id)).provider, "claude");
    assert.deepEqual((await agent(c, id)).endpoint, { kind: "local", preset: "other", url: "http://127.0.0.1:8080" });
    await c.must("configure", { id, provider: "shell" });
    assert.equal(saved().endpoint, undefined);
  });

  test(kind + ": busy provider changes and invalid additions leave state intact", TIMEOUT, async t => {
    const c = await service(t, kind).connect();
    await refused(c, "addAgent", { name: "Vega", provider: "command" }, /command/);
    await refused(c, "addAgent", { name: "all", provider: "claude" }, /reserved/);
    assert.deepEqual((await c.must("snapshot")).agents, []);
    const { id } = await add(c);
    await c.must("send", { id, text: "slow work" });
    const before = await agent(c, id);
    await refused(c, "configure", { id, provider: "shell" }, /Stop Vega before changing its provider/);
    assert.deepEqual(await agent(c, id), before);
    await until(() => c.events.some(e => e.event === "finished"));
  });

  test(kind + ": unknown operations are refused and null snapshot arguments are accepted", TIMEOUT, async t => {
    const c = await service(t, kind).connect();
    for (const op of ["nope", "constructor"]) await refused(c, op, {}, /Unknown operation/);
    assert.ok(await c.must("snapshot", null));
  });


  test(kind + ": model and effort updates preserve harness and complete endpoint in either order", TIMEOUT, async t => {
    const state = { panes: [] };
    for (const harness of ["claude", "codex"]) for (const endpoint of [
      { kind: "local", url: "http://127.0.0.1:11434", preset: "ollama", serve: "ollama serve" },
      { kind: "openrouter" },
    ]) {
      const n = state.panes.length;
      state.panes.push({ id: "agent-" + n, name: "Agent" + n, provider: harness, model: "maker/old-model", effort: "high", endpoint: { ...endpoint, extra: { label: "keep" } }, roles: [], enabled: [], cwd: "" });
    }
    const s = service(t, kind, { state, prepare: home => { fakeClaude(home); install(home, "codex", "#!/bin/sh\nexit 1\n"); } });
    const c = await s.connect();
    for (const pane of state.panes) for (const effort of ["", "low", "medium", "high", "xhigh", "max"]) {
      const changes = [{ effort }, { model: "maker/new-model" }];
      for (const order of [changes, changes.toReversed()]) {
        await c.must("model", { id: pane.id, model: "maker/old-model", effort: "high" });
        for (const change of order) {
          await c.must("model", { id: pane.id, ...change });
          const now = await agent(c, pane.id);
          assert.deepEqual(now.endpoint, pane.endpoint);
          assert.equal(now.provider, pane.provider);
        }
        const now = await agent(c, pane.id);
        assert.equal(now.effort, effort);
        assert.equal(now.model, "maker/new-model");
      }
    }
  });

  test(kind + ": note deletion checks revisions and undo restores without overwriting or escaping", TIMEOUT, async t => {
    const s = service(t, kind), c = await s.connect(), root = (await c.must("snapshot")).workspace.brain;
    await c.must("saveNote", { name: "Idea", text: "first draft" });
    const file = path.join(root, "Notes", "Idea.md"), name = "Notes/Idea";
    assert.equal(fs.readFileSync(file, "utf8"), "first draft");
    const note = (await c.must("notes")).find(n => n.name === name);
    await refused(c, "removeNote", { name, rev: "stale" }, /changed on disk/);
    assert.ok(fs.existsSync(file));
    await refused(c, "removeNote", { name: "Notes/Missing", rev: "x" }, /already gone/);
    const token = await c.must("removeNote", note);
    assert.equal(token.name, name);
    assert.ok(token.undo.startsWith(path.join(root, ".trash") + path.sep));
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.readFileSync(token.undo, "utf8"), "first draft");
    assert.ok(!(await c.must("notes")).some(n => n.name === name));
    const restored = await c.must("restoreNote", token);
    assert.ok(restored.some(n => n.name === name));
    assert.equal(fs.readFileSync(file, "utf8"), "first draft");
    assert.equal(fs.existsSync(token.undo), false);
    const again = await c.must("removeNote", restored.find(n => n.name === name));
    fs.writeFileSync(file, "a new note with the same name");
    await refused(c, "restoreNote", again, /exists again/);
    assert.equal(fs.readFileSync(file, "utf8"), "a new note with the same name");
    assert.ok(fs.existsSync(again.undo));
    const outside = path.join(s.home, "outside.md");
    fs.writeFileSync(outside, "x");
    await refused(c, "restoreNote", { undo: outside, name: "Notes/Out" }, /can't be restored/);
    await refused(c, "restoreNote", { undo: again.undo, name: "../../escape" }, /can't be restored/);
    assert.ok(fs.existsSync(again.undo));
    assert.ok(!fs.existsSync(path.join(s.home, "escape.md")));
  });

  test(kind + ": stale vaults and symlinked trash or restore parents never redirect note writes", TIMEOUT, async t => {
    const s = service(t, kind), c = await s.connect(), root = (await c.must("snapshot")).workspace.brain;
    const outside = path.join(s.home, "other");
    fs.mkdirSync(outside);
    const name = "Notes/Original", note = (await c.must("saveNote", { name, text: "before" })).find(n => n.name === name);
    await refused(c, "saveNote", { ...note, text: "different", root: outside }, /folder changed/);
    await refused(c, "renameNote", { ...note, to: "../Elsewhere" }, /separator/);
    const trash = path.join(root, ".trash");
    fs.symlinkSync(outside, trash);
    await refused(c, "removeNote", note, /trash folder/);
    fs.unlinkSync(trash);
    const token = await c.must("removeNote", note);
    fs.symlinkSync(outside, path.join(root, "Other"));
    await refused(c, "restoreNote", { ...token, name: "Other/Original" }, /restored/);
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.equal(fs.readFileSync(token.undo, "utf8"), "before");
  });

  test(kind + ": delivery access ends when a saved file or its parent is redirected", TIMEOUT, async t => {
    const s = service(t, kind, { state: {} });
    const mail = ["leaf", "parent", "directory"].map(id => {
      const folder = path.join(s.home, id), file = path.join(folder, "report.txt");
      fs.mkdirSync(folder);
      fs.writeFileSync(file, "original");
      return { id, kind: "delivery", files: [file] };
    });
    fs.writeFileSync(path.join(s.data, "mail.json"), JSON.stringify(mail));
    const c = await s.connect();
    for (const { id, files: [file] } of mail) {
      assert.deepEqual(await c.must("mailFile", { id, n: 0 }), { path: file, exists: true, opens: true });
      const folder = path.dirname(file), other = folder + "-moved";
      fs.renameSync(folder, other);
      if (id === "parent") fs.symlinkSync(other, folder);
      else {
        fs.mkdirSync(folder);
        if (id === "leaf") fs.symlinkSync(path.join(other, "report.txt"), file);
        else fs.mkdirSync(file);
      }
      assert.ok(!(await c.must("mailFile", { id, n: 0 }))?.exists, id);
    }
  });

  test(kind + ": a service keeps a running terminal after its window closes and saves on shutdown", TIMEOUT, async t => {
    const s = service(t, kind), a = await s.connect();
    assert.equal(a.model.workspace.fresh, true);
    assert.deepEqual(a.model.agents, []);
    const { id } = await a.must("addAgent", { name: "Vega", provider: "shell" });
    await a.must("startTerminal", { id, cols: 80, rows: 24 });
    await a.must("write", { id, text: "echo still-$((40+2))\n" });
    await until(() => a.events.some(e => e.event === "output" && e.value.chunk.includes("still-42")));
    const { pid } = await a.must("status");
    a.socket.destroy();
    await a.closed;
    const b = await s.connect();
    assert.equal((await b.must("status")).pid, pid);
    assert.deepEqual((await b.must("status")).running, ["Vega"]);
    assert.match((await b.must("terminal", { id })).text, /still-42/);
    await b.must("shutdown");
    await until(() => !fs.existsSync(path.join(s.data, "daemon.sock")));
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.data, "workspace.json"), "utf8")).panes[0].name, "Vega");
  });

  test(kind + ": a window with the wrong token gets only a refusal", TIMEOUT, async t => {
    const s = service(t, kind), c = await s.connect(), stranger = await s.raw(), replies = [];
    stranger.on("error", () => {});
    const closed = new Promise(resolve => stranger.once("close", resolve));
    frames(stranger, m => replies.push(m));
    send(stranger, { hello: { token: "wrong" } });
    send(stranger, { id: 1, op: "status" });
    await closed;
    assert.equal(replies.length, 1);
    assert.ok(replies[0].refused);
    assert.equal((await c.must("status")).pid, s.pid());
  });
}

for (const kind of Object.keys(SERVICES)) {
  test(kind + ": OpenRouter preserves selected models, compact instructions, delegation and private credentials on both harnesses", TIMEOUT, async t => {
    const s = service(t, kind, { prepare: home => {
      const file = fakeClaude(home);
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("log({ start: argv, pid: process.pid, session });", 'log({ start: argv, pid: process.pid, session, key: process.env.ANTHROPIC_AUTH_TOKEN });'));
      install(home, "codex", `#!${process.execPath}
const fs = require("node:fs"), crypto = require("node:crypto");
const file = process.env.HOME + "/fake-codex.log";
const log = value => fs.appendFileSync(file, JSON.stringify(value) + "\\n");
const out = value => process.stdout.write(JSON.stringify(value) + "\\n");
const thread = crypto.randomUUID();
log({start: process.argv.slice(2), key: process.env.BLACKSEAL_ENDPOINT_KEY});
require("node:readline").createInterface({input: process.stdin}).on("line", line => {
  const m = JSON.parse(line);
  log(m);
  if (m.id == null) return;
  const turn = crypto.randomUUID();
  out({id: m.id, result: m.method.startsWith("thread/") ? {thread: {id: thread}, model: m.params.model} : m.method === "turn/start" ? {turn: {id: turn}} : {}});
  if (m.method === "turn/start") setTimeout(() => {
    out({method: "turn/completed", params: {threadId: thread, turn: {id: turn, status: "completed"}}});
  }, 5);
});
process.stdin.on("end", () => process.exit(0));
`);
    } });
    const c = await s.connect();
    await c.must("saveKey", { sealed: "sealed-fixture", plain: "test-value" });
    await c.must("setting", { usagePilot: true });
    await c.must("addAgent", { name: "Lyra", provider: "claude", tier: 1, model: "haiku" });
    const { id } = await c.must("addAgent", { name: "Vega", provider: "claude", tier: 3, model: "opus" });
    for (const harness of ["claude", "codex"]) {
      await c.must("configure", { id, provider: "openrouter", harness, model: "maker/model" });
      await c.must("send", { id, text: "verify selected model" });
      await until(async () => !(await c.must("openChat", { id })).transcript.busy);
      const log = require("./fakes.cjs").fakeLog(s.home, harness);
      const run = log.find(l => l.start);
      assert.equal(run.key, "test-value");
      const launch = harness === "claude" ? run.start : log.find(l => l.method === "thread/start").params;
      const encoded = JSON.stringify(launch);
      assert.match(encoded, /maker\/model/);
      assert.match(encoded, /Batch independent lookups/);
      assert.doesNotMatch(encoded, /test-value/);
      const values = value => typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(values) : [];
      let files = values(launch).filter(a => a.endsWith(".ticket"));
      if (harness === "claude") {
        const config = run.start[run.start.indexOf("--mcp-config") + 1];
        files = values(JSON.parse(config.trim().startsWith("{") ? config : fs.readFileSync(config, "utf8"))).filter(a => a.endsWith(".ticket"));
      }
      assert.equal(files.length, 1);
      const ticket = JSON.parse(fs.readFileSync(files[0], "utf8"));
      assert.equal(ticket.delegate, true);
      assert.equal(ticket.usagePilot, true);
    }
  });
}

for (const kind of Object.keys(SERVICES)) {
  test(kind + ": a killed service restarts with a new pid and its saved agents", TIMEOUT, async t => {
    const s = service(t, kind), c = await s.connect(), { id } = await add(c), pid = s.pid();
    await s.kill();
    await c.closed;
    const next = await s.connect();
    assert.notEqual(s.pid(), pid);
    assert.equal((await next.must("status")).pid, s.pid());
    assert.equal(next.model.agents.find(a => a.id === id).name, "Vega");
  });
}
