const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  net = require("node:net"),
  cp = require("node:child_process");
const { PROGRAM } = require("./services.cjs");

function ask(requests, env) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(PROGRAM, ["bridge"], {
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
  assert.equal(reply.error, undefined);
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /session ticket is missing/i);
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

test("compact delegation defaults to the checked full-tool route", async t => {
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

test("a refused socket, an empty reply and odd arguments all come back as readable errors", async t => {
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

const random = (seed) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const PIECES = ["a", "\u2028", "\u2029", "\u0085", "\r", "\n", '"', "\\", "\u2603", "\u{1F600}", "\0", " ", "{}", "\ud800"];
const textOf = (next) => Array.from({ length: Math.floor(next() * 8) }, () => PIECES[Math.floor(next() * PIECES.length)]).join("");
const NOISE = ["null", "", "7", '"x"', "true", "{", "[1", "\u2028"];

function cut(bytes, next) {
  const chunks = [];
  for (let at = 0; at < bytes.length; ) {
    const size = 1 + Math.floor(next() * 9);
    chunks.push(bytes.subarray(at, (at += size)));
  }
  return chunks;
}

test("the bridge answers every request once, whatever else arrives", async () => {
  for (let seed = 1; seed <= 12; seed++) {
    const next = random(seed),
      lines = [],
      wanted = [];
    for (let id = 1; id <= 60; id++) {
      if (next() < 0.5) lines.push(NOISE[Math.floor(next() * NOISE.length)]);
      if (next() < 0.2) lines.push(JSON.stringify({ method: "notifications/x", params: null }));
      const method = ["ping", "initialize", "tools/list", "tools/call", "nope"][Math.floor(next() * 5)];
      const params = [undefined, null, 3, { name: "team", x: textOf(next) }, { protocolVersion: textOf(next) }][Math.floor(next() * 5)];
      lines.push(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      wanted.push(id);
    }
    const child = cp.spawn(PROGRAM, ["bridge"], { env: { ...process.env, BLACKSEAL_TICKET: "" }, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stdin.on("error", () => {});
    child.stdin.end(lines.join("\n") + "\n");
    const code = await new Promise((done) => child.on("close", done));
    const ids = out.split("\n").filter(Boolean).map((l) => JSON.parse(l).id);
    assert.deepEqual([code, ids.sort((a, b) => a - b)], [0, wanted], "seed " + seed);
  }
});
