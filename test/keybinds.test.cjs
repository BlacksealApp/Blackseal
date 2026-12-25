const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");

test("every keyboard handler has a setting, and every setting and shown shortcut has a handler", () => {
  const root = path.join(__dirname, "../ui/js");
  const source = fs.readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".js")).map((f) => fs.readFileSync(path.join(root, f), "utf8")).join("\n");
  const found = (pattern) => [...new Set([...source.matchAll(pattern)].map((m) => m[1]))].sort();
  const fixed = ["agentNumber", "closePanel"];
  const ids = [...fs.readFileSync(path.join(__dirname, "../crates/blackseal/src/keybinds.rs"), "utf8").matchAll(/^    shortcut\("\w+", "(\w+)"/gm)].map((m) => m[1]);
  assert.ok(ids.length > 10);
  assert.deepEqual(found(/"key:(\w+)"/g), [...ids, ...fixed].sort());
  for (const id of found(/\b(?:kbd|hint)\("(\w+)"\)/g)) assert.ok(ids.includes(id), id);
});
