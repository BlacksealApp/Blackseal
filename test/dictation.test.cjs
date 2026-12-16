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
  assert.throws(() => voice.start(-1));
  assert.throws(() => voice.start(12)); // 12 agents at most: indexes 0–11
  voice.start(0);
  const child = children[0];
  child.report("listening");
  voice.stop(1);
  assert.equal(child.stdin.read(), null);
  voice.stop(0);
  assert.equal(String(child.stdin.read()), "stop\n");
  child.report("final", "Review this");
  child.emit("close");
  assert.deepEqual(events, [
    { i: 0, kind: "listening", text: "" },
    { i: 0, kind: "final", text: "Review this" },
  ]);
});
test("cancellation, switching and late results cannot leak speech into another pane", () => {
  const { events, children, voice } = fixture();
  voice.start(1);
  voice.start(2);
  assert.equal(children[0].killed, true);
  children[0].report("final", "Late result");
  voice.cancel(1);
  assert.ok(!children[1].killed);
  voice.cancel();
  children[1].report("partial", "Ignored");
  assert.deepEqual(events, [
    { i: 1, kind: "cancel" },
    { i: 2, kind: "cancel" },
  ]);
});
test("missing executable or denied permission clears ownership", () => {
  const { events, children, voice } = fixture();
  voice.start(2);
  children[0].emit("error", Error("missing"));
  voice.start(0);
  children[1].report("error", "Permission denied");
  assert.deepEqual(
    events.map((e) => [e.i, e.kind]),
    [
      [2, "error"],
      [0, "error"],
    ],
  );
});
