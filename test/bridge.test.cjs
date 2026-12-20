const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  net = require("node:net"),
  cp = require("node:child_process");
const BRIDGES = require("./bridges.cjs");

for (const [kind, [command, ...start]] of Object.entries(BRIDGES)) {
function ask(requests, env) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(command, start, {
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

test(kind + ": without a launch ticket tools/call is refused cleanly", async () => {
  const [reply] = await ask([
    { id: 1, method: "tools/call", params: { name: "team", arguments: { action: "list" } } },
  ]);
  assert.equal(reply.error.code, -32601);
  assert.equal(reply.result, undefined);
});

test(kind + ": multi-byte text split across socket chunks arrives intact", async (t) => {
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

test(kind + ": compact delegation defaults to the checked full-tool route", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-short-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socket = path.join(dir, "s.sock");
  const ticket = path.join(dir, "ticket");
  const env = { BLACKSEAL_TICKET: ticket };
  const list = { id: 1, method: "tools/list" };
  fs.writeFileSync(ticket, JSON.stringify({ socket }));
  assert.ok(!(await ask([list], env))[0].result.tools.some(tool => tool.name === "delegate"));
  fs.writeFileSync(ticket, JSON.stringify({ socket, delegate: true }));
  let received;
  const server = net.createServer(client => {
    client.once("data", chunk => {
      received = JSON.parse(chunk.toString());
      client.end(JSON.stringify({ content: [] }));
    });
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(socket, resolve));
  t.after(() => server.close());
  const args = { action: "send", to: "haiku", inline: false, message: "Write", files: ["x"] };
  const replies = await ask([list, { id: 2, method: "tools/call", params: { name: "delegate", arguments: args } }], env);
  const tools = replies.find(r => r.id === 1).result.tools;
  assert.deepEqual(tools.filter(tool => tool._meta?.["anthropic/alwaysLoad"]).map(tool => tool.name), ["delegate"]);
  assert.deepEqual(received, { name: "team", args: { action: "delegate", wait: true, inline: false, to: "haiku", message: "Write" } });
  await ask([{ id: 3, method: "tools/call", params: { name: "delegate", arguments: { ...args, background: true } } }], env);
  assert.equal(received.args.wait, false);
});

test(kind + ": a refused socket, an empty reply and odd arguments all come back as readable errors", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-bad-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socket = path.join(dir, "s.sock"), ticket = path.join(dir, "ticket"), got = [];
  fs.writeFileSync(ticket, JSON.stringify({ socket, key: "k" }));
  const env = { BLACKSEAL_TICKET: ticket };
  const call = (id, args) => ({ id, method: "tools/call", params: { name: "team", arguments: args } });
  const [refused] = await ask([call("a", {})], env);
  assert.equal(refused.id, "a");
  assert.equal(refused.result.isError, true);
  const server = net.createServer(c => c.once("data", d => { got.push(JSON.parse(d)); c.end(); }));
  await new Promise(r => server.listen(socket, r));
  t.after(() => server.close());
  const replies = await ask([call(1, null), call(2, [1]), call(3, { big: 12345678901, text: "\u2028\ud800" })], env);
  assert.deepEqual(replies.map(r => [r.id, r.result.isError, r.result.content[0].text]).sort(), [1, 2, 3].map(id => [id, true, "Session closed"]));
  assert.deepEqual(got.map(g => JSON.stringify(g)).sort(), [{}, {}, { big: 12345678901, text: "\u2028\ud800" }].map(args => JSON.stringify({ token: "k", name: "team", args })).sort());
});
}

test("agents get the Rust bridge when it is built, and a no-rust file switches back", t => {
  const { bridgeCommand } = require("../core/launch.cjs");
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "bs-switch-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const built = path.join(data, "blackseal");
  const kind = () => bridgeCommand("ticket", data, built).args[0];
  assert.match(kind(), /bridge\.cjs$/);
  fs.writeFileSync(built, "");
  assert.equal(kind(), process.platform === "win32" ? path.join(__dirname, "../core/bridge.cjs") : "bridge");
  fs.writeFileSync(path.join(data, "no-rust"), "");
  assert.match(kind(), /bridge\.cjs$/);
});
