const test = require("node:test"),
  assert = require("node:assert/strict");
const { plan, classify, resetWait, RECOVER } = require("../core/recover.cjs");

// Real messages from Antigravity and Claude logs.
const NETWORK = "There was a network issue connecting to the server, please try again.";
const QUOTA = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h28m53s.";
const CRASH = "The session ended. Check sign-in or open the interactive terminal.";

test("a finished turn or one the user stopped is never resumed", () => {
  assert.equal(plan({}).action, "none");
  assert.equal(plan({ error: NETWORK, userStopped: true }).action, "none");
  assert.equal(plan({ stopped: true, userStopped: true }).action, "none");
});

test("a network drop resumes with backoff, three times, then asks the user", () => {
  const waits = [0, 1, 2].map((n) => plan({ error: NETWORK }, n));
  assert.deepEqual(waits.map((p) => [p.action, p.kind, p.attempt]), [
    ["retry", "transient", 1],
    ["retry", "transient", 2],
    ["retry", "transient", 3],
  ]);
  assert.deepEqual(waits.map((p) => p.wait), RECOVER.backoff);
  const done = plan({ error: NETWORK }, 3);
  assert.equal(done.action, "note");
  assert.equal(done.giveUp, true);
});

test("a crash with no error text is transient, not a sign-in problem", () => {
  assert.equal(classify(CRASH).kind, "transient");
  assert.equal(plan({ error: CRASH }).action, "retry");
});

test("a usage limit waits for the reset in the message", () => {
  const p = plan({ error: QUOTA });
  assert.equal(p.kind, "quota");
  assert.equal(p.wait, (3600 + 28 * 60 + 53) * 1000 + RECOVER.quotaSlack);
});

test("a clock-time reset waits until that time", () => {
  const now = new Date(2026, 11, 17, 13, 0, 0).getTime();
  assert.equal(resetWait("You've hit your limit · resets 3pm", now), 2 * 3600e3);
  assert.equal(resetWait("usage limit reached, resets at 12:30 PM", now), 23.5 * 3600e3);
  assert.equal(classify("Claude usage limit reached").kind, "quota");
  assert.equal(classify("Claude usage limit reached").wait, RECOVER.quotaDefault + RECOVER.quotaSlack);
});

test("signed out or a bad model is left for the user", () => {
  for (const e of ["You are not logged into Antigravity.", "401 Unauthorized", "Invalid API key", "model gemini-9 not found"]) {
    const p = plan({ error: e });
    assert.equal(p.action, "note", e);
    assert.match(p.text, /Not resumed/);
  }
});

test("a turn that stopped without an error is resumed as transient", () => {
  const p = plan({ stopped: true });
  assert.equal(p.action, "retry");
  assert.match(p.reason, /stopped before finishing/);
});
