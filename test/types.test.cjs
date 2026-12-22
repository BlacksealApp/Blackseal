const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path"),
  { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const UI = path.join(ROOT, "ui/js");
const files = fs.readdirSync(UI, { recursive: true }).filter((name) => name.endsWith(".ts"));

test("the interface passes the strict type check", () => {
  const { status, stdout } = spawnSync(process.execPath, [path.join(ROOT, "node_modules/typescript/bin/tsc"), "-p", ROOT], { encoding: "utf8" });
  assert.equal(status, 0, stdout);
});

test("the interface never switches the type check off", () => {
  const loose = files.filter((name) => /[:<,|&(]\s*any\b|\bas any\b|\bany\[\]/.test(fs.readFileSync(path.join(UI, name), "utf8")));
  assert.deepEqual(loose, []);
});
