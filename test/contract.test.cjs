require("../scripts/strip.cjs");
const test = require("node:test"),
  fs = require("node:fs"),
  path = require("node:path"),
  http = require("node:http"),
  assert = require("node:assert/strict"),
  { frames, send } = require("../core/wire.cjs"),
  { until, fakeLog } = require("./fakes.cjs"),
  Transcript = require("../ui/js/transcript.js"),
  { SERVICES, service } = require("./services.cjs");

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const random = (seed) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const JUNK = [undefined, null, 0, -1, 1e999, "", "x", "\u2028\ud800", true, [], [null], {}, { id: null }, "__proto__", "constructor"];

const OPS = {
  addAgent: (g) => ({ name: g.word(), provider: g.one(["claude", "shell", "command"]), command: "cat", tier: g.one([1, 2, 3]), assign: g.one(["any", "solo"]) }),
  removeAgent: (g) => ({ id: g.agent() }),
  renameAgent: (g) => ({ id: g.agent(), name: g.word() }),
  model: (g) => ({ id: g.agent(), model: g.one(["opus", "sonnet", ""]), effort: g.one(["low", "high", ""]) }),
  look: (g) => ({ id: g.agent(), look: g.one([null, { icon: "star" }, { color: "#ff0000" }]) }),
  level: (g) => ({ id: g.agent(), tier: g.one([0, 1, 2, 3]) }),
  assignRule: (g) => ({ id: g.agent(), rule: g.one(["any", "same", "below", "solo", "none"]) }),
  resumeRule: (g) => ({ id: g.agent(), on: g.flag() }),
  roles: (g) => ({ id: g.agent(), roles: [g.word(), "reviewer"] }),
  createRole: (g) => ({ name: g.word().toLowerCase() }),
  saveRole: (g) => ({ name: g.word().toLowerCase(), text: g.word() }),
  removeRole: (g) => ({ name: g.word().toLowerCase() }),
  docketAdd: (g) => ({ text: g.word() }),
  docketMark: (g) => ({ id: g.item(), to: g.one(["doing", "done", "open"]) }),
  docketEdit: (g) => ({ id: g.item(), text: g.word() }),
  docketRemove: (g) => ({ id: g.item() }),
  docketClear: () => ({}),
  pref: (g) => ({ key: g.word(), value: g.one([null, 1, { a: [g.word()] }]) }),
  setting: (g) => ({ [g.one(["autoWake", "consults", "delegateSame", "delegateUp", "escStops", "usagePilot", "resumeAfterReset"])]: g.flag(), handoffPercent: g.one([undefined, 10, 70, 99]) }),
  setKeybind: (g) => ({ id: g.word(), combo: g.word() }),
  resetKeybinds: () => ({}),
  openrouterBudget: (g) => ({ amount: g.one([0, 5, -1]), period: g.one(["day", "month"]) }),
  used: (g) => ({ id: g.agent() }),
  assign: (g) => ({ text: g.word(), to: g.agent() }),
  markRead: (g) => ({ ids: [g.mail()], read: g.flag() }),
  archive: (g) => ({ ids: [g.mail()], on: g.flag() }),
  removeMail: (g) => ({ ids: [g.mail()] }),
  snapshot: () => ({}),
  nonsense: () => ({}),
};
const WORDS = ["Vega", "Lyra", "Orion", "Mira", "Rigel", "Atlas", "Nova"];

function generator(next, model) {
  const one = (list) => list[Math.floor(next() * list.length)];
  const g = {
    one,
    flag: () => next() < 0.5,
    word: () => one(WORDS),
    agent: () => one(model.agents)?.id ?? "gone",
    mail: () => one(model.mail)?.id ?? "gone",
    item: () => one(model.docket || [])?.id ?? 999,
  };
  return () => {
    const op = model.agents.length < 2 && next() < 0.5 ? "addAgent" : one(Object.keys(OPS));
    const args = next() < 0.12 ? one(JUNK) : OPS[op](g);
    if (args && typeof args === "object" && !Array.isArray(args) && next() < 0.08) {
      const key = one(Object.keys(args));
      if (key) args[key] = one(JUNK);
    }
    return [op, args];
  };
}

const steady = ({ usage, recovered, mailDamage, brainMissing, ...views }) => ({ ...views, mail: views.mail.toSorted((a, b) => (a.id < b.id ? -1 : 1)) });
const agree = async (c, trace) => {
  let fresh;
  try {
    await until(async () => {
      fresh = steady(await c.must("snapshot"));
      try {
        assert.deepEqual(steady(c.model), fresh);
        return true;
      } catch {}
    }, 3000);
  } catch {
    assert.deepEqual(steady(c.model), fresh, trace);
  }
};
const lasting = (s) => ({
  agents: s.agents.map(({ running, terminal, context, plan, last, usedAt, ...a }) => a),
  docket: s.docket,
  settings: s.settings,
  prefs: s.prefs,
  roles: s.roles,
  mail: s.mail.map(({ id, title, body, read, archived }) => ({ id, title, body, read, archived: !!archived })),
});

for (const kind of Object.keys(SERVICES)) {
  for (const [mail, files, expected] of [
    ["healthy", { "mail.json": "[]" }, /^undefined$/],
    ["missing", { "mail.json.backup": "[]" }, /^null$/],
    ["damaged", { "mail.json": "[{" }, /^"mail\.damaged-.+\.json"$/],
  ])
    test(`${kind}: ${mail} mail is reported as ${mail}`, async (t) => {
      const s = service(t, kind, { state: {} });
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(s.data, name), text, { mode: 0o600 });
      const c = await s.connect();
      assert.match(String(JSON.stringify(c.model.mailDamage)), expected);
    });

  test(kind + ": every request is answered once and a window that applies events matches a fresh one", async (t) => {
    const s = service(t, kind),
      c = await s.connect();
    for (let seed = 1; seed <= 12; seed++) {
      const next = random(seed * 7919),
        make = generator(next, c.model),
        trace = [];
      for (let step = 0; step < 25; step++) {
        const [op, args] = make();
        trace.push(op + " " + JSON.stringify(args));
        const reply = await c.call(op, args);
        assert.ok(!reply.lost, "lost the service after " + trace.join("\n"));
        assert.ok("result" in reply !== "error" in reply, trace.at(-1));
      }
      await agree(c, "seed " + seed + "\n" + trace.join("\n"));
    }
    assert.ok([...c.replies.values()].every((n) => n === 1));
  });

  test(kind + ": a window that joins while a change waits to be sent still sees it undone", async (t) => {
    const s = service(t, kind),
      first = await s.connect();
    for (let round = 0; round < 8; round++) {
      await first.must("pref", { key: "Vega", value: null });
      await wait(80);
      first.call("pref", { key: "Vega", value: round + 1 });
      const joined = await s.connect();
      await joined.must("pref", { key: "Vega", value: null });
      await wait(80);
      assert.deepEqual(joined.model.prefs, (await s.connect()).model.prefs);
    }
  });

  test(kind + ": a change that was answered survives the service being killed", async (t) => {
    const s = service(t, kind);
    let c = await s.connect();
    for (let seed = 1; seed <= 8; seed++) {
      const make = generator(random(seed * 104729), c.model),
        trace = [];
      for (let step = 0; step < 6; step++) {
        const [op, args] = make();
        if (op === "assign") continue;
        trace.push(op + " " + JSON.stringify(args));
        await c.call(op, args);
      }
      const before = lasting(await c.must("snapshot"));
      await c.must("pref", { key: "last", value: seed });
      await s.kill();
      c = await s.connect();
      assert.deepEqual(lasting(c.model), { ...before, prefs: { ...before.prefs, last: seed } }, "seed " + seed + "\n" + trace.join("\n"));
    }
  });

  test(kind + ": no message from a window stops the service or goes unanswered", async (t) => {
    const s = service(t, kind),
      c = await s.connect(),
      { pid } = await c.must("status");
    for (const junk of ["null", "7", '"x"', "[]", "{", "{}", '{"hello":null}', '{"hello":7}', '{"answer":{}}', "\u2028"]) {
      const stranger = await s.raw();
      stranger.on("error", () => {});
      stranger.write(junk + "\n");
      const friend = await s.connect();
      friend.socket.write(junk + "\n" + JSON.stringify({ id: 900, op: "status" }) + "\n");
      await until(() => friend.replies.get(900) || friend.socket.destroyed, 2000).catch(() => assert.fail("no answer after " + junk));
      stranger.destroy();
      friend.socket.destroy();
    }
    assert.equal((await c.must("status")).pid, pid);
    const log = require("node:fs").readFileSync(require("node:path").join(s.data, "daemon.log"), "utf8");
    assert.doesNotMatch(log, /TypeError|ReferenceError/);
  });

  test(kind + ": services started together over a dead socket leave exactly one", async (t) => {
    const s = service(t, kind);
    for (let round = 0; round < 6; round++) {
      await s.connect();
      await s.kill();
      const pids = await s.race(6);
      await s.connect();
      await until(() => pids.filter(s.alive).length <= 1, 15000);
      assert.deepEqual(pids.filter(s.alive), [s.pid()]);
    }
  });

  test(kind + ": a start that finishes after its agent was deleted or taken runs nothing", async (t) => {
    const s = service(t, kind),
      c = await s.connect(),
      held = [];
    const server = http.createServer((_, reply) => held.push(reply));
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => server.close() && server.closeAllConnections());
    const add = async (name) => (await c.must("addAgent", { name, provider: "local", model: "m", url: "http://127.0.0.1:" + server.address().port })).id;
    const asked = async (op, args) => {
      const before = held.length,
        reply = c.call(op, args);
      await until(() => held.length > before);
      return { reply, release: () => held.at(before).end("ok") };
    };
    for (const [op, args] of [["startTerminal", { cols: 80, rows: 24 }], ["send", { text: "hello" }]]) {
      const id = await add("Vega"),
        start = await asked(op, { id, ...args });
      await c.must("removeAgent", { id });
      start.release();
      assert.equal((await start.reply).error, "That agent was deleted.");
    }
    const id = await add("Vega"),
      chat = await asked("send", { id, text: "hello" }),
      terminal = await asked("startTerminal", { id, cols: 80, rows: 24 });
    terminal.release();
    assert.equal((await terminal.reply).error, undefined);
    chat.release();
    assert.equal((await chat.reply).error, "End Vega's terminal session to chat.");
    const starts = () => fakeLog(s.home).filter((l) => l.start).length;
    await until(starts);
    assert.equal(starts(), 1);
  });

  test(kind + ": a window that follows a chat by its events matches a fresh open, and a dropped connection never repeats a send", async (t) => {
    const s = service(t, kind),
      watcher = await s.connect(),
      { id } = await watcher.must("addAgent", { name: "Vega", provider: "claude", tier: 1, assign: "any" }),
      base = await watcher.must("openChat", { id }),
      texts = [];
    let c = await s.connect();
    for (let n = 0; n < 6; n++) {
      const text = (n % 3 ? "" : "slow ") + "message " + n;
      texts.push(text);
      if (n % 2) {
        send(c.socket, { id: 1, op: "send", args: { id, text, client: "c" + n } });
        c.socket.end();
        await c.closed;
        c = await s.connect();
      } else assert.equal((await c.must("send", { id, text, client: "c" + n })).chat, base.chat.id);
    }
    const said = (t, kind) => t.items.filter((i) => i.kind === kind).map((i) => i.text);
    const fresh = await until(async () => {
      const now = await watcher.must("openChat", { id, chat: base.chat.id });
      return !now.transcript.busy && said(now.transcript, "text").length === texts.length && now;
    }, 15000);
    const got = fakeLog(s.home).filter((l) => l.got).map((l) => l.got);
    assert.deepEqual(got.toSorted(), texts.toSorted());
    assert.deepEqual(said(fresh.transcript, "user").toSorted(), texts.toSorted());
    const events = watcher.events.filter((e) => e.event === "chat" && e.value.chat === base.chat.id && e.value.seq > base.seq).map((e) => e.value);
    assert.deepEqual(events.map((e) => e.seq), Array.from({ length: fresh.seq - base.seq }, (_, i) => base.seq + 1 + i));
    const followed = Transcript.create(structuredClone(base.transcript));
    for (const e of events) Transcript.apply(followed, e.kind, e.value, e.at);
    assert.deepEqual(JSON.parse(JSON.stringify(followed)), fresh.transcript);
  });
}
