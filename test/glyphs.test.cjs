const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { GLYPHS, randomGlyph, stacks, marks, isAllowedGlyph, glyph } = require("../ui/js/glyphs.ts");

test("all picker glyphs can be saved and refreshed without a repeat", () => {
  assert.equal(Object.keys(marks).length, 11);
  assert.equal(marks[10], undefined);
  assert.ok(stacks.every(isAllowedGlyph));
  assert.equal(Object.keys(GLYPHS).length, stacks.length);
  for (const key of Object.keys(GLYPHS)) {
    assert.match(key, /^[a-z0-9-]{1,40}$/);
    const next = randomGlyph(key);
    assert.ok(GLYPHS[next]);
    assert.notEqual(next, key);
  }
});

test("the catalog includes each recipe and the agent selection", () => {
  const html = fs.readFileSync(require.resolve("../design/glyph-library.html"), "utf8");
  const recipes = [];
  function collect(ids, start) {
    if (isAllowedGlyph(ids)) recipes.push(ids);
    if (ids.length < 3) for (const id of Object.keys(marks).map(Number).filter(id => id >= start)) collect([...ids, id], id + 1);
  }
  collect([], 0);
  assert.equal(html.match(/<figure /g).length, recipes.length + stacks.length);
  assert.ok(!html.includes('title="Asterisk'));
  assert.ok(!html.includes('>0 + 2 + 9<'));
  for (const art of Object.values(GLYPHS)) assert.ok(html.includes(art));
});

test("legacy defaults follow agent identity and explicit icons take priority", async () => {
  global.window = global.document = { addEventListener() {}, documentElement: {} };
  const { avatar, sigilOf, SIGILS } = await import("../ui/js/avatar.js");
  const agent = { id: "vega", roles: ["lead"], look: { color: "rose" } };
  const key = sigilOf(agent);
  assert.ok(GLYPHS[key]);
  assert.equal(sigilOf({ ...agent, roles: [] }), key);
  for (const retired of ["glyph-10", "glyph-1-8-10", "glyph-0-2-9"]) {
    assert.equal(sigilOf({ ...agent, look: { icon: retired } }), key);
  }
  for (const icon of [...Object.keys(SIGILS), ...Object.keys(GLYPHS)]) {
    const face = { ...agent, look: { color: "rose", icon: icon.toLowerCase() } };
    assert.equal(sigilOf(face), icon);
    assert.ok(avatar(face).includes(SIGILS[icon] || GLYPHS[icon]));
    assert.match(avatar(face), /prov--rose/);
  }
});

test("agent creation and edits retain the chosen glyph and color", async t => {
  const { fakeClaude, makeDesk } = require("./fakes.cjs");
  const { desk } = makeDesk(t, fakeClaude);
  desk.begin();
  const look = { icon: randomGlyph(), color: "#1d4359" };
  const { id } = await desk.ops.run("addAgent", { name: "Vega", provider: "claude", model: "opus", look });
  assert.deepEqual(desk.agent(id).look, look);
  const changed = { ...look, icon: randomGlyph(look.icon) };
  await desk.ops.run("look", { id, look: changed });
  assert.deepEqual(desk.agent(id).look, changed);
});

test("curve clearance excludes slivers in both orientations and triples", () => {
  for (const ids of [[0, 2, 9], [0, 3, 9], [0, 2], [1, 2], [1, 3], [10], [1, 8, 10], [], [0, 0], [99], [1, 2, 3, 4]]) {
    assert.equal(isAllowedGlyph(ids), false, ids.join(" + "));
    assert.throws(() => glyph(ids), RangeError);
  }
  for (const ids of [[0], [8], [8, 9], [6, 8], [2, 3], [5, 8]]) {
    assert.equal(isAllowedGlyph(ids), true, ids.join(" + "));
    assert.doesNotThrow(() => glyph(ids));
  }
});
