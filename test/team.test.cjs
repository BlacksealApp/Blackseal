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
