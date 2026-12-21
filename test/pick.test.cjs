const test = require("node:test"),
  assert = require("node:assert/strict");
const { choose, parseReply } = require("../core/pick.cjs");

const agent = (name, extra = {}) => ({
  id: name.toLowerCase(),
  name,
  roles: [],
  tier: 2,
  near: 0,
  busy: 0,
  full: false,
  order: 0,
  ...extra,
});

test("no candidates gives no choice", () => {
  assert.equal(choose({ text: "anything", candidates: [] }), null);
});

test("naming an agent at the start of the task wins", () => {
  const candidates = [agent("Vega", { order: 0 }), agent("Lyra", { order: 1, roles: ["engineer"] })];
  assert.deepEqual(choose({ text: "Vega, fix the crash", candidates }), {
    id: "vega",
    why: "You named Vega",
    sure: true,
  });
  assert.equal(choose({ text: "@vega: look", candidates }).id, "vega");
  assert.equal(choose({ text: "Fix the crash in the parser and ".repeat(3) + "Vega, thanks", candidates }).id, "lyra");
  assert.equal(choose({ text: "Vega is a fine name, fix the crash", candidates }).id, "lyra");
});

test("a role that matches the work is a sure pick, free before busy, lower tier before higher", () => {
  const candidates = [
    agent("Busy", { roles: ["engineer"], busy: 1, order: 0 }),
    agent("Big", { roles: ["engineer"], tier: 3, order: 1 }),
    agent("Small", { roles: ["engineer"], tier: 1, order: 2 }),
    agent("Writer", { roles: ["writer"], order: 3 }),
  ];
  const got = choose({ text: "Fix the login bug", candidates });
  assert.equal(got.id, "small");
  assert.equal(got.sure, true);
  assert.match(got.why, /Engineer work · free now/);
  assert.equal(choose({ text: "Update the readme", candidates }).id, "writer");
});

test("a custom role tag matches when the task mentions it", () => {
  const candidates = [agent("A"), agent("Pat", { roles: ["legal"], order: 1 })];
  assert.equal(choose({ text: "Check the legal wording", candidates }).id, "pat");
});

test("an agent at its limit is skipped and the skip is explained", () => {
  const candidates = [
    agent("Full", { roles: ["engineer"], full: true, order: 0 }),
    agent("Next", { roles: ["engineer"], order: 1 }),
  ];
  const got = choose({ text: "implement the feature", candidates });
  assert.equal(got.id, "next");
  assert.match(got.why, /Full is at its limit/);
});

test("with no role match the lead plans it, unsure", () => {
  const candidates = [agent("A", { order: 0 }), agent("Boss", { roles: ["lead"], order: 1 })];
  const got = choose({ text: "hmm do something", candidates });
  assert.equal(got.id, "boss");
  assert.equal(got.sure, false);
  assert.match(got.why, /lead can plan it/);
});

test("with no lead the strongest free agent wins, nearest folder first", () => {
  const candidates = [
    agent("Low", { tier: 1, order: 0 }),
    agent("Far", { tier: 3, order: 1 }),
    agent("Near", { tier: 3, near: 1, order: 2 }),
    agent("Taken", { tier: 3, near: 1, busy: 1, order: 3 }),
  ];
  const got = choose({ text: "hmm do something", candidates });
  assert.equal(got.id, "near");
  assert.equal(got.sure, false);
  assert.match(got.why, /Strongest available · free now/);
});

test("if everyone is full it still picks someone", () => {
  const candidates = [agent("A", { full: true }), agent("B", { full: true, order: 1, tier: 3 })];
  assert.equal(choose({ text: "hmm", candidates }).id, "b");
});

test("parseReply reads the agent number and a short reason", () => {
  assert.deepEqual(parseReply("2 Best fit for the UI", 3), { index: 1, why: "Best fit for the UI" });
  assert.deepEqual(parseReply("  1: idle and nearby\nextra line", 3), { index: 0, why: "idle and nearby" });
  assert.deepEqual(parseReply("3", 3), { index: 2, why: "" });
  assert.equal(parseReply("2 " + "x".repeat(300), 3).why.length, 120);
});

test("parseReply rejects numbers out of range and text without one", () => {
  for (const reply of ["0 nothing", "4 too far", "Vega is best", "", null, undefined, "-1 no"])
    assert.equal(parseReply(reply, 3), null, String(reply));
});

test("a role may have any name, including one every object has", () => {
  const field = [{ id: "a", name: "A", roles: ["constructor", "toString"], tier: 2, order: 0 }];
  assert.equal(choose({ text: "hmm", candidates: field }).id, "a");
  assert.match(choose({ text: "ask the constructor", candidates: field }).why, /Constructor work/);
});
