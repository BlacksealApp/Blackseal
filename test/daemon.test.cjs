const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  net = require("node:net"),
  os = require("node:os"),
  path = require("node:path");
const { createClient } = require("../core/client.cjs"),
  { frames, send } = require("../core/wire.cjs"),
  { fakeHome } = require("./fakes.cjs");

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
  await until(() => a.last("state")?.agents?.some((p) => p.id === id));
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
