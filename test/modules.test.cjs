const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");

const CORE = path.join(__dirname, "../core");

test("every backend module is loaded by another one or by the package", () => {
  const files = fs.readdirSync(CORE).filter((f) => f.endsWith(".cjs"));
  const text = new Map(files.map((f) => [f, fs.readFileSync(path.join(CORE, f), "utf8")]));
  text.set("package.json", fs.readFileSync(path.join(CORE, "../package.json"), "utf8"));
  const orphans = files.filter((f) => ![...text].some(([from, body]) => from !== f && body.includes(f)));
  assert.deepEqual(orphans, []);
});
