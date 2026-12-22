const { test } = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path");
const keybinds = require("../core/keybinds.cjs");

test("defaults include Usage (Cmd+U) and every default is unique and normalized", () => {
  assert.equal(keybinds.DEFAULTS.usage, "Cmd+U");
  const seen = new Set();
  for (const d of keybinds.DEFS) {
    assert.equal(keybinds.normalize(d.default), d.default);
    assert.ok(!seen.has(d.default), "duplicate default " + d.default);
    seen.add(d.default);
  }
});

test("normalize orders modifiers canonically and rejects bare or reserved keys", () => {
  assert.equal(keybinds.normalize("shift+meta+d"), "Cmd+Shift+D");
  assert.equal(keybinds.normalize("option+f"), "Alt+F");
  assert.equal(keybinds.normalize("cmd+comma"), "Cmd+,");
  assert.equal(keybinds.normalize("f5"), "F5");
  assert.equal(keybinds.normalize(""), "");
  assert.equal(keybinds.format("Cmd+Shift+D"), "⌘⇧D");
  assert.equal(keybinds.format("Alt+F"), "⌥F");
  assert.equal(keybinds.format(""), "Unset");

  assert.throws(() => keybinds.normalize("u"), /⌘, ⌃, or ⌥/);
  assert.throws(() => keybinds.normalize("Shift+U"), /⌘, ⌃, or ⌥/);

  assert.throws(() => keybinds.normalize("Cmd+Q"), /reserved/);
  assert.throws(() => keybinds.normalize("Cmd+C"), /reserved/);
  assert.throws(() => keybinds.normalize("Cmd+1"), /reserved/);
  assert.throws(() => keybinds.normalize("Cmd+Shift+Z"), /reserved/);
});

test("set prevents conflicts, supports clearing, and reset restores defaults", () => {
  let overrides = {};
  overrides = keybinds.set(overrides, "usage", "Shift+Cmd+U");
  assert.equal(keybinds.resolve(overrides).usage, "Cmd+Shift+U");

  assert.throws(
    () => keybinds.set(overrides, "usage", "Cmd+K"),
    /already used by Search and commands/,
  );

  overrides = keybinds.set(overrides, "commands", "");
  assert.equal(keybinds.resolve(overrides).commands, "");
  overrides = keybinds.set(overrides, "usage", "Cmd+K");
  assert.equal(keybinds.resolve(overrides).usage, "Cmd+K");

  assert.throws(
    () => keybinds.reset(overrides, "commands"),
    /already used by Usage/,
  );

  overrides = keybinds.reset(overrides);
  assert.deepEqual(overrides, {});
  assert.deepEqual(keybinds.resolve(overrides), keybinds.DEFAULTS);
});

test("macOS and Electron system combos are reserved while Cmd+0 stays usable", () => {
  for (const combo of [
    "Cmd+Tab",
    "Cmd+Space",
    "Cmd+`",
    "Cmd+Alt+H",
    "Cmd+Shift+4",
    "Cmd+Ctrl+F",
    "Cmd+R",
    "Cmd+Alt+I",
    "option+cmd+h",
  ])
    assert.throws(() => keybinds.normalize(combo), /reserved/, combo);
  for (const combo of ["Cmd+-", "Cmd+=", "Cmd+Shift+=", "Cmd+Alt+0", "Cmd+Alt+Q"])
    assert.throws(() => keybinds.normalize(combo), /reserved/, combo);
  assert.equal(keybinds.normalize("Cmd+0"), "Cmd+0");
  assert.equal(keybinds.DEFAULTS.home, "Cmd+0");
  for (const d of keybinds.DEFS) assert.ok(!keybinds.RESERVED.has(d.default), d.id);
});

test("every keyboard handler has a setting, and every setting and shown shortcut has a handler", () => {
  const root = path.join(__dirname, "../ui/js");
  const source = fs.readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".js")).map((f) => fs.readFileSync(path.join(root, f), "utf8")).join("\n");
  const found = (pattern) => [...new Set([...source.matchAll(pattern)].map((m) => m[1]))].sort();
  const fixed = ["agentNumber", "closePanel"];
  const ids = keybinds.DEFS.map((d) => d.id);
  assert.deepEqual(found(/"key:(\w+)"/g), [...ids, ...fixed].sort());
  for (const id of found(/\b(?:kbd|hint)\("(\w+)"\)/g)) assert.ok(ids.includes(id), id);
});

test("Settings keeps its menu shortcut even after its own shortcut moves", () => {
  const moved = keybinds.set({}, "settings", "Cmd+Shift+S");
  assert.throws(() => keybinds.set(moved, "usage", "Cmd+,"), /reserved for Settings/);
  assert.equal(keybinds.resolve({ ...moved, usage: "Cmd+," }).usage, "Cmd+U");
  assert.equal(keybinds.resolve(keybinds.set(moved, "settings", "Cmd+,")).settings, "Cmd+,");
});

test("no saved shortcuts, including ones from before a default was added, resolve to a duplicate", () => {
  assert.deepEqual(
    (({ usage, newAgent }) => ({ usage, newAgent }))(keybinds.resolve({ usage: "Cmd+Shift+N" })),
    { usage: "Cmd+Shift+N", newAgent: "" },
  );
  const combos = [...Object.values(keybinds.DEFAULTS), ...keybinds.RESERVED, "", "junk"];
  const ids = Object.keys(keybinds.DEFAULTS);
  for (const a of ids)
    for (const b of ids)
      for (const combo of combos)
        for (const saved of [{ [a]: combo }, { [a]: combo, [b]: combo }, { [a]: combo, [b]: keybinds.DEFAULTS[a] }]) {
          const used = Object.values(keybinds.resolve(saved)).filter(Boolean);
          assert.equal(new Set(used).size, used.length, JSON.stringify(saved));
          assert.ok(!used.some((c) => keybinds.RESERVED.has(c)), JSON.stringify(saved));
        }
});
test("names every JavaScript object has are not keys or actions", () => {
  for (const word of ["constructor", "toString", "__proto__"]) {
    assert.throws(() => keybinds.normalize("Cmd+K+" + word));
    assert.throws(() => keybinds.set({}, word, "Cmd+J"));
  }
});
