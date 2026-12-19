const test = require("node:test"),
  assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const dictation = require("../core/dictation.cjs");
function fixture() {
  const events = [],
    children = [];
  const voice = dictation(
    "test",
    (_, v) => events.push(v),
    () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stdin: new PassThrough(),
        kill() {
          this.killed = true;
        },
        report(kind, text = "") {
          this.stdout.write(JSON.stringify({ kind, text }) + "\n");
        },
      });
      children.push(child);
      return child;
    },
  );
  return { events, children, voice };
}
test("only the requesting pane can finish capture and the final draft is delivered once", () => {
  const { events, children, voice } = fixture();
  for (const bad of [-1, 0, 12, undefined, "", "a b", "../x", "x".repeat(65)])
    assert.throws(() => voice.start(bad), /Choose an agent/);
  voice.start("a0");
  const child = children[0];
  child.report("listening");
  voice.stop("a1");
  assert.equal(child.stdin.read(), null);
  voice.stop("a0");
  assert.equal(String(child.stdin.read()), "stop\n");
  child.report("final", "Review this");
  child.emit("close");
  assert.deepEqual(events, [
    { id: "a0", kind: "listening", text: "" },
    { id: "a0", kind: "final", text: "Review this" },
  ]);
});
test("cancellation, switching and late results cannot leak speech into another pane", () => {
  const { events, children, voice } = fixture();
  voice.start("a1");
  voice.start("a2");
  assert.equal(children[0].killed, true);
  children[0].report("final", "Late result");
  voice.cancel("a1");
  assert.ok(!children[1].killed);
  voice.cancel();
  children[1].report("partial", "Ignored");
  assert.deepEqual(events, [
    { id: "a1", kind: "cancel" },
    { id: "a2", kind: "cancel" },
  ]);
});
test("missing executable or denied permission clears ownership", () => {
  const { events, children, voice } = fixture();
  voice.start("a2");
  children[0].emit("error", Error("missing"));
  voice.start("a0");
  children[1].report("error", "Permission denied");
  assert.deepEqual(
    events.map((e) => [e.id, e.kind]),
    [
      ["a2", "error"],
      ["a0", "error"],
    ],
  );
});

test("any string agent id works, including ids that are not small indexes", () => {
  const { events, children, voice } = fixture();
  voice.start("9f3c-agent_11");
  children[0].report("final", "Hello");
  assert.deepEqual(events, [{ id: "9f3c-agent_11", kind: "final", text: "Hello" }]);
});

test("idle stop is harmless and malformed helper messages do not end a recording", () => {
  const { events, children, voice } = fixture();
  voice.stop();
  voice.start("task");
  for (const value of ["null", "[]", "invalid", '{"kind":"final","text":false}'])
    children[0].stdout.write(value + "\n");
  children[0].report("final", "A task");
  assert.deepEqual(events, [{ id: "task", kind: "final", text: "A task" }]);
});
