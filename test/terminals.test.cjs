const test = require("node:test"),
  assert = require("node:assert/strict"),
  path = require("node:path"),
  fs = require("node:fs");
const { createClient } = require("../core/client.cjs"),
  { fakeHome, until } = require("./fakes.cjs");

const token = "t".repeat(64);

async function connect(t) {
  const home = fakeHome(t, async () => {
    try {
      if (client.connected()) await client.call("shutdown");
    } finally {
      client.close();
    }
    await until(() => !fs.existsSync(path.join(data, "daemon.json")));
  }),
    data = path.join(home, "data");
  const events = [];
  const client = createClient({
    data,
    token,
    onEvent: (event, value) => events.push({ event, value }),
    onAsk: async () => true,
  });
  await client.connect();
  const out = (id) => events.filter((e) => e.event === "output" && e.value.agent === id).map((e) => e.value.chunk).join("");
  const { id } = await client.call("addAgent", { name: "Vega", provider: "shell" });
  return { client, events, out, id, home };
}

test("a terminal runs a shell, streams output and keeps its screen for a reattaching window", async (t) => {
  const { client, out, id } = await connect(t);
  await client.call("startTerminal", { id, cols: 90, rows: 20 });
  client.notify("write", { id, text: "echo seen-$((6*7))\n" });
  await until(() => out(id).includes("seen-42"));
  const screen = await client.call("terminal", { id });
  assert.equal(screen.running, true);
  assert.match(screen.text, /seen-42/);
  const snapshot = (await client.call("snapshot")).agents.find((a) => a.id === id);
  assert.equal(snapshot.running, true);
  assert.equal(snapshot.terminal, true);
});

test("a second start while it runs is refused and resizing changes the shell's size", async (t) => {
  const { client, out, id } = await connect(t);
  await client.call("startTerminal", { id, cols: 80, rows: 24 });
  await assert.rejects(client.call("startTerminal", { id, cols: 80, rows: 24 }), /already running/);
  client.notify("resize", { id, cols: 123, rows: 45 });
  await new Promise((r) => setTimeout(r, 100));
  client.notify("write", { id, text: "stty size\n" });
  await until(() => out(id).includes("45 123"));
});

test("when the shell exits the window hears about it, the agent goes idle and can start again", async (t) => {
  const { client, events, out, id } = await connect(t);
  await client.call("startTerminal", { id, cols: 80, rows: 24 });
  client.notify("write", { id, text: "echo first-run; exit 3\n" });
  const exit = await until(() => events.find((e) => e.event === "exit"));
  assert.equal(exit.value.agent, id);
  assert.equal(exit.value.exitCode, 3);
  await until(async () => !(await client.call("snapshot")).agents.find((a) => a.id === id).running);
  const after = await client.call("terminal", { id });
  assert.equal(after.running, false);
  assert.match(after.text, /first-run/);
  assert.equal((await client.call("snapshot")).agents.find((a) => a.id === id).last.ended, "stopped");
  await client.call("startTerminal", { id, cols: 80, rows: 24 });
  client.notify("write", { id, text: "echo second-run\n" });
  await until(() => out(id).includes("second-run"));
});

test("stop ends a running terminal", async (t) => {
  const { client, events, id } = await connect(t);
  await client.call("startTerminal", { id, cols: 80, rows: 24 });
  await client.call("stop", { id });
  await until(() => events.some((e) => e.event === "exit"));
  await until(async () => !(await client.call("snapshot")).agents.find((a) => a.id === id).running);
});

test("a prompt waiting for an answer marks the agent as needing you", async (t) => {
  const { client, events, id } = await connect(t);
  await client.call("startTerminal", { id, cols: 80, rows: 24 });
  client.notify("write", { id, text: "printf 'Overwrite the file? [y/n] '\n" });
  const live = () => events.findLast((e) => e.event === "state" && e.value.live?.[id])?.value.live[id];
  await until(() => live()?.status === "needs-you");
  assert.match(live().activity, /terminal/);
  client.notify("write", { id, text: "y\n" });
  await until(() => live()?.status === "working");
});

test("terminal writes to an agent that is not running are ignored and a deleted agent cannot start", async (t) => {
  const { client, id } = await connect(t);
  client.notify("write", { id, text: "echo nothing\n" });
  client.notify("write", { id: "ghost", text: "x" });
  assert.deepEqual(await client.call("terminal", { id }), { text: "", running: false });
  await assert.rejects(client.call("startTerminal", { id: "ghost", cols: 80, rows: 24 }), /deleted/);
  await client.call("removeAgent", { id });
  await assert.rejects(client.call("startTerminal", { id, cols: 80, rows: 24 }), /deleted/);
});
