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

  // Bare keys (or Shift-only) break typing and must be rejected.
  assert.throws(() => keybinds.normalize("u"), /⌘, ⌃, or ⌥/);
  assert.throws(() => keybinds.normalize("Shift+U"), /⌘, ⌃, or ⌥/);

  // OS and fixed agent shortcuts are reserved.
  assert.throws(() => keybinds.normalize("Cmd+Q"), /reserved/);
  assert.throws(() => keybinds.normalize("Cmd+C"), /reserved/);
  assert.throws(() => keybinds.normalize("Cmd+1"), /reserved/);
  assert.throws(() => keybinds.normalize("Cmd+Shift+Z"), /reserved/);
});

test("set prevents conflicts, supports clearing, and reset restores defaults", () => {
  let overrides = {};
  // Rebind Usage to Cmd+Shift+U.
  overrides = keybinds.set(overrides, "usage", "Shift+Cmd+U");
  assert.equal(keybinds.resolve(overrides).usage, "Cmd+Shift+U");

  // Assigning another action's active binding throws a clear conflict error.
  assert.throws(
    () => keybinds.set(overrides, "usage", "Cmd+K"),
    /already used by Menu/,
  );

  // Clearing an action unbinds it and frees its previous combo.
  overrides = keybinds.set(overrides, "commands", "");
  assert.equal(keybinds.resolve(overrides).commands, "");
  overrides = keybinds.set(overrides, "usage", "Cmd+K");
  assert.equal(keybinds.resolve(overrides).usage, "Cmd+K");

  // Resetting a single action fails cleanly if another action took its default.
  assert.throws(
    () => keybinds.reset(overrides, "commands"),
    /already used by Usage/,
  );

  // Resetting all restores every default cleanly.
  overrides = keybinds.reset(overrides);
  assert.deepEqual(overrides, {});
  assert.deepEqual(keybinds.resolve(overrides), keybinds.DEFAULTS);
});
