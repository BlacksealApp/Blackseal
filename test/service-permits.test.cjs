const test = require("node:test"),
  assert = require("node:assert/strict");
const { until, fakeLog, install } = require("./fakes.cjs"),
  { SERVICES, service } = require("./services.cjs");

const CODEX = `#!${process.execPath}
const fs = require("node:fs");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (!process.argv.includes("app-server")) process.exit(1);
const asks = [
  { id: 0, method: "mcpServer/elicitation/request", params: { serverName: "computer-use", mode: "form", message: "Allow Codex to use Mail?", requestedSchema: { type: "object", properties: {} } } },
  { id: 1, method: "item/commandExecution/requestApproval", params: { command: "ls" } },
  { id: "two", method: "mcpServer/elicitation/request", params: { serverName: "computer-use", mode: "form", message: "Allow Codex to use Notes?", requestedSchema: { type: "object", properties: {} } } },
];
const next = () => {
  if (asks.length) return out(asks.shift());
  out({ method: "turn/completed", params: { turn: { id: "turn1", status: "completed" } } });
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (!m.method) {
    fs.appendFileSync(process.env.HOME + "/fake-codex.log", JSON.stringify(m) + "\\n");
    return next();
  }
  if (m.method === "thread/start") return out({ id: m.id, result: { thread: { id: "thread1" } } });
  if (m.method !== "turn/start") return out({ id: m.id, result: {} });
  out({ id: m.id, result: { turn: { id: "turn1" } } });
  setTimeout(next, 20);
});
process.stdin.on("end", () => process.exit(0));
`;

for (const kind of Object.keys(SERVICES))
  test(kind + ": Allow Once and Don't Allow answer Codex when the page sends the question's number as text", { timeout: 60000 }, async (t) => {
    const s = service(t, kind, { prepare: (home) => install(home, "codex", CODEX) }),
      c = await s.connect(),
      { id } = await c.must("addAgent", { name: "Vega", provider: "codex" });
    const asks = async () => (await c.must("openChat", { id })).transcript.asks;
    const answer = async (ask, allow) => {
      await until(async () => (await asks()).some((a) => String(a.id) === ask));
      await c.must("permit", { id, ask, allow });
      await until(async () => !(await asks()).some((a) => String(a.id) === ask));
    };
    await c.must("send", { id, text: "open my inbox" });
    await answer("0", true);
    await answer("1", false);
    await answer("two", true);
    await until(async () => !(await c.must("openChat", { id })).transcript.busy);
    assert.deepEqual(fakeLog(s.home, "codex"), [
      { id: 0, result: { action: "accept", content: {} } },
      { id: 1, result: { decision: "decline" } },
      { id: "two", result: { action: "accept", content: {} } },
    ]);
  });
