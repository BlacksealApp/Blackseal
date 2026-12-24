const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { GLYPHS, randomGlyph, stacks, marks } = require("../ui/js/glyphs.ts");

test("all picker glyphs can be saved and refreshed without a repeat", () => {
  assert.equal(marks.length, 12);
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
  assert.equal(html.match(/<figure /g).length, 298 + stacks.length);
  for (const art of Object.values(GLYPHS)) assert.ok(html.includes(art));
});

test("legacy defaults follow agent identity and explicit icons take priority", async () => {
  global.window = global.document = { addEventListener() {}, documentElement: {} };
  const { avatar, sigilOf, SIGILS } = await import("../ui/js/avatar.js");
  const agent = { id: "vega", roles: ["lead"], look: { color: "rose" } };
  const key = sigilOf(agent);
  assert.ok(GLYPHS[key]);
  assert.equal(sigilOf({ ...agent, roles: [] }), key);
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
