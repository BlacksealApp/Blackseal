const test = require("node:test"),
  assert = require("node:assert/strict");
const { parse, command, run } = require("../core/chat.cjs");
const { PassThrough } = require("node:stream"),
  { EventEmitter } = require("node:events");
test("provider ids and model are scoped to the requested session", () => {
  const session = "8ae26f2e-0ff4-410f-9e75-6697f6ffdec0";
  for (const provider of ["claude", "codex"]) {
    const args = command(provider, ["--model", "a"], session);
    assert.ok(args.includes(session));
    assert.ok(args.includes("a"));
    assert.ok(!args.includes("--last"));
  }
});
test("does not render reasoning, tool results or system data", () => {
  for (const e of [
    {
      type: "assistant",
      message: { content: [{ type: "thinking", thinking: "hidden" }] },
    },
    { type: "item.completed", item: { type: "reasoning", text: "hidden" } },
    { type: "system", subtype: "init", session_id: "bad" },
  ])
    parse(e, () => assert.fail());
});
for (const provider of ["claude", "codex"])
  test(
    provider + " handles chunking and suppresses duplicate final results",
    async () => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      const got = [];
      const done = new Promise((resolve) =>
        run(
          {
            provider,
            args: [],
            notify: (...x) => got.push(x),
            text: "hello",
            finish: resolve,
          },
          () => child,
        ),
      );
      assert.equal(child.stdin.read().toString(), "hello");
      const e =
        provider === "claude"
          ? {
              type: "assistant",
              message: { content: [{ type: "text", text: "yes" }] },
            }
          : {
              type: "item.completed",
              item: { type: "agent_message", text: "yes" },
            };
      const data = JSON.stringify(e);
      child.stdout.write(data.slice(0, 9));
      child.stdout.end(data.slice(9) + '\n{"type":"result","result":"yes"}\n');
      child.emit("close", 0);
      await done;
      assert.deepEqual(got, [["reply", "yes"]]);
    },
  );
