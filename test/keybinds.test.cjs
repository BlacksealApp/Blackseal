const { test } = require("node:test"),
  assert = require("node:assert/strict");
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
    /already used by Menu/,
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
  assert.equal(keybinds.normalize("Cmd+0"), "Cmd+0");
  assert.equal(keybinds.DEFAULTS.home, "Cmd+0");
  for (const d of keybinds.DEFS) assert.ok(!keybinds.RESERVED.has(d.default), d.id);
});
