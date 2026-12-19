const test = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path");
const { openStore } = require("../core/store.cjs");
const wakes = require("../core/wakes.cjs");
const { fakeHome } = require("./fakes.cjs");

function fixture(t) {
  const data = path.join(fakeHome(t), "data"), sent = [];
  const boot = () => {
    const store = openStore(data);
    const desk = {
      ...store, save() {}, jobs: new Map(), sync() {}, launch: { chatty: () => true },
      usage: { planUsed: () => 0, overBudget: () => false },
      chats: { send(id, { wake }) { sent.push(wake.id); } },
    };
    const service = wakes(desk);
    t.after(() => service.stop());
    return { ...store, desk, service };
  };
  const first = boot();
  first.state.panes.push({ id: "a1", name: "Vega", provider: "claude" });
  first.state.wakesSince = Date.now() - 10000;
  first.flush();
  return { first, boot, sent, data };
}

test("acknowledged reminder survives restart before the normal save delay", t => {
  const { first, boot } = fixture(t);
  first.service.schedule({ kind: "remind", toId: "a1", at: Date.now() + 60000, body: "review" });
  assert.deepEqual(boot().state.timers, first.state.timers);
});

for (const kind of ["remind", "continue"]) {
  for (const point of ["before", "during", "after"]) {
    test(kind + " is dispatched once across restart " + point + " provider acceptance", t => {
      const { first, boot, sent } = fixture(t);
      first.service.schedule({ kind, toId: "a1", at: Date.now() - 1, body: "review" });
      first.flush();
      first.service.fireTimers();
      const id = first.state.mail[0].id;
      if (point !== "before") first.service.pump();
      if (point === "after") {
        first.service.claimed("a1", id, false);
        first.flush();
      }
      first.service.stop();
      const next = boot();
      next.service.resumeWaiting();
      next.service.fireTimers();
      next.service.pump();
      assert.deepEqual(sent, [id]);
      assert.equal(next.state.mail.length, 1);
      if (point === "during") assert.match(next.state.mail[0].held, /delivery/i);
    });
  }
}

test("a failed reminder write cannot leave a hidden timer", t => {
  const { first } = fixture(t);
  first.desk.flush = () => { throw Error("disk full"); };
  assert.throws(() => first.service.schedule({ kind: "remind", toId: "a1", at: Date.now(), body: "review" }), /disk full/);
  assert.deepEqual(first.state.timers, []);
});

test("a crash between the mail and workspace writes preserves a single scheduled message", t => {
  const { first, boot, sent } = fixture(t);
  first.service.schedule({ kind: "remind", toId: "a1", at: Date.now() - 1, body: "review" });
  first.service.fireTimers();
  const fs = require("node:fs"), rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (source, target) => {
    if (path.basename(target) === "workspace.json") throw Error("interrupted");
    rename(source, target);
  });
  assert.throws(first.flush, /interrupted/);
  fault.mock.restore();
  first.service.stop();
  const next = boot();
  assert.equal(next.state.mail[0].id, next.state.timers[0].id);
  next.service.resumeWaiting();
  next.service.fireTimers();
  next.service.pump();
  assert.deepEqual(sent, [first.state.mail[0].id]);
  assert.equal(next.state.mail.length, 1);
  assert.equal(next.state.timers.length, 0);
});

test("missing or corrupt mail cannot replay a recovered pending reminder", t => {
  for (const missing of [false, true]) {
    const { first, boot, sent, data } = fixture(t);
    first.service.schedule({ kind: "remind", toId: "a1", at: Date.now() - 1, body: "review" });
    first.service.fireTimers();
    first.flush();
    first.service.stop();
    const file = path.join(data, "mail.json");
    const fs = require("node:fs");
    if (missing) fs.renameSync(file, file + ".lost");
    else fs.writeFileSync(file, "[");
    const next = boot();
    next.service.resumeWaiting();
    next.service.fireTimers();
    next.service.pump();
    assert.deepEqual(sent, []);
    assert.match(next.state.mail[0].held, /review/i);
    next.service.release(next.state.mail[0].id);
    assert.equal(sent.length, 1);
  }
});
