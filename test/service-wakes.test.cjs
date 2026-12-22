const node = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  net = require("node:net"),
  path = require("node:path");
const { until, fakeLog, fakeClaude, install } = require("./fakes.cjs"),
  { SERVICES, service } = require("./services.cjs");

const PARTS = 4;
let at = 0;
const test = (...args) => at++ % PARTS === (globalThis.part ?? 0) && node(...args);
const TIMEOUT = { timeout: 150000 };
const SLOW = 20000;

const CODEX = `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
const log = (o) => fs.appendFileSync(process.env.HOME + "/fake-codex.log", JSON.stringify(o) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (!argv.includes("app-server")) process.exit(1);
log({ start: argv, pid: process.pid });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  log({ method: m.method, params: m.params });
  if (m.method === "thread/start") return out({ id: m.id, result: { thread: { id: "thread1" } } });
  if (m.method !== "turn/start") return out({ id: m.id, result: {} });
  out({ id: m.id, result: { turn: { id: "turn1" } } });
  setTimeout(() => {
    out({ method: "item/agentMessage/delta", params: { itemId: "a", delta: "Codex advice" } });
    out({ method: "item/completed", params: { item: { type: "agentMessage", id: "a", text: "Codex advice" } } });
    out({ method: "turn/completed", params: { turn: { id: "turn1", status: "completed" } } });
  }, 20);
});
process.stdin.on("end", () => process.exit(0));
`;

function prepare(home) {
  const file = fakeClaude(home);
  const swap = (source, from, to) => {
    assert.ok(source.includes(from), from);
    return source.replace(from, () => to);
  };
  let source = fs.readFileSync(file, "utf8");
  source = swap(
    source,
    "setTimeout(() => {\n    const failing = /explode/.test(text);",
    'const gate = text.match(/hang-([a-z]+)/)?.[1];\n  const reply = () => {\n    let broken = "";\n    try { broken = fs.readFileSync(process.env.HOME + "/fail", "utf8"); } catch {}\n    const failing = !!broken || /explode/.test(text);',
  );
  source = swap(source, '"echo: " + text.slice(0, 40)', '(/answer at length/.test(text) ? "x".repeat(3201) : "echo: " + text.slice(0, 40))');
  source = swap(source, 'result: "Not logged in"', 'result: broken || "Not logged in"');
  source = swap(
    source,
    "}, wait);",
    '};\n  const poll = () => (!gate || fs.existsSync(process.env.HOME + "/release-" + gate) ? setTimeout(reply, wait) : setTimeout(poll, 20));\n  poll();',
  );
  fs.writeFileSync(file, source);
  install(home, "codex", CODEX);
}

const got = (s) => fakeLog(s.home).filter((l) => l.got);
const turns = (s, words) => got(s).filter((l) => l.got.includes(words));
const turn = (s, words, count = 1) => until(() => turns(s, words).length >= count && turns(s, words), SLOW);
const starts = (s, which) => fakeLog(s.home, which).filter((l) => l.start);
const release = (s, gate) => fs.writeFileSync(path.join(s.home, "release-" + gate), "");
const read = (s, name) => JSON.parse(fs.readFileSync(path.join(s.data, name), "utf8"));
const write = (s, name, value) => {
  fs.mkdirSync(s.data, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(s.data, name), typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
};
const items = async (c, id) => (await c.must("openChat", { id })).transcript;
const idle = (c, id) => until(async () => (await items(c, id)).busy === false, SLOW);
const noted = (c, id, words) => until(async () => JSON.stringify((await items(c, id)).items).includes(words), SLOW);
const letter = (c, test) => c.model.mail.find(test);
const timers = (c) => c.model.timers || [];
const add = async (c, name, model = "opus", provider = "claude") => (await c.must("addAgent", { name, provider, model })).id;
const plan = (s, used, resets = Date.now() + 3600e3) =>
  write(s, "claude-limits.json", { at: Date.now(), rate_limits: { five_hour: { used_percentage: used, resets_at: Math.round(resets / 1000) } } });

function ticket(s, words) {
  const { pid } = got(s).find((l) => l.got.includes(words));
  const args = starts(s).find((l) => l.pid === pid).start;
  const config = args[args.indexOf("--mcp-config") + 1];
  const text = config.trim().startsWith("{") ? config : fs.readFileSync(config, "utf8");
  const file = Object.values(JSON.parse(text).mcpServers).flatMap((v) => v.args || []).find((a) => a.endsWith(".ticket"));
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function tool(key, args) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(key.socket),
      chunks = [];
    socket.on("connect", () => socket.write(JSON.stringify({ token: key.key, name: "team", args }) + "\n"));
    socket.on("data", (d) => chunks.push(d)).on("error", reject);
    socket.on("end", () => {
      try {
        const reply = JSON.parse(Buffer.concat(chunks).toString("utf8")),
          text = reply.content.map((part) => part.text).join("");
        if (reply.isError) return reject(Error(text));
        try {
          resolve(JSON.parse(text));
        } catch {
          resolve(text);
        }
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function running(s, c, id, words) {
  await c.must("send", { id, text: words });
  await turn(s, words);
  return ticket(s, words);
}

const pane = (id, extra = {}) => ({ id, name: "Agent " + id, provider: "claude", model: "opus", ...extra });
const mail = (id, toId, extra = {}) => ({
  id,
  kind: "message",
  from: "Opus",
  fromId: "boss",
  toId,
  title: "Message " + id,
  body: "body of " + id,
  depth: 0,
  at: Date.now(),
  read: false,
  agentRead: false,
  wake: true,
  files: [],
  ...extra,
});
const seeded = (extra) => ({ wakesSince: Date.now() - 10000, chatsMigrated: true, ...extra });
const start = (t, kind, state) => service(t, kind, { prepare, ...(state && { state }) });

async function restart(s, c, change) {
  await s.kill("SIGTERM");
  await c.closed;
  const state = read(s, "workspace.json"),
    letters = read(s, "mail.json");
  change(state, letters);
  write(s, "workspace.json", state);
  write(s, "mail.json", letters);
  return s.connect();
}

for (const kind of Object.keys(SERVICES)) {
  test(kind + ": a sent message wakes its recipient, even with a legacy wake flag, and an automatic turn's reply wakes nobody", TIMEOUT, async (t) => {
    const s = start(t, kind),
      c = await s.connect(),
      vega = await add(c, "Vega"),
      lyra = await add(c, "Lyra");
    await running(s, c, vega, "lead the work");
    await idle(c, vega);
    await c.must("send", { id: vega, text: "stay hang-main" });
    await turn(s, "stay hang-main");
    const key = ticket(s, "stay hang-main");
    const sent = await tool(key, { action: "send", to: "Lyra", message: "look hang-reply", wake: false });
    assert.match(sent.delivery, /Recipient will get it now/);
    release(s, "main");
    const [woken] = await turn(s, "look hang-reply");
    assert.match(woken.got, /^\[Blackseal team message from Vega/);
    await idle(c, vega);
    const back = await tool(ticket(s, "look hang-reply"), { action: "send", to: "Vega", message: "all done" });
    assert.match(back.delivery, /notice/);
    const answer = await until(() => letter(c, (m) => m.body === "all done"));
    assert.equal(answer.auto, true);
    assert.equal(answer.wake, false);
    release(s, "reply");
    await idle(c, lyra);
    await c.must("assign", { to: vega, text: "after the notice" });
    await turn(s, "after the notice");
    await idle(c, vega);
    assert.equal(turns(s, "all done").length, 0);
  });

  test(kind + ": a reminder is bounded, saved at once, and survives a killed service", TIMEOUT, async (t) => {
    const s = start(t, kind);
    let c = await s.connect();
    const id = await add(c, "Vega");
    const key = await running(s, c, id, "plan ahead hang-main");
    const remind = (minutes, message) => tool(key, { action: "remind", minutes, message });
    const before = Date.now();
    const made = await remind(20, "Check the emails");
    assert.equal(made.scheduled, true);
    const [saved] = read(s, "workspace.json").timers;
    assert.equal(saved.kind, "remind");
    assert.equal(saved.toId, id);
    assert.equal(saved.body, "Check the emails");
    assert.ok(saved.at >= before + 20 * 60e3 && saved.at <= Date.now() + 20 * 60e3);
    await assert.rejects(remind(0, "x"), /1 to 1440/);
    await assert.rejects(remind(2000, "x"), /1 to 1440/);
    await assert.rejects(remind(5, " "), /Say what to do/);
    for (let n = 0; n < 4; n++) await remind(5, "again " + n);
    await assert.rejects(remind(5, "one too many"), /already have 5/);
    const kept = read(s, "workspace.json").timers.map((x) => x.id);
    await s.kill("SIGKILL");
    c = await s.connect();
    assert.deepEqual(timers(c).map((x) => x.id), kept);
  });

  test(kind + ": a reminder that cannot be written is refused and leaves no timer", TIMEOUT, async (t) => {
    const s = start(t, kind),
      c = await s.connect(),
      id = await add(c, "Vega");
    const key = await running(s, c, id, "plan ahead hang-main");
    await until(() => fs.existsSync(path.join(s.data, "workspace.json")));
    fs.chmodSync(s.data, 0o500);
    try {
      await assert.rejects(tool(key, { action: "remind", minutes: 5, message: "review" }));
    } finally {
      fs.chmodSync(s.data, 0o700);
    }
    await c.must("setting", { escStops: true });
    assert.deepEqual(timers(c), []);
    release(s, "main");
  });

  test(kind + ": due reminders and interrupted turns are each delivered once across restarts", TIMEOUT, async (t) => {
    const s = start(t, kind, seeded({
      panes: [pane("a1"), pane("a2"), pane("a3"), pane("a4")],
      timers: [
        { id: "due", kind: "remind", toId: "a1", at: Date.now() - 1, body: "Check the build" },
        { id: "gone", kind: "remind", toId: "nobody", at: Date.now() - 1, body: "for a deleted agent" },
        { id: "both", kind: "remind", toId: "a2", at: Date.now() - 1, body: "written only to mail" },
        { id: "more", kind: "continue", toId: "a3", at: Date.now() - 1, body: "carry on please", reason: "Overloaded", attempt: 1, user: true },
      ],
      mail: [
        mail("both", "a2", { kind: "remind", body: "written only to mail" }),
        mail("fired", "a4", { kind: "remind", body: "fired but not sent" }),
      ],
    }));
    let c = await s.connect();
    const [reminded] = await turn(s, "Check the build");
    assert.match(reminded.got, /^\[Blackseal · a reminder you set/);
    await turn(s, "written only to mail");
    const [continued] = await turn(s, "carry on please");
    assert.match(continued.got, /^\[Blackseal · your last turn ended early/);
    await turn(s, "fired but not sent");
    for (const id of ["a1", "a2", "a3", "a4"]) await idle(c, id);
    await until(() => timers(c).length === 0);
    assert.equal(turns(s, "for a deleted agent").length, 0);
    assert.equal(c.model.mail.filter((m) => m.id === "both").length, 1);
    await s.kill("SIGTERM");
    c = await s.connect();
    await c.must("assign", { to: "a1", text: "after the restart" });
    await turn(s, "after the restart");
    await idle(c, "a1");
    for (const words of ["Check the build", "written only to mail", "carry on please", "fired but not sent"]) assert.equal(turns(s, words).length, 1, words);
  });

  test(kind + ": a message that was being delivered is held after a restart", TIMEOUT, async (t) => {
    const s = start(t, kind, seeded({ panes: [pane("a1")], mail: [mail("mid", "a1", { kind: "remind", dispatching: true })] })),
      c = await s.connect();
    await until(() => /Delivery uncertain/.test(letter(c, (m) => m.id === "mid")?.held));
    await c.must("assign", { to: "a1", text: "something else" });
    await turn(s, "something else");
    assert.equal(turns(s, "body of mid").length, 0);
  });

  for (const damage of ["missing", "corrupt"])
    test(kind + ": " + damage + " mail cannot replay a pending reminder until the user releases it", TIMEOUT, async (t) => {
      const s = start(t, kind, seeded({ panes: [pane("a1")] }));
      write(s, "mail.json.backup", [mail("old", "a1", { kind: "remind" })]);
      if (damage === "corrupt") write(s, "mail.json", "[");
      const c = await s.connect();
      await until(() => /review/i.test(letter(c, (m) => m.id === "old")?.held));
      await c.must("assign", { to: "a1", text: "something else" });
      await turn(s, "something else");
      await idle(c, "a1");
      assert.equal(turns(s, "body of old").length, 0);
      await c.must("releaseMessage", { id: "old" });
      await turn(s, "body of old");
      await idle(c, "a1");
      assert.equal(turns(s, "body of old").length, 1);
    });

  test(kind + ": wake limits default to six turns with one percent reserved, and old saved limits are converted", TIMEOUT, async (t) => {
    const s = start(t, kind),
      c = await s.connect();
    assert.deepEqual(c.model.settings.wakeLimits, { concurrent: 6, plan: 99 });
    const old = start(t, kind, { wakeLimits: { daily: 2, concurrent: 4, plan: 85 } });
    assert.deepEqual((await old.connect()).model.settings.wakeLimits, { concurrent: 4, plan: 85 });
    const earlier = start(t, kind, { wakeLimits: { daily: 6, concurrent: 3, plan: 70 } });
    assert.deepEqual((await earlier.connect()).model.settings.wakeLimits, { concurrent: 6, plan: 99 });
  });

  test(kind + ": a message that cannot start is retried later and held after the last try", TIMEOUT, async (t) => {
    const nowhere = "/nonexistent/blackseal-folder";
    const s = start(t, kind, seeded({
      panes: [pane("a1", { cwd: nowhere }), pane("a2", { cwd: nowhere })],
      mail: [mail("first", "a1"), mail("last", "a2", { startTries: 3 })],
    }));
    const c = await s.connect();
    await until(() => letter(c, (m) => m.id === "first")?.startTries === 1 && letter(c, (m) => m.id === "last")?.held);
    assert.equal(letter(c, (m) => m.id === "first").held, undefined);
    assert.match(letter(c, (m) => m.id === "last").held, /folder is missing/);
    assert.equal(got(s).length, 0);
  });

  test(kind + ": only the set number of automatic turns run at once, and the user's requests pass every limit", TIMEOUT, async (t) => {
    const s = start(t, kind, seeded({
      panes: [pane("a1"), pane("a2"), pane("a3"), pane("a4")],
      wakeLimits: { concurrent: 2 },
      mail: [mail("one", "a1", { body: "one hang-one" }), mail("two", "a2", { body: "two hang-two" }), mail("three", "a3", { body: "three hang-three" })],
    }));
    const c = await s.connect();
    await until(() => got(s).length === 2, SLOW);
    const waiting = ["one", "two", "three"].filter((word) => !turns(s, word + " hang-" + word).length);
    assert.equal(waiting.length, 1);
    await c.must("assign", { to: "a4", text: "from the user" });
    await turn(s, "from the user");
    await idle(c, "a4");
    assert.equal(turns(s, "hang-" + waiting[0]).length, 0);
    assert.equal(letter(c, (m) => m.id === waiting[0]).held, undefined);
    const busy = ["one", "two", "three"].filter((word) => word !== waiting[0]);
    release(s, busy[0]);
    await turn(s, "hang-" + waiting[0]);
    for (const word of ["one", "two", "three"]) release(s, word);
  });

  test(kind + ": a full plan and paused turns hold agent messages, busy or idle, and never the user's", TIMEOUT, async (t) => {
    const s = start(t, kind),
      c = await s.connect(),
      vega = await add(c, "Vega"),
      lyra = await add(c, "Lyra"),
      nova = await add(c, "Nova");
    const key = await running(s, c, vega, "lead hang-main");
    await c.must("send", { id: lyra, text: "work hang-lyra" });
    await turn(s, "work hang-lyra");
    const resets = Math.round((Date.now() + 3600e3) / 1000) * 1000;
    plan(s, 99, resets);
    for (const to of ["Lyra", "Nova"]) await tool(key, { action: "send", to, message: "plan is full for " + to });
    const held = await until(() => {
      const all = c.model.mail.filter((m) => m.body.startsWith("plan is full") && m.held);
      return all.length === 2 && all;
    });
    for (const m of held) {
      assert.match(m.held, /Plan has 1% left/);
      assert.equal(m.heldUntil, resets + 60000);
    }
    await c.must("assign", { to: lyra, text: "user joins the turn" });
    await turn(s, "user joins the turn");
    await c.must("assign", { to: nova, text: "user starts a turn" });
    await turn(s, "user starts a turn");
    await idle(c, nova);
    assert.equal(turns(s, "plan is full").length, 0);
    plan(s, 98, resets);
    await c.must("setting", { autoWake: false });
    for (const [to, id] of [["Lyra", lyra], ["Nova", nova]]) {
      await tool(key, { action: "send", to, message: "paused for " + to });
      await until(() => letter(c, (m) => m.body === "paused for " + to && m.toId === id));
    }
    await c.must("assign", { to: nova, text: "user while paused" });
    await turn(s, "user while paused");
    await idle(c, nova);
    assert.equal(turns(s, "paused for").length, 0);
    await c.must("setting", { autoWake: true });
    await tool(key, { action: "send", to: "Nova", message: "resumed again" });
    await turn(s, "resumed again");
    release(s, "lyra");
    release(s, "main");
  });

  test(kind + ": a held message starts once its release time passes and not before", TIMEOUT, async (t) => {
    const s = start(t, kind, seeded({
      panes: [pane("a1"), pane("a2")],
      mail: [
        mail("due", "a1", { held: "Plan has 1% left", heldUntil: Date.now() + 1500 }),
        mail("later", "a2", { held: "Plan has 1% left", heldUntil: Date.now() + 3600e3 }),
      ],
    }));
    const c = await s.connect();
    await turn(s, "body of due");
    const due = await until(() => letter(c, (m) => m.id === "due" && !m.held));
    assert.equal(due.heldUntil, undefined);
    assert.match(letter(c, (m) => m.id === "later").held, /Plan/);
    assert.equal(turns(s, "body of later").length, 0);
  });

  test(kind + ": an OpenRouter budget hold has no release time and waits for the user", TIMEOUT, async (t) => {
    const s = start(t, kind, seeded({
      panes: [pane("a1", { model: "vendor/model", endpoint: { kind: "openrouter" } }), pane("a2")],
      openrouterBudget: { amount: 1, period: "monthly" },
      mail: [mail("costly", "a1")],
    }));
    write(s, "openrouter-budget.json", { usage: 50, usageMonthly: 50, usageWeekly: 50, usageDaily: 50 });
    const c = await s.connect();
    await until(() => letter(c, (m) => m.id === "costly")?.held);
    assert.equal(letter(c, (m) => m.id === "costly").held, "OpenRouter budget reached");
    assert.equal(letter(c, (m) => m.id === "costly").heldUntil, undefined);
    await c.must("releaseMessage", { id: "costly" });
    const released = await until(() => read(s, "mail.json").find((m) => m.id === "costly" && m.user === true));
    assert.notEqual(released.held, "OpenRouter budget reached");
    assert.match((await c.call("releaseMessage", { id: "costly" })).error, /isn't waiting/);
  });

  test(kind + ": a turn that keeps failing is retried three times without nesting its work, then left to the user", TIMEOUT, async (t) => {
    const s = start(t, kind);
    let c = await s.connect();
    const id = await add(c, "Vega");
    fs.writeFileSync(path.join(s.home, "fail"), "Overloaded, try again");
    await c.must("send", { id, text: "Writing the report" });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const [timer] = await until(() => timers(c).length && timers(c), SLOW);
      assert.equal(timer.kind, "continue");
      assert.equal(timer.reset, false);
      assert.equal(timer.body.split("It was working on:").length, 2);
      assert.match(timer.body, /It was working on:\nWriting the report$/);
      assert.ok(!timer.body.includes("Blackseal ·"));
      await noted(c, id, "(try " + attempt + " of 3)");
      await idle(c, id);
      c = await restart(s, c, (state) => {
        assert.equal(state.timers[0].attempt, attempt);
        state.timers[0].at = Date.now() - 1;
      });
      const sent = await turn(s, "your last turn ended early", attempt);
      assert.match(sent.at(-1).got, /^\[Blackseal · your last turn ended early/);
    }
    await noted(c, id, "Stopped retrying after 3 tries");
    await idle(c, id);
    assert.deepEqual(timers(c), []);
    await until(() => read(s, "mail.json").some((m) => m.kind === "continue" && m.attempt === 3 && m.needsTurn));
  });

  test(kind + ": a usage limit is retried at its reset, and resuming can be turned off per agent or for all", TIMEOUT, async (t) => {
    const s = start(t, kind),
      c = await s.connect(),
      vega = await add(c, "Vega"),
      lyra = await add(c, "Lyra");
    const fail = path.join(s.home, "fail");
    const limit = async (id, words) => {
      fs.writeFileSync(fail, "You've hit your usage limit. Resets in 2h 5m");
      await c.must("send", { id, text: words });
      await turn(s, words);
      await idle(c, id);
      fs.rmSync(fail);
    };
    const waiting = () => timers(c).filter((x) => x.kind === "continue").map((x) => x.toId).sort();
    const before = Date.now();
    await limit(vega, "first job");
    await until(() => waiting().length === 1);
    const wait = 2 * 3600e3 + 5 * 60e3 + 60e3;
    assert.ok(timers(c)[0].at >= before + wait && timers(c)[0].at <= Date.now() + wait);
    assert.equal(timers(c)[0].reset, true);
    await noted(c, vega, "Usage limit reached. Continuing automatically in 126 min (try 1 of 3)");
    await limit(lyra, "second job");
    await until(() => waiting().length === 2);
    await c.must("cancelResume", { id: vega });
    await until(() => waiting().join() === lyra);
    await c.must("resumeRule", { id: lyra, on: false });
    await until(() => waiting().length === 0);
    await limit(lyra, "third job");
    await noted(c, lyra, "off for Lyra");
    assert.deepEqual(waiting(), []);
    await c.must("resumeRule", { id: lyra, on: true });
    await until(() => !("resumeAfterReset" in read(s, "workspace.json").panes.find((p) => p.id === lyra)));
    await c.must("setting", { resumeAfterReset: false });
    await c.must("resumeRule", { id: vega, on: true });
    await limit(vega, "fourth job");
    await limit(lyra, "fifth job");
    await until(() => waiting().length === 1);
    await noted(c, lyra, "Reply here to continue");
    assert.deepEqual(waiting(), [vega]);
    await c.must("setting", { resumeAfterReset: false });
    assert.deepEqual(waiting(), [vega]);
    await c.must("resumeRule", { id: vega, on: false });
    await until(() => waiting().length === 0);
  });

  test(kind + ": turning off resumes keeps reminders and leaves a full-plan hold without a release time", TIMEOUT, async (t) => {
    const resets = Date.now() + 3600e3;
    const s = start(t, kind, seeded({
      panes: [pane("a1"), pane("a2")],
      timers: [
        { id: "wait", kind: "continue", toId: "a1", at: resets, body: "x", reason: "usage limit reached", attempt: 1 },
        { id: "busy", kind: "continue", toId: "a1", at: resets, body: "x", reason: "Overloaded", attempt: 1 },
        { id: "note", kind: "remind", toId: "a1", at: resets, body: "Resets in 2h" },
      ],
      mail: [mail("parked", "a1", { held: "Plan has 1% left", heldUntil: resets })],
    }));
    const c = await s.connect();
    await c.must("setting", { resumeAfterReset: false });
    await until(() => timers(c).length === 2);
    assert.deepEqual(timers(c).map((x) => x.id).sort(), ["busy", "note"]);
    await until(() => letter(c, (m) => m.id === "parked").heldUntil === undefined);
    await c.must("assign", { to: "a1", text: "still here" });
    await turn(s, "still here");
    await idle(c, "a1");
    assert.equal(turns(s, "body of parked").length, 0);
    plan(s, 100);
    await tool(ticket(s, "still here"), { action: "send", to: "Agent a2", message: "no release time" });
    const held = await until(() => letter(c, (m) => m.body === "no release time" && m.held));
    assert.match(held.held, /Plan has 0% left/);
    assert.equal(held.heldUntil, undefined);
  });

  test(kind + ": a stop by the user, a clean turn and a sign-in error schedule nothing", TIMEOUT, async (t) => {
    const s = start(t, kind),
      c = await s.connect(),
      id = await add(c, "Vega");
    await c.must("send", { id, text: "clean work" });
    await idle(c, id);
    await c.must("send", { id, text: "stop me hang-never" });
    await turn(s, "stop me");
    await c.must("stop", { id });
    await idle(c, id);
    await c.must("send", { id, text: "explode" });
    await noted(c, id, "Not resumed automatically");
    await idle(c, id);
    assert.deepEqual(timers(c), []);
  });

  test(kind + ": results of parallel tasks arrive together, and a long sibling does not hold back a finished one", TIMEOUT, async (t) => {
    const s = start(t, kind),
      c = await s.connect(),
      vega = await add(c, "Vega"),
      lyra = await add(c, "Lyra", "haiku"),
      nova = await add(c, "Nova", "haiku");
    const delegate = async (words, gates) => {
      const key = await running(s, c, vega, words);
      for (const [to, gate] of [["Lyra", gates[0]], ["Nova", gates[1]]]) await tool(key, { action: "delegate", to, message: "do part hang-" + gate });
      for (const gate of gates) await turn(s, "hang-" + gate);
      release(s, words.split("hang-")[1]);
      await idle(c, vega);
    };
    const results = () => got(s).filter((l) => l.got.includes("result of the task"));
    await delegate("first round hang-main", ["quick", "quicker"]);
    release(s, "quick");
    await idle(c, lyra);
    release(s, "quicker");
    await turn(s, "result of the task");
    await idle(c, vega);
    assert.equal(results().length, 1);
    assert.match(results()[0].got, /Lyra/);
    assert.match(results()[0].got, /Nova/);
    await delegate("second round hang-again", ["fast", "slow"]);
    const released = Date.now();
    release(s, "fast");
    await until(() => results().length === 2, 30000);
    assert.ok(results()[1].at - released >= 10000, results()[1].at - released);
    assert.match(results()[1].got, /Lyra/);
    assert.doesNotMatch(results()[1].got, /Nova/);
    release(s, "slow");
    await until(() => results().length === 3, 30000);
    await idle(c, vega);
    await idle(c, nova);
  });

  test(kind + ": a waiting delegate gets the answer in the same call, or the queued task when it cannot", TIMEOUT, async (t) => {
    const s = start(t, kind),
      c = await s.connect(),
      vega = await add(c, "Vega"),
      lyra = await add(c, "Lyra", "haiku"),
      nova = await add(c, "Nova", "haiku");
    const key = await running(s, c, vega, "lead hang-main");
    const ask = (to, message) => tool(key, { action: "delegate", to, message, wait: true });
    const answered = await ask("Lyra", "quick question");
    assert.ok(answered.receipt);
    assert.equal(answered.from, "Lyra");
    assert.match(answered.answer, /^echo: /);
    await idle(c, lyra);
    await c.must("send", { id: lyra, text: "occupied hang-lyra" });
    await turn(s, "occupied hang-lyra");
    assert.equal((await ask("Lyra", "while you are busy")).queued, true);
    await c.must("setting", { wakeLimits: { concurrent: 1 } });
    await tool(key, { action: "send", to: "Nova", message: "fill the slot hang-slot" });
    await turn(s, "hang-slot");
    await c.must("addAgent", { name: "Iris", provider: "claude", model: "haiku" });
    assert.equal((await ask("Iris", "no capacity")).queued, true);
    release(s, "slot");
    await idle(c, nova);
    await c.must("setting", { wakeLimits: { concurrent: 6 } });
    await turn(s, "no capacity");
    plan(s, 99);
    assert.equal((await ask("Nova", "plan is spent")).queued, true);
    await until(() => letter(c, (m) => m.body === "plan is spent")?.held);
    plan(s, 0);
    const paused = ask("Nova", "answer later hang-pause");
    await turn(s, "hang-pause");
    await c.must("setting", { autoWake: false });
    assert.equal((await paused).queued, true);
    release(s, "pause");
    await idle(c, nova);
    await c.must("setting", { autoWake: true });
    const stopped = ask("Nova", "never mind hang-end");
    await turn(s, "hang-end");
    await c.must("stop", { id: vega });
    assert.equal((await stopped).queued, true);
    release(s, "end");
    release(s, "lyra");
  });

  test(kind + ": a second opinion is one fresh read-only turn per advisor, on Claude and Codex", TIMEOUT, async (t) => {
    const s = start(t, kind),
      c = await s.connect(),
      vega = await add(c, "Vega"),
      vesper = await add(c, "Vesper"),
      orion = await add(c, "Orion", "", "codex");
    const key = await running(s, c, vega, "decide hang-main");
    const ask = (to, message = "Review the assumption.") => tool(key, { action: "consult", to, message });
    const before = starts(s).length;
    const claude = await ask("Vesper");
    assert.equal(claude.advisor, "Vesper");
    assert.match(claude.answer, /^echo: Give Vega/);
    const args = starts(s).at(-1).start;
    assert.equal(starts(s).length, before + 1);
    assert.ok(args.includes("--no-session-persistence"));
    assert.ok(!args.includes("--resume"));
    assert.ok(!args.includes("fast"));
    assert.deepEqual(await ask("Orion"), { advisor: "Orion", answer: "Codex advice" });
    const codex = fakeLog(s.home, "codex");
    assert.equal(codex.find((l) => l.method === "thread/start").params.config.sandbox_mode, "read-only");
    assert.ok(!codex.some((l) => l.method === "thread/resume"));
    assert.ok(!codex.some((l) => l.params?.serviceTier));
    for (const to of ["Vesper", "Orion"]) await assert.rejects(ask(to), /One consultation/);
    for (const id of [vesper, orion]) assert.equal((await items(c, id)).busy, false);
    release(s, "main");
  });

  test(kind + ": a second opinion is refused when it cannot be given, and stopping it frees the advisor", TIMEOUT, async (t) => {
    const s = start(t, kind),
      c = await s.connect(),
      vega = await add(c, "Vega"),
      vesper = await add(c, "Vesper"),
      lyra = await add(c, "Lyra");
    const key = await running(s, c, vega, "decide hang-main");
    const ask = (to, message = "Review the assumption.") => tool(key, { action: "consult", to, message });
    await assert.rejects(ask("Nobody"), /No other agent/);
    await assert.rejects(ask("Vesper", " "), /self-contained question/);
    await c.must("send", { id: lyra, text: "occupied hang-lyra" });
    await turn(s, "occupied hang-lyra");
    await assert.rejects(ask("Lyra"), /busy/);
    release(s, "lyra");
    const pending = ask("Vesper", "Think hard hang-advice").then(() => null, (error) => error);
    await turn(s, "hang-advice");
    await c.must("setting", { consults: false });
    assert.match((await pending)?.message, /stopped/i);
    await assert.rejects(ask("Vesper"), /turned off/);
    await c.must("send", { id: vesper, text: "free again" });
    await turn(s, "free again");
    await idle(c, vesper);
    release(s, "main");
  });

  test(kind + ": inline work checks permission, size, ambiguity and capacity, and frees the worker after any failure", TIMEOUT, async (t) => {
    const s = start(t, kind),
      c = await s.connect(),
      vega = await add(c, "Vega"),
      vesper = await add(c, "Vesper", "haiku"),
      lyra = await add(c, "Lyra", "haiku"),
      orion = await add(c, "Orion", "", "codex");
    const key = await running(s, c, vega, "lead hang-main");
    const inline = (to, message = "Small question.") => tool(key, { action: "delegate", inline: true, to, message });
    const answer = await inline("Vesper");
    assert.equal(answer.from, "Vesper");
    assert.match(answer.answer, /^echo: Small question/);
    assert.ok(!starts(s).at(-1).start.includes("--no-session-persistence"));
    await assert.rejects(inline("haiku"), /Vesper, Lyra/);
    await assert.rejects(inline("Orion"), /requires a Claude agent/);
    await assert.rejects(inline("Vesper", "a".repeat(4001)), /4,000/);
    await assert.rejects(inline("Vesper", "answer at length"), /3,200/);
    assert.equal((await inline("Vesper")).from, "Vesper");
    const binary = path.join(s.home, ".local", "bin", "claude"),
      good = fs.readFileSync(binary, "utf8");
    fs.writeFileSync(binary, "#!/nonexistent/interpreter\n");
    await assert.rejects(inline("Vesper"));
    fs.writeFileSync(binary, good);
    assert.equal((await inline("Vesper")).from, "Vesper");
    plan(s, 75);
    await c.must("setting", { wakeLimits: { plan: 75, concurrent: 1 } });
    await assert.rejects(inline("Vesper"), /Plan/);
    plan(s, 0);
    await tool(key, { action: "send", to: "Lyra", message: "fill the slot hang-slot" });
    await turn(s, "hang-slot");
    await assert.rejects(inline("Vesper"), /Automatic turns are busy/);
    await assert.rejects(inline("Lyra"), /busy/);
    release(s, "slot");
    await idle(c, lyra);
    await c.must("assignRule", { id: vega, rule: "solo" });
    await assert.rejects(inline("Vesper"), /solo/);
    release(s, "main");
    for (const id of [vesper, orion]) assert.equal((await items(c, id)).busy, false);
  });

  test(kind + ": inline work stops at two levels of delegation", TIMEOUT, async (t) => {
    const s = start(t, kind, seeded({
      panes: [pane("a1"), pane("a2", { model: "haiku" })],
      mail: [mail("deep", "a1", { kind: "task", depth: 2, body: "deep task hang-deep" })],
    }));
    await s.connect();
    await turn(s, "hang-deep");
    await assert.rejects(tool(ticket(s, "hang-deep"), { action: "delegate", inline: true, to: "Agent a2", message: "one more level" }), /two levels/);
    release(s, "deep");
  });
}
