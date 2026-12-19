const test = require("node:test"),
  assert = require("node:assert/strict");
const { team } = require("../core/team.cjs");
const fixture = (jobs = new Map()) => ({
  state: {
    mail: [],
    panes: [
      { id: "a1", name: "Astra" },
      { id: "a2", name: "Sol" },
    ],
  },
  jobs,
});
const call = (f, sender, args, extra = {}) =>
  team({ state: f.state, jobs: f.jobs, sender, args, changed: () => {}, ...extra });

test("a send wakes the recipient through the hook", () => {
  const f = fixture();
  const woke = [];
  const r = call(f, "a1", { action: "send", to: "Sol", message: "hi" }, {
    wake: (m) => {
      woke.push(m.toId);
      return "queued";
    },
  });
  assert.deepEqual(woke, ["a2"]);
  assert.equal(f.state.mail[0].wake, true);
  assert.match(r.delivery, /queued/);
});
test("a legacy wake flag cannot silently suppress a send", () => {
  const f = fixture();
  let called = false;
  call(f, "a1", { action: "send", to: "Sol", message: "fyi", wake: false }, { wake: () => (called = true) });
  assert.equal(called, true);
  assert.equal(f.state.mail[0].wake, true);
});
test("a reply from a wake turn never wakes anyone (RFC 3834)", () => {
  const f = fixture(new Map([["a2", { chat: true, waking: { id: "x" } }]]));
  let called = false;
  const notices = [];
  const r = call(f, "a2", { action: "send", to: "Astra", message: "done" }, {
    wake: () => (called = true),
    notice: m => notices.push(m),
  });
  assert.deepEqual(notices, [f.state.mail[0]]);
  assert.equal(called, false);
  assert.equal(f.state.mail[0].auto, true);
  assert.match(r.delivery, /notice/);
});

test("remind schedules a wake for the sender, within limits", () => {
  const f = fixture();
  const got = [];
  const schedule = (t) => {
    f.state.timers = [...(f.state.timers || []), t];
    got.push(t);
  };
  const remind = (minutes, message) => call(f, "a1", { action: "remind", minutes, message }, { schedule });
  const before = Date.now();
  const r = remind(20, "Check Vesta's emails");
  assert.equal(r.scheduled, true);
  assert.equal(got[0].kind, "remind");
  assert.equal(got[0].toId, "a1");
  assert.equal(got[0].body, "Check Vesta's emails");
  assert.ok(got[0].at >= before + 20 * 60e3 && got[0].at <= Date.now() + 20 * 60e3);
  assert.throws(() => remind(0, "x"), /1 to 1440/);
  assert.throws(() => remind(2000, "x"), /1 to 1440/);
  assert.throws(() => remind(5, " "), /Say what to do/);
  for (let n = 0; n < 4; n++) remind(5, "again");
  assert.throws(() => remind(5, "one too many"), /already have 5/);
});
