const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  { spawnSync } = require("node:child_process"),
  { until } = require("./fakes.cjs"),
  { SERVICES, service } = require("./services.cjs");

const ROOT = path.join(__dirname, "..");
const GLOBALS = ["desk.d.ts", "transcript.d.ts", "xterm.d.ts"].map((name) => path.join(ROOT, "ui/js", name));
const { compilerOptions } = JSON.parse(fs.readFileSync(path.join(ROOT, "tsconfig.json"), "utf8"));

function check(t, values) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "bs-shapes-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const model = JSON.stringify(path.join(ROOT, "ui/js/model.js"));
  const written = values
    .map(([type, value], n) => `export const v${n}: import(${model}).${type} = ${JSON.stringify(value, null, 1)};`)
    .join("\n")
    .split("\n");
  fs.writeFileSync(path.join(folder, "values.ts"), written.join("\n"));
  fs.writeFileSync(path.join(folder, "tsconfig.json"), JSON.stringify({ compilerOptions, files: ["values.ts", ...GLOBALS] }));
  const { status, stdout } = spawnSync(process.execPath, [path.join(ROOT, "node_modules/typescript/bin/tsc"), "-p", folder], { encoding: "utf8" });
  const named = (_, line) => written[line - 1].trim().slice(0, 60) + " (" + line;
  return { status, stdout: stdout.replaceAll(/^\S*values\.ts\((\d+)/gm, named) };
}

for (const kind of Object.keys(SERVICES))
  test(kind + ": what the service sends has the types the interface expects", async (t) => {
    const c = await service(t, kind).connect(),
      first = structuredClone(c.model),
      { id } = await c.must("addAgent", { name: "Vega", provider: "claude", tier: 1, assign: "any" });
    await c.must("addAgent", { name: "Lyra", provider: "shell", tier: 2, assign: "solo" });
    await c.must("look", { id, look: { icon: "star", color: null } });
    for (const text of ["open", "doing", "done"]) await c.must("docketAdd", { text });
    const [, doing, done] = c.model.docket.length === 3 ? c.model.docket : (await c.must("snapshot")).docket;
    await c.must("docketMark", { id: doing.id, to: "doing" });
    await c.must("docketMark", { id: done.id, to: "done" });
    await c.must("openrouterBudget", { amount: 5, period: "day" });
    await c.must("assign", { text: "look around", to: id });
    for (const text of ["use tools", "check it", "explode"]) await c.must("send", { id, text, client: text });
    const chat = await until(async () => {
      const now = await c.must("openChat", { id });
      return !now.transcript.busy && now.transcript.items.some((it) => it.kind === "error") && now;
    });
    const { status, stdout } = check(t, [["Snapshot", first], ["Snapshot", await c.must("snapshot")], ["Snapshot", c.model], ["OpenedChat", chat]]);
    assert.equal(status, 0, stdout);
  });

test("a missing, misspelled or empty field is reported", (t) => {
  const item = { id: 1, text: "a", state: "open", by: null, who: null, at: 1 };
  assert.equal(check(t, [["DocketItem", item]]).status, 0);
  const { by, ...missing } = item;
  for (const bad of [missing, { ...item, texts: "b" }, { ...item, at: null }]) assert.notEqual(check(t, [["DocketItem", bad]]).status, 0);
});
