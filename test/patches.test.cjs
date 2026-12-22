require("../scripts/strip.cjs");
const test = require("node:test"), assert = require("node:assert/strict");
const { makeDesk, fakeClaude } = require("./fakes.cjs");

test("mail and preferences converge after every batching of three inserts, edits or drops", async t => {
  const { desk, events } = makeDesk(t, fakeClaude);
  desk.begin();
  let receive;
  const snapshot = () => structuredClone(desk.snapshot());
  global.window = { desk: {
    listen(fn) { receive = fn; },
    async action() { return { state: snapshot() }; },
  } };
  t.after(() => { delete global.window; });
  const store = await import("../ui/js/store.js");
  await store.connect();
  const flush = trace => {
    desk.publish();
    for (const { event, value } of events.splice(0)) receive(event, structuredClone(value));
    const fresh = snapshot();
    for (const key of ["mail", "prefs"]) assert.deepEqual(store.desk[key], fresh[key], trace + " " + key);
  };
  let id = 0;
  for (let sequence = 0; sequence < 64; sequence++) {
    for (let mask = 0; mask < 4; mask++) {
      const mail = desk.state.mail = [];
      flush("reset");
      let trace = "";
      for (let step = 0; step < 3; step++) {
        const op = (sequence >> (step * 2)) & 3;
        trace += ["insert ", "earlier ", "edit ", "drop "][op];
        if (op < 2) mail.unshift({ id: String(++id), at: 10 - op, read: false });
        if (op === 2 && mail.length) mail.at(-1).read = !mail.at(-1).read;
        if (op === 3) mail.pop();
        desk.state.prefs = { sounds: Boolean(op & 1) };
        if (step === 2 || mask & (1 << step)) {
          flush(trace);
          trace += "| ";
        }
      }
    }
  }
});

test("a short-lived presence pulse cannot survive a return to the previous published state", async t => {
  const { desk, events } = makeDesk(t, fakeClaude);
  desk.begin();
  const { id } = await desk.ops.run("addAgent", { name: "Vega", provider: "claude" });
  desk.publish();
  events.length = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  desk.jobs.set(id, { advisor: true });
  desk.pulse(id);
  t.mock.timers.tick(150);
  assert.equal(events.find(e => e.event === "live")?.value.status, "working");
  desk.jobs.delete(id);
  desk.publish();
  const live = {};
  for (const { event, value } of events) {
    if (event === "live") {
      const { agent, ...rest } = value;
      live[agent] = rest;
    } else if (event === "state" && value.live) Object.assign(live, value.live);
  }
  assert.deepEqual(live, desk.snapshot().live);
});
