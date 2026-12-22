const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path"),
  { install, until } = require("./fakes.cjs"),
  { SERVICES, service } = require("./services.cjs");

const AGY = `#!${process.execPath}
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (["usage", "models"].includes(process.argv[2])) process.exit(1);
out({ event: "init", conversation_id: "c", init: { model: "gemini-fake", tools: ["list_dir"] } });
process.stdin.on("data", () => out({ event: "result", result: { status: "SUCCESS" } })).on("end", () => process.exit(0));
`;

if (SERVICES.rust)
  test("rust: Antigravity's tools are looked up before the first message, and again after it updates", async (t) => {
    let exe;
    const s = service(t, "rust", { prepare: (home) => (exe = install(home, "agy", AGY)) }),
      file = path.join(s.data, "antigravity-tools.json"),
      stamp = () => {
        try {
          return JSON.parse(fs.readFileSync(file, "utf8")).stamp;
        } catch {}
      };
    let c = await s.connect();
    await c.must("addAgent", { name: "Vega", provider: "antigravity", tier: 1, assign: "any" });
    const first = await until(stamp);
    await s.kill("SIGTERM");
    fs.appendFileSync(exe, "\n");
    c = await s.connect();
    assert.ok(await until(() => stamp() !== first));
    assert.equal(c.model.agents.length, 1);
  });
