const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  net = require("node:net"),
  os = require("node:os"),
  path = require("node:path");
const { createClient } = require("../core/client.cjs"),
  { frames, send } = require("../core/wire.cjs"),
  { fakeHome } = require("./fakes.cjs"),
  native = require("../core/native.cjs"),
  { execFileSync } = require("node:child_process");

const token = "t".repeat(64);
const until = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw Error("Timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
};

function open(t, data, options = {}) {
  const events = [];
  const client = createClient({
    data,
    token,
    onEvent: (event, value) => events.push({ event, value }),
    onAsk: async () => true,
    ...options,
  });
  t.after(() => client.close());
  return { client, events, last: (name) => events.findLast((e) => e.event === name)?.value };
}

test("the background service starts on demand, keeps agents after the window closes and stops when told", async (t) => {
  const home = fakeHome(t),
    data = path.join(home, "data");
  const a = open(t, data);
  await a.client.connect();
  const first = a.last("connection").state;
  assert.equal(first.workspace.fresh, true);
  assert.deepEqual(first.agents, []);

  const { id } = await a.client.call("addAgent", { name: "Vega", provider: "shell" });
  assert.equal(a.last("state").agents[0].id, id);
  await a.client.call("startTerminal", { id, cols: 80, rows: 24 });
  a.client.notify("write", { id, text: "echo still-$((40+2))\n" });
  await until(() => a.events.some((e) => e.event === "output" && e.value.chunk.includes("still-42")));
  const { pid } = await a.client.call("status");
  a.client.close();

  const b = open(t, data);
  await b.client.connect();
  const status = await b.client.call("status");
  assert.equal(status.pid, pid);
  assert.deepEqual(status.running, ["Vega"]);
  assert.match((await b.client.call("terminal", { id })).text, /still-42/);

  await b.client.call("shutdown");
  b.client.close();
  await until(() => !fs.existsSync(path.join(data, "daemon.sock")));
  const saved = JSON.parse(fs.readFileSync(path.join(data, "workspace.json"), "utf8"));
  assert.equal(saved.panes[0].name, "Vega");
});

test("the background service refuses a window without the token", async (t) => {
  const home = fakeHome(t),
    data = path.join(home, "data");
  const a = open(t, data);
  await a.client.connect();
  const s = net.connect(path.join(data, "daemon.sock"));
  const replies = [];
  frames(s, (m) => replies.push(m));
  send(s, { hello: { token: "wrong" } });
  send(s, { id: 1, op: "status" });
  await new Promise((r) => s.once("close", r));
  assert.equal(replies.length, 1);
  assert.ok(replies[0].refused);
  await a.client.call("shutdown");
  a.client.close();
  await until(() => !fs.existsSync(path.join(data, "daemon.json")));
});

test("a window reconnects to a new background service when the old one dies", async (t) => {
  const home = fakeHome(t),
    data = path.join(home, "data");
  const a = open(t, data);
  await a.client.connect();
  const { pid } = await a.client.call("status");
  process.kill(pid, "SIGKILL");
  await until(() => a.events.some((e) => e.event === "connection" && !e.value.connected));
  const next = await until(() => a.client.call("status").catch(() => null));
  assert.notEqual(next.pid, pid);
  await a.client.call("shutdown");
  a.client.close();
  await until(() => !fs.existsSync(path.join(data, "daemon.json")));
});

test("an idle background service is replaced when the app's code changes", async (t) => {
  const home = fakeHome(t),
    data = path.join(home, "data");
  const a = open(t, data);
  await a.client.connect();
  const { pid } = await a.client.call("status");
  a.client.close();
  const base = path.join(home, "other");
  fs.cpSync(path.join(__dirname, "../core"), path.join(base, "core"), { recursive: true });
  fs.mkdirSync(path.join(base, "ui/js"), { recursive: true });
  fs.writeFileSync(path.join(base, "ui/js/transcript.js"), "changed");
  let starts = 0;
  const b = open(t, data, { base, start: () => starts++ });
  b.client.connect().catch(() => {});
  await until(() => starts === 1);
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
});

test("events arriving with welcome and during credential setup follow the snapshot exactly once", async (t) => {
  const data = fakeHome(t);
  const { PROTOCOL, fingerprint } = require("../core/fingerprint.cjs");
  const build = fingerprint(path.join(__dirname, ".."));
  let accepted = 0, closed = 0;
  const server = net.createServer(socket => {
    accepted++;
    socket.once("close", () => closed++);
    frames(socket, message => {
      if (message.hello) {
        socket.cork();
        send(socket, { welcome: { build, protocol: PROTOCOL, sealed: ["test"], state: { n: 0 } } });
        send(socket, { event: "state", value: { n: 1 } });
        socket.uncork();
      } else {
        send(socket, { event: "state", value: { n: 2 } });
        send(socket, { id: message.id, result: null });
      }
    });
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(path.join(data, "daemon.sock"), resolve));
  t.after(() => server.close());
  let locked = true;
  const a = open(t, data, { unseal() {
    if (locked) {
      locked = false;
      throw Error("locked");
    }
    return {};
  } });
  await a.client.connect();
  assert.equal(accepted, 2);
  await until(() => closed === 1);
  assert.deepEqual(a.events, [
    { event: "connection", value: { connected: true, state: { n: 0 } } },
    { event: "state", value: { n: 1 } },
    { event: "state", value: { n: 2 } },
  ]);
  a.client.close();
});

const built = path.join(__dirname, "../build/blackseal");
const program = async (client) => {
  const { pid } = await client.call("status");
  return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
};

test("the setting moves an idle workspace to the Rust service and back with its agents", { skip: process.platform === "win32" || !fs.existsSync(built) }, async (t) => {
  const data = path.join(fakeHome(t), "data");
  const { client, last } = open(t, data);
  await client.connect();
  const { id } = await client.call("addAgent", { name: "Vega", provider: "shell" });
  assert.match(await program(client), /Blackseal agents/);
  const settle = async (on) => {
    native.choose(data, on);
    client.renew();
    await until(async () => (on ? /build\/blackseal daemon/ : /Blackseal agents/).test(await program(client).catch(() => "")));
    assert.deepEqual(last("connection").state.agents.map((a) => a.id), [id]);
  };
  await settle(true);
  await settle(false);
  await client.call("shutdown");
});

test("a Rust service that cannot start leaves the JavaScript one in charge", { skip: process.platform === "win32" }, async (t) => {
  const home = fakeHome(t),
    data = path.join(home, "data"),
    base = path.join(home, "app");
  for (const part of ["core", "ui/js", "node_modules"]) {
    fs.mkdirSync(path.dirname(path.join(base, part)), { recursive: true });
    if (part === "node_modules") fs.symlinkSync(path.join(__dirname, "..", part), path.join(base, part));
    else fs.cpSync(path.join(__dirname, "..", part), path.join(base, part), { recursive: true });
  }
  fs.mkdirSync(path.join(base, "build"));
  fs.writeFileSync(path.join(base, "build/blackseal"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  native.choose(data, true);
  const { client } = open(t, data, { base });
  await client.connect();
  assert.match(await program(client), /Blackseal agents/);
  await client.call("shutdown");
});
