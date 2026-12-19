const test = require("node:test"),
  assert = require("node:assert/strict");
const create = require("../core/glass.cjs");

const fakeWindow = () => {
  const colors = [];
  return { colors, setBackgroundColor: (c) => colors.push(c), getNativeWindowHandle: () => "handle" };
};

test("glass clears the window and turning it off restores the solid color", () => {
  const calls = [],
    win = fakeWindow();
  const glass = create("glass.node", () => ({ set: (handle, on) => (calls.push([handle, on]), on) }));
  assert.equal(glass(win, true, "#fff"), true);
  assert.equal(glass(win, false, "#fff"), false);
  assert.deepEqual(calls, [["handle", true], ["handle", false]]);
  assert.deepEqual(win.colors, ["#00000000", "#fff"]);
});

test("a Mac without native glass keeps a solid window", () => {
  const older = fakeWindow(),
    missing = fakeWindow();
  assert.equal(create("glass.node", () => ({ set: () => false }))(older, true, "#111"), false);
  assert.equal(older.colors.at(-1), "#111");
  assert.equal(create("glass.node", () => { throw Error("missing"); })(missing, true, "#111"), false);
  assert.deepEqual(missing.colors, ["#111"]);
});
