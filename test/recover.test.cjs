const test = require("node:test"),
  assert = require("node:assert/strict");
const { plan, classify, resetWait, RECOVER } = require("../core/recover.cjs");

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

test("a five-hour limit resumes one minute after the stated reset", () => {
  const now = new Date(2026, 11, 19, 0, 3).getTime();
  const p = plan({ error: "You've hit your 5-hour limit · resets 3:20am (America/Chicago)" }, 0, now);
  assert.equal(p.kind, "quota");
  assert.equal(p.action, "retry");
  assert.equal(p.wait, (3 * 60 + 18) * 60e3);
});

test("Codex waits for its own try-again time rather than burning retries before reset", () => {
  const error = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 4:01 AM.";
  for (const [hour, minute] of [[1, 48], [2, 19], [2, 50], [3, 21]]) {
    const now = new Date(2026, 11, 19, hour, minute).getTime();
    const codex = plan({ error }, 0, now);
    assert.equal(codex.kind, "quota");
    assert.equal(now + codex.wait, new Date(2026, 11, 19, 4, 2).getTime());
  }
  const now = new Date(2026, 11, 19, 1, 48).getTime();
  const claude = plan({ error: "You've hit your 5-hour limit · resets 3:20am (America/Chicago)" }, 0, now);
  assert.equal(now + claude.wait, new Date(2026, 11, 19, 3, 21).getTime());
});

test("a reported reset more than six hours away is not retried early", () => {
  const now = new Date(2026, 11, 19, 20, 0).getTime();
  const p = plan({ error: "Usage limit reached. Try again at 4:01 AM." }, 0, now);
  assert.equal(now + p.wait, new Date(2026, 11, 20, 4, 2).getTime());
  assert.equal(resetWait("usage limit reached, try again at 19:90 PM", now), 0);
});

test("every stated clock time waits until one minute after it, for both providers' wording", () => {
  const start = new Date(2026, 11, 19, 1, 48).getTime();
  for (const say of ["resets ", "resets at ", "try again at "])
    for (let minute = 0; minute < 24 * 60; minute++) {
      const h = Math.floor(minute / 60), m = minute % 60;
      const text = `You've hit your usage limit, ${say}${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
      const at = new Date(start + classify(text, start).wait - RECOVER.quotaSlack);
      assert.equal(at.getHours() * 60 + at.getMinutes(), minute, text);
      assert.ok(at.getTime() > start && at.getTime() - start <= 24 * 3600e3, text);
    }
});

test("a weekly limit waits for the date it names", () => {
  const now = new Date(2026, 11, 13, 1, 54).getTime();
  const said = (when) => "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at " + when + ".";
  assert.equal(now + plan({ error: said("Dec 19th, 2026 1:04 AM") }, 0, now).wait, new Date(2026, 11, 19, 1, 5).getTime());
  for (let days = 1; days <= 60; days++) {
    const at = new Date(2026, 11, 13 + days, 15, 7);
    const day = at.toLocaleString("en-US", { month: "short", day: "numeric" });
    assert.equal(now + resetWait(`You've hit your weekly limit · resets ${day} at 3:07pm`, now), at.getTime(), day);
    assert.equal(now + resetWait(said(`${day}, ${at.getFullYear()} 3:07 PM`), now), at.getTime(), day);
  }
  for (const bad of ["Dec 12th, 2026 1:04 AM", "Dec 12 at 1am", "Feb 31st, 2027 1:04 AM", "Dec 19th, 2026 13:04 AM"])
    assert.equal(resetWait(said(bad), now), 0, bad);
});

test("signed out or a bad model is left for the user", () => {
  for (const e of [
    "You are not logged into Antigravity.",
    "401 Unauthorized",
    "Invalid API key",
    "model gemini-9 not found",
    "turn/start.collaborationMode requires experimentalApi capability",
    "method requires streaming capability",
    "Invalid params: missing field",
    "unknown field `foo`",
  ]) {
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

test("spelled quota durations include every unit before the overnight retry", () => {
  for (const [text, seconds] of [
    ["Resets in 2 hours 15 minutes 30 seconds", 8130],
    ["reset in 1 hour, 1 minute and 1 second", 3661],
    ["Resets in 45 minutes 10 seconds", 2710],
    ["resets in 1h28m53s", 5333],
    ["resets in 2 months", 0],
  ]) assert.equal(resetWait(text), seconds * 1000, text);
});

test("a reset on Feb 29 without a year waits for the next one", () => {
  const now = new Date(2027, 11, 1).getTime();
  assert.equal(now + resetWait("resets Feb 29 at 3pm", now), new Date(2028, 1, 29, 15).getTime());
});
