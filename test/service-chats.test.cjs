const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  net = require("node:net"),
  path = require("node:path"),
  crypto = require("node:crypto");
const { until, fakeLog, fakeAgy, fakeClaude } = require("./fakes.cjs"),
  { SERVICES, service } = require("./services.cjs"),
  history = require("../core/history.cjs");

const TIMEOUT = { timeout: 60000 };
const got = (home, which) => fakeLog(home, which).filter((l) => l.got);
const starts = (home) => fakeLog(home).filter((l) => l.start);
const finished = (c, id) => c.events.filter((e) => e.event === "finished" && (!id || e.value.id === id || e.value.agent === id)).length;
const items = async (c, id, chat) => (await c.must("openChat", { id, ...(chat && { chat }) })).transcript;
const idle = (c, id, chat) => until(async () => (await items(c, id, chat)).busy === false);
const mailed = (s) => JSON.parse(fs.readFileSync(path.join(s.data, "mail.json"), "utf8"));
const saved = (s) => JSON.parse(fs.readFileSync(path.join(s.data, "workspace.json"), "utf8"));

function ticketOf(start) {
  const config = start.start[start.start.indexOf("--mcp-config") + 1];
  const text = config.trim().startsWith("{") ? config : fs.readFileSync(config, "utf8");
  const servers = JSON.parse(text).mcpServers;
  const file = Object.values(servers).flatMap((v) => v.args || []).find((a) => a.endsWith(".ticket"));
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function tool(ticket, name, args) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(ticket.socket),
      chunks = [];
    socket.on("connect", () => socket.write(JSON.stringify({ token: ticket.key, name, args }) + "\n"));
    socket.on("data", (d) => chunks.push(d)).on("error", reject);
    socket.on("end", () => {
      const reply = JSON.parse(Buffer.concat(chunks).toString("utf8")),
        text = reply.content.map((part) => part.text).join("");
      if (reply.isError) return reject(Error(text));
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve(text);
      }
    });
  });
}
const holder = (home, words) => {
  const { pid } = got(home).find((l) => l.got.includes(words));
  return ticketOf(starts(home).find((l) => l.pid === pid));
};
const claude = (c, name, model = "opus") => c.must("addAgent", { name, provider: "claude", model });

for (const kind of Object.keys(SERVICES)) {
  test(kind + ": a handoff moves to a new conversation with the brief, and needs a next step", TIMEOUT, async (t) => {
    const s = service(t, kind),
      c = await s.connect(),
      { id } = await claude(c, "Vega");
    const first = (await c.must("send", { id, text: "build it slow" })).chat;
    await until(() => got(s.home).length);
    const ticket = holder(s.home, "build it slow");
    await assert.rejects(tool(ticket, "team", { action: "handoff", goal: "only a goal" }), /next step/);
    await tool(ticket, "team", { action: "handoff", goal: "Ship search", done: "Parser", paths: "parser.js", checks: "Syntax passed", next: "Write tests" });
    await until(() => got(s.home).length === 2);
    const brief = got(s.home).at(-1).got;
    assert.match(brief, /^\[Blackseal · handoff from your previous conversation/);
    for (const part of ["Ship search", "Parser", "parser.js", "Syntax passed", "Write tests", "Earlier conversation id: "]) assert.ok(brief.includes(part), part);
    const now = await c.must("openChat", { id });
    assert.notEqual(now.chat.id, first);
    assert.equal(now.chat.title, "Ship search");
    assert.equal(starts(s.home).length, 2);
    await idle(c, id);
  });

  test(kind + ": the user can ask an idle agent to continue, but not a busy or unused one", TIMEOUT, async (t) => {
    const s = service(t, kind),
      c = await s.connect(),
      { id } = await claude(c, "Vega");
    assert.match((await c.call("askHandoff", { id })).error, /Nothing to hand off/);
    await c.must("send", { id, text: "one slow" });
    assert.match((await c.call("askHandoff", { id })).error, /is busy/);
    await idle(c, id);
    await c.must("askHandoff", { id });
    await until(() => got(s.home).some((l) => l.got.includes("time to hand off")));
    assert.equal(got(s.home).length, 2);
    await idle(c, id);
  });

  test(kind + ": a long turn is asked to hand off while it works, and only once", TIMEOUT, async (t) => {
    const s = service(t, kind, { state: { handoffTokens: 100 } }),
      c = await s.connect(),
      { id } = await claude(c, "Vega");
    await c.must("send", { id, text: "slow, use tools" });
    await until(() => got(s.home).some((l) => l.got.startsWith("[Blackseal · time to hand off")));
    const [first, second] = got(s.home);
    assert.ok(second.at - first.at < 400);
    await idle(c, id);
    await c.must("send", { id, text: "use tools again" });
    await until(() => got(s.home).some((l) => l.got.includes("use tools again")));
    await idle(c, id);
    assert.equal(got(s.home).filter((l) => l.got.startsWith("[Blackseal · time to hand off")).length, 1);
  });

  test(kind + ": delegated work starts clean and returns once with its test counts", TIMEOUT, async (t) => {
    const s = service(t, kind),
      c = await s.connect(),
      { id } = await claude(c, "Vega"),
      worker = await claude(c, "Lyra", "haiku");
    const earlier = await c.must("send", { id: worker.id, text: "unrelated private thread" });
    await idle(c, worker.id);
    const original = await c.must("send", { id, text: "fix reset handling" });
    await idle(c, id);
    const task = await tool(holder(s.home, "fix reset handling"), "team", { action: "delegate", to: "Lyra", message: "check it in core/recover.cjs" });
    const results = () => got(s.home).filter((l) => l.got.includes("result of the task"));
    await until(() => results().length);
    await idle(c, id, original.chat);
    const job = got(s.home).find((l) => l.got.includes("check it in"));
    assert.match(job.got, /goes back automatically/);
    assert.ok(!starts(s.home).find((l) => l.pid === job.pid).start.includes("--resume"));
    assert.match(results()[0].got, /Last tool reported 3\/3 tests passed \(exit 0\)\./);
    const replies = () => [mailed(s)].flatMap((v) => (Array.isArray(v) ? v : v.mail || v.letters)).filter((m) => m.replyTo === task.id);
    const answers = await until(() => replies().length && replies());
    assert.equal(answers.length, 1);
    assert.equal(answers[0].chat, original.chat);
    assert.equal((await c.must("openChat", { id: worker.id })).chat.id, earlier.chat);
    assert.equal(results().length, 1);
  });

  test(kind + ": failed delegated work sends no result", TIMEOUT, async (t) => {
    const s = service(t, kind),
      c = await s.connect(),
      { id } = await claude(c, "Vega"),
      worker = await claude(c, "Lyra", "haiku");
    await c.must("send", { id, text: "build" });
    await idle(c, id);
    const task = await tool(holder(s.home, "build"), "team", { action: "delegate", to: "Lyra", message: "explode" });
    await until(() => got(s.home).some((l) => l.got.includes("explode")));
    await until(() => finished(c, worker.id));
    await until(() => fs.existsSync(path.join(s.data, "mail.json")));
    await s.kill("SIGTERM");
    const kept = [mailed(s)].flatMap((v) => (Array.isArray(v) ? v : v.mail || v.letters));
    assert.ok(kept.some((m) => m.id === task.id));
    assert.ok(!kept.some((m) => m.replyTo === task.id));
  });

  test(kind + ": a conversation busy in the background is followed, holds a message until it ends, and can be stopped", TIMEOUT, async (t) => {
    const s = service(t, kind),
      c = await s.connect(),
      { id } = await claude(c, "Vega"),
      cwd = s.home;
    await c.must("send", { id, text: "hello" });
    await idle(c, id);
    const { session } = starts(s.home)[0],
      jobs = path.join(s.home, ".claude", "jobs", "one"),
      folder = path.join(s.home, ".claude", "projects", history.slug(cwd)),
      file = path.join(folder, session + ".jsonl"),
      agents = path.join(s.home, "fake-agents.json");
    const busy = (on) => fs.writeFileSync(agents, JSON.stringify(on ? [{ kind: "background", sessionId: session, id: "abcdef12", status: "busy", cwd }] : []));
    fs.mkdirSync(jobs, { recursive: true });
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(jobs, "state.json"), JSON.stringify({ session }));
    fs.writeFileSync(file, "");
    busy(true);
    const before = got(s.home).length;
    assert.equal((await c.must("send", { id, text: "after you" })).following, true);
    fs.appendFileSync(file, JSON.stringify({ type: "assistant", uuid: crypto.randomUUID(), sessionId: session, message: { id: "b1", role: "assistant", content: [{ type: "text", text: "from the background" }] } }) + "\n");
    await until(async () => (await items(c, id)).items.some((i) => i.kind === "text" && i.text === "from the background"));
    assert.equal((await items(c, id)).busy, true);
    assert.equal(got(s.home).length, before);
    busy(false);
    await until(() => got(s.home).length === before + 1);
    assert.ok(got(s.home).at(-1).got.includes("after you"));
    await idle(c, id);
    busy(true);
    assert.equal((await c.must("send", { id, text: "never sent" })).following, true);
    await c.must("stop", { id });
    await until(() => fakeLog(s.home).some((l) => l.stop === "abcdef12"));
    await idle(c, id);
    assert.ok(!got(s.home).some((l) => l.got.includes("never sent")));
  });

  test(kind + ": a grown Gemini conversation rolls over for an automatic message and stays readable", TIMEOUT, async (t) => {
    const s = service(t, kind, { prepare: (home) => [fakeAgy(home), fakeClaude(home)] });
    let c = await s.connect();
    const { id } = await c.must("addAgent", { name: "Vega", provider: "antigravity" });
    const first = (await c.must("send", { id, text: "start working" })).chat;
    await idle(c, id);
    const log = path.join(s.data, "chats", "antigravity");
    const [name] = await until(() => fs.existsSync(log) && fs.readdirSync(log).length && fs.readdirSync(log));
    const lines = fs.readFileSync(path.join(log, name), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.filter((l) => ["user", "text"].includes(l.kind)).map((l) => l.value.text), ["start working", "fake reply"]);
    await s.kill("SIGTERM");
    const state = saved(s);
    state.agyContext = { [name.replace(".jsonl", "")]: { tokens: 200000, at: Date.now() } };
    fs.writeFileSync(path.join(s.data, "workspace.json"), JSON.stringify(state));
    c = await s.connect();
    await c.must("send", { id, text: "typed by the user" });
    await idle(c, id);
    assert.equal((await c.must("openChat", { id })).chat.id, first);
    await s.kill("SIGTERM");
    const again = saved(s);
    again.agyContext = state.agyContext;
    fs.writeFileSync(path.join(s.data, "workspace.json"), JSON.stringify(again));
    c = await s.connect();
    const mate = await claude(c, "Lyra");
    await c.must("send", { id: mate.id, text: "hello" });
    await idle(c, mate.id);
    const ticket = holder(s.home, "hello");
    await tool(ticket, "team", { action: "send", to: "Vega", message: "Next job" });
    await until(() => got(s.home, "agy").some((l) => l.got.includes("Next job")));
    assert.match(got(s.home, "agy").at(-1).got, /^\[Blackseal · new conversation\. Your previous one \(id /);
    await idle(c, id);
    assert.notEqual((await c.must("openChat", { id })).chat.id, first);
    const read = await tool(ticket, "conversations", { action: "read", id: name.replace(".jsonl", "") });
    assert.deepEqual(read.messages.map((m) => m.text), ["start working", "fake reply", "typed by the user", "fake reply"]);
  });

  test(kind + ": a message being delivered when the service dies is held, not sent twice", TIMEOUT, async (t) => {
    const s = service(t, kind);
    let c = await s.connect();
    const { id } = await claude(c, "Vega");
    await c.must("assign", { to: id, text: "kill the service" }).catch(() => {});
    await c.closed;
    await until(() => !s.alive(s.pid()));
    const file = path.join(s.data, "mail.json"),
      box = mailed(s),
      letter = (Array.isArray(box) ? box : box.mail).find((m) => m.body === "kill the service");
    assert.ok(letter.dispatching || letter.agentRead);
    delete letter.agentRead;
    letter.dispatching = true;
    fs.writeFileSync(file, JSON.stringify(box));
    c = await s.connect();
    await until(() => c.model.mail.some((m) => /Delivery uncertain/.test(m.held)));
    assert.equal(got(s.home).length, 1);
    assert.ok(s.alive(s.pid()));
  });

  test(kind + ": a first turn after a handoff can hand off again only once it was asked to", TIMEOUT, async (t) => {
    const s = service(t, kind, { state: { handoffTokens: 100 } }),
      c = await s.connect(),
      { id } = await claude(c, "Vega");
    await c.must("send", { id, text: "begin slow" });
    await until(() => got(s.home).length);
    const pass = (words, goal) => tool(holder(s.home, words), "team", { action: "handoff", goal, next: "Go on" });
    await pass("begin slow", "slow plain");
    await until(() => got(s.home).some((l) => l.got.includes("slow plain")));
    await assert.rejects(pass("slow plain", "early"), /just started from a handoff/);
    await idle(c, id);
    await c.must("send", { id, text: "again slow" });
    await until(() => got(s.home).some((l) => l.got.includes("again slow")));
    await pass("again slow", "slow, use tools");
    await until(() => got(s.home).some((l) => l.got.startsWith("[Blackseal · time to hand off")));
    await pass("slow, use tools", "Third part");
    await until(() => got(s.home).some((l) => l.got.includes("Third part")));
    await idle(c, id);
  });
}
