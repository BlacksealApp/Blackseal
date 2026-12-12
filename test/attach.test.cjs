const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const { PassThrough } = require("node:stream"),
  { EventEmitter } = require("node:events");
const chat = require("../core/chat.cjs");

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {},
  });
  child.written = [];
  child.stdin.on("data", (d) =>
    String(d)
      .split("\n")
      .filter(Boolean)
      .forEach((l) => child.written.push(JSON.parse(l))),
  );
  return child;
}
const tick = () => new Promise((r) => setImmediate(r));

test("attached screenshots reach both providers as images", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-attach-"));
  const png = path.join(dir, "a b.png");
  fs.writeFileSync(png, Buffer.from("89504e47", "hex"));
  try {
    const claude = fakeChild();
    chat
      .open(
        { provider: "claude", exe: "c", args: [], cwd: dir, notify() {} },
        () => claude,
      )
      .send({ text: "look", images: [png, path.join(dir, "missing.png")] });
    await tick();
    const [image, text] = claude.written[0].message.content;
    assert.deepEqual(
      [image.type, image.source.media_type, image.source.data],
      ["image", "image/png", Buffer.from("89504e47", "hex").toString("base64")],
    );
    assert.deepEqual(text, { type: "text", text: "look" });

    const codex = fakeChild();
    const s = chat.open(
      { provider: "codex", exe: "x", args: [], cwd: dir, notify() {} },
      () => codex,
    );
    const answer = async (method, result) => {
      await tick();
      const req = codex.written.find((w) => w.method === method);
      codex.stdout.write(JSON.stringify({ id: req.id, result }) + "\n");
      await tick();
    };
    await answer("initialize", {});
    await answer("thread/start", { thread: { id: "t" } });
    s.send({ text: "look", images: [png] });
    await tick();
    await tick();
    const turn = codex.written.find((w) => w.method === "turn/start");
    assert.deepEqual(turn.params.input, [
      { type: "text", text: "look", text_elements: [] },
      { type: "localImage", path: png },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("claude init reports the real model name and rejects anything else", () => {
  const got = [];
  const parse = chat.claudeParser({ emit: (...x) => got.push(x) });
  parse({ type: "system", subtype: "init", model: "claude-opus-5-5" });
  assert.deepEqual(got, [["model", "claude-opus-5-5"]]);
  parse({ type: "system", subtype: "init", model: "<b>" });
  assert.equal(got.length, 1);
});
