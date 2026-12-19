const test = require("node:test"),
  assert = require("node:assert/strict");
const wakeText = require("../core/wake-text.cjs");

const KINDS = ["task", "result", "answer", "message", "remind", "continue"];
const letter = (kind, extra = {}) => ({
  kind,
  id: "id-1234",
  from: "Opus - H1",
  fromId: "a1",
  body: "Line one.\n\nLine two after a blank line.",
  ...extra,
});

test("every kind composes and parses back to its body and sender", () => {
  for (const kind of KINDS) {
    const m = letter(kind);
    const c = wakeText.compose(m);
    assert.equal(c.kind, kind);
    assert.ok(c.text.includes(m.body));
    const back = wakeText.parse(c.text);
    assert.equal(back.kind, kind, kind);
    assert.equal(back.body, m.body, kind);
    assert.equal(back.label, c.label, kind);
    if (["task", "result", "message"].includes(kind)) assert.equal(back.fromName, "Opus - H1");
  }
});

test("a user task requires a chat reply and reserves Inbox for finished files", () => {
  const c = wakeText.compose(letter("task", { user: true, from: "You" }));
  assert.equal(c.label, "Task from you");
  assert.equal(c.from, null);
  assert.match(c.text, /Docket only after making a plan/);
  assert.match(c.text, /Always reply in chat/);
  assert.match(c.text, /team send to @user only for finished files/);
  assert.ok(!/reply_to/.test(c.text));
  const back = wakeText.parse(c.text);
  assert.equal(back.label, "Task from you");
  assert.equal(back.body, letter("task").body);
});

test("a delegated task names the sender and the id to reply to", () => {
  const c = wakeText.compose(letter("task"));
  assert.match(c.text, /^\[Blackseal task · delegated by Opus - H1 · id id-1234\]/);
  assert.match(c.text, /reply_to "id-1234"/);
  assert.equal(c.from, "a1");
});

test("a continue label uses the reason, with a fallback", () => {
  assert.equal(wakeText.compose(letter("continue", { reason: "a rate limit" })).label, "Continuing after a rate limit");
  assert.equal(wakeText.compose(letter("continue")).label, "Continuing after an interruption");
});

test("an unknown kind is composed as a message", () => {
  const c = wakeText.compose(letter("weird"));
  assert.equal(c.kind, "message");
  assert.equal(wakeText.parse(c.text).kind, "message");
});

test("a rolled-over notice in front does not hide the wake", () => {
  const c = wakeText.compose(letter("remind"));
  const text = "[Blackseal · new conversation. Your previous one (id abc) had grown.]\n\n" + c.text;
  assert.equal(wakeText.parse(text).kind, "remind");
});

test("ordinary text and empty input are not wakes", () => {
  assert.equal(wakeText.parse("Please review this."), null);
  assert.equal(wakeText.parse(""), null);
  assert.equal(wakeText.parse(undefined), null);
  assert.equal(wakeText.parse("see [Blackseal team message from X · id 1] later"), null);
});
