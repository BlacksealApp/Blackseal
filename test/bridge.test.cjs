const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  net = require("node:net"),
  cp = require("node:child_process");
const bridge = path.join(__dirname, "../core/bridge.cjs");

function ask(requests, env) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(process.execPath, [bridge], {
      env: { ...process.env, BLACKSEAL_TICKET: "", ...env },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", () =>
      resolve(out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))),
    );
    child.stdin.end(requests.map((r) => JSON.stringify({ jsonrpc: "2.0", ...r })).join("\n") + "\n");
  });
}

test("without a launch ticket tools/call is refused cleanly", async () => {
  const [reply] = await ask([
    { id: 1, method: "tools/call", params: { name: "team", arguments: { action: "list" } } },
  ]);
  assert.equal(reply.error.code, -32601);
  assert.equal(reply.result, undefined);
});

test("multi-byte text split across socket chunks arrives intact", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-br-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sock = path.join(dir, "s.sock"),
    ticket = path.join(dir, "t.json");
  fs.writeFileSync(ticket, JSON.stringify({ socket: sock, key: "k" }));
  const body = Buffer.from(
    JSON.stringify({ content: [{ type: "text", text: "snowman \u2603 and \u{1F600}" }] }) + "\n",
  );
  const server = net.createServer((c) => {
    c.once("data", () => {
      const cut = body.indexOf(Buffer.from("\u2603")) + 1;
      c.write(body.subarray(0, cut));
      setTimeout(() => c.end(body.subarray(cut)), 30);
    });
  });
  await new Promise((r) => server.listen(sock, r));
  t.after(() => server.close());
  const [reply] = await ask(
    [{ id: 1, method: "tools/call", params: { name: "brain", arguments: { action: "list" } } }],
    { BLACKSEAL_TICKET: ticket },
  );
  assert.equal(reply.result.content[0].text, "snowman \u2603 and \u{1F600}");
});
