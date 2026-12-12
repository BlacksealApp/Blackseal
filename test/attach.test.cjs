const test = require("node:test"),
  assert = require("node:assert/strict");
const { parse, command } = require("../core/chat.cjs");
test("codex gets dropped screenshots as images, one value per flag", () => {
  for (const session of [undefined, "8ae26f2e-0ff4-410f-9e75-6697f6ffdec0"]) {
    const args = command("codex", [], session, ["/p/a b.png", "/p/c.jpg"]);
    assert.equal(args.at(-1), "-");
    assert.deepEqual(args.slice(-3, -1), ["--image=/p/a b.png", "--image=/p/c.jpg"]);
  }
  assert.ok(!command("claude", [], undefined, ["/p/a.png"]).some((a) => a.startsWith("--image")));
});
test("claude init reports the real model name", () => {
  const got = [];
  parse({ type: "system", subtype: "init", model: "claude-opus-5-5" }, (...x) => got.push(x));
  assert.deepEqual(got, [["model", "claude-opus-5-5"]]);
  parse({ type: "system", subtype: "init", model: "<b>" }, () => assert.fail());
});
