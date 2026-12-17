const test = require("node:test"),
  assert = require("node:assert/strict");
const { team } = require("../core/team.cjs");
const fixture = (jobs = new Map()) => ({
  state: {
    mail: [],
    panes: [{ name: "Astra" }, { name: "Sol" }],
  },
  jobs,
});
test("a send wakes the recipient through the hook", () => {
  const { state, jobs } = fixture();
  const woke = [];
  const r = team(state, jobs, 0, { action: "send", to: 2, message: "hi" }, () => {}, (m) => {
    woke.push(m.to);
    return "queued";
  });
  assert.deepEqual(woke, [1]);
  assert.equal(state.mail[0].wake, true);
  assert.match(r.delivery, /queued/);
});
test("wake=false sends a notice without waking", () => {
  const { state, jobs } = fixture();
  let called = false;
  team(state, jobs, 0, { action: "send", to: 2, message: "fyi", wake: false }, () => {}, () => (called = true));
  assert.equal(called, false);
  assert.equal(state.mail[0].wake, false);
});
test("a reply from a wake turn never wakes anyone (RFC 3834)", () => {
  const { state, jobs } = fixture(new Map([[1, { chat: true, waking: { id: "x" } }]]));
  let called = false;
  const r = team(state, jobs, 1, { action: "send", to: 1, message: "done" }, () => {}, () => (called = true));
  assert.equal(called, false);
  assert.equal(state.mail[0].auto, true);
  assert.match(r.delivery, /notice/);
});

test("remind schedules a wake for the sender, within limits", () => {
  const { state, jobs } = fixture();
  state.panes[0].id = "p0";
  const got = [];
  const schedule = (t) => { state.timers = [...(state.timers || []), t]; got.push(t); };
  const before = Date.now();
  const r = team(state, jobs, 0, { action: "remind", minutes: 20, message: "Check Vesta's emails" }, () => {}, null, schedule);
  assert.equal(r.scheduled, true);
  assert.equal(got[0].kind, "remind");
  assert.equal(got[0].toId, "p0");
  assert.equal(got[0].body, "Check Vesta's emails");
  assert.ok(got[0].at >= before + 20 * 60e3 && got[0].at <= Date.now() + 20 * 60e3);
  assert.throws(() => team(state, jobs, 0, { action: "remind", minutes: 0, message: "x" }, () => {}, null, schedule), /1 to 1440/);
  assert.throws(() => team(state, jobs, 0, { action: "remind", minutes: 2000, message: "x" }, () => {}, null, schedule), /1 to 1440/);
  assert.throws(() => team(state, jobs, 0, { action: "remind", minutes: 5, message: " " }, () => {}, null, schedule), /Say what to do/);
  for (let n = 0; n < 4; n++) team(state, jobs, 0, { action: "remind", minutes: 5, message: "again" }, () => {}, null, schedule);
  assert.throws(() => team(state, jobs, 0, { action: "remind", minutes: 5, message: "one too many" }, () => {}, null, schedule), /already have 5/);
});
