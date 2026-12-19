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
