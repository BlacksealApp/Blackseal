require("../scripts/strip.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { fakeHome } = require("./fakes.cjs");

test("a temporary home outlives every final write and is removed after shutdown", async (t) => {
  for (const writes of [0, 1, 5]) {
    let home, complete = false;
    await t.test(String(writes), (child) => {
      home = fakeHome(child, async () => {
        const { environment } = require("../core/env.cjs");
        const env = environment({ data: path.join(home, "data"), home });
        assert.equal(env.binary("agy"), path.join(home, ".local/bin/agy"));
        for (let i = 0; i < writes; i++) await fs.promises.writeFile(path.join(home, "state"), String(i));
        complete = true;
      });
    });
    assert.ok(complete);
    assert.ok(!fs.existsSync(home));
  }
});

test("concurrent startup and retries use one listener and one hello per attempt", async () => {
  let listeners = 0, calls = 0, ready = 0, receive, locked = true;
  global.window = { desk: {
    listen(fn) { listeners++; receive = fn; },
    async action(op) {
      calls++;
      assert.equal(op, "hello");
      await Promise.resolve();
      if (locked) throw Error("locked");
      const state = { agents: [] };
      receive("connection", { connected: true, state });
      return { state, version: "test" };
    },
  } };
  try {
    const store = await import("../ui/js/store.js");
    store.on("ready", () => ready++);
    for (const count of [1, 2, 8, 32]) {
      for (locked of [true, false]) {
        const before = calls;
        const results = await Promise.allSettled(Array.from({ length: count }, store.connect));
        assert.ok(results.every(r => r.status === (locked ? "rejected" : "fulfilled")));
        assert.equal(calls, before + 1);
        assert.equal(store.desk.connected, !locked);
        assert.equal(listeners, 1);
      }
      receive("connection", { connected: false });
    }
    assert.equal(ready, 4);
  } finally {
    delete global.window;
  }
});

test("a delayed hello cannot undo a newer disconnect, snapshot or patch", async () => {
  let receive, resolve, listeners = 0;
  global.window = { desk: {
    listen(fn) { listeners++; receive = fn; },
    action() { return new Promise(done => { resolve = done; }); },
  } };
  try {
    const store = await import("../ui/js/store.js?ordering");
    const state = (ids) => ({ agents: ids.map(id => ({ id, roles: [] })), live: {}, mail: [] });
    const events = {
      up: () => receive("connection", { connected: true, state: state(["a", "b"]) }),
      down: () => receive("connection", { connected: false }),
      patch: () => receive("state", state(["b", "a"])),
    };
    let ready = 0;
    store.on("ready", () => ready++);
    for (const first of ["up", "down"]) {
      for (const second of ["up", "down", "patch"]) {
        for (const third of ["up", "down", "patch"]) {
          const trace = [first, second, third];
          const before = ready;
          const pending = store.connect();
          for (const event of trace) events[event]();
          resolve({ state: state(["stale"]), version: "test" });
          await pending;
          const last = trace.findLast(e => e !== "patch");
          const connected = last === "up";
          assert.equal(store.desk.connected, connected, trace.join(","));
          assert.equal(ready - before, Number(connected), trace.join(","));
          if (connected) assert.deepEqual(store.agents().map(a => a.id), third === "patch" ? ["b", "a"] : ["a", "b"], trace.join(","));
          events.down();
        }
      }
    }
    assert.equal(listeners, 1);
  } finally {
    delete global.window;
  }
});

test("reordering preserves panel, task, question and draft ownership by permanent ID", async () => {
  let receive;
  const ids = ["a", "b", "c", "d"];
  const rows = order => order.map(id => ({ id, roles: [], name: "Agent " + id }));
  global.window = { desk: {
    listen(fn) { receive = fn; },
    async action() { return { state: { agents: rows(ids) } }; },
  } };
  function* permutations(items) {
    if (!items.length) yield [];
    for (const head of items)
      for (const tail of permutations(items.filter(id => id !== head))) yield [head, ...tail];
  }
  try {
    const { connect, ui, agent, questions, desk } = await import("../ui/js/store.js?ownership");
    await connect();
    for (const id of ids) {
      ui.task.to = ui.agent = id;
      ui.panels = [id];
      ui.drafts[id] = { text: id };
      const letter = { id: "q" + id, fromId: id, kind: "question", at: ids.indexOf(id) };
      receive("mail", { set: [letter, letter], drop: [] });
      for (const order of permutations(ids)) {
        receive("state", { agents: rows(order) });
        assert.equal(agent(ui.task.to).name, "Agent " + id);
        assert.deepEqual(ui.panels, [id]);
        assert.equal(ui.drafts[ui.agent].text, id);
        assert.deepEqual(questions(id), [letter]);
      }
    }
    assert.deepEqual(desk.mail.map(m => m.fromId), ids.toReversed());
    receive("state", { agents: rows(ids.slice(0, -1)) });
    assert.equal(ui.task.to, null);
    assert.equal(ui.agent, null);
    assert.deepEqual(ui.panels, []);
    receive("mail", { set: [], drop: desk.mail.map(m => m.id) });
    assert.deepEqual(desk.mail, []);
  } finally {
    delete global.window;
  }
});
