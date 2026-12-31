const test = require("node:test");
const assert = require("node:assert/strict");
const { GLYPHS, randomGlyph, glyphGroups, glyphs, savedGlyph } = require("../ui/js/glyphs.ts");

test("all picker glyphs can be saved and refreshed without a repeat", () => {
  assert.deepEqual(glyphGroups.map(g => g.items.length), [24, 62, 24]);
  assert.equal(new Set(glyphs.map(g => g.art)).size, 110);
  assert.equal(Object.keys(GLYPHS).length, glyphs.length);
  for (const { key, ids, art } of glyphs) {
    assert.equal(key, "glyph-grid-" + ids.join("-"));
    assert.equal(savedGlyph(key), key);
    assert.doesNotMatch(art, /<rect|#[a-f0-9]{6}/i);
    for (const [, w] of art.matchAll(/stroke-width="([^"]+)"/g)) assert.equal(w, "10");
    for (const [el, r] of art.matchAll(/<circle [^>]* r="([^"]+)"[^>]*>/g)) {
      if (!el.includes("stroke-width")) assert.equal(r, "7.5");
    }
  }
  for (const key of Object.keys(GLYPHS)) {
    assert.match(key, /^[a-z0-9-]{1,40}$/);
    const next = randomGlyph(key);
    assert.ok(GLYPHS[next]);
    assert.notEqual(next, key);
  }
});

test("saved production glyphs resolve to approved designs without changing the look", async () => {
  global.window = global.document = { addEventListener() {}, documentElement: {} };
  const { avatar, sigilOf } = await import("../ui/js/avatar.js");
  for (const suffix of ["1-6", "8-9", "0", "5", "1-8", "4", "7-9", "1-11", "3-5", "5-8", "1-9", "2-3", "6-8", "4-7", "7-8", "5-7-9", "2-3-11", "4-7-11", "1-4"]) {
    const look = Object.freeze({ icon: "glyph-" + suffix, color: "#1d4359" });
    const key = savedGlyph(look.icon);
    assert.ok(GLYPHS[key], suffix);
    assert.equal(sigilOf({ look }), key);
    assert.ok(avatar({ look }).includes(GLYPHS[key]));
  }
  assert.equal(savedGlyph("glyph-0"), "glyph-grid-11");
  assert.equal(savedGlyph("glyph-grid-999"), undefined);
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

test("agent creation and edits retain the chosen glyph and color", { skip: process.platform === "win32" }, async t => {
  const { service } = require("./services.cjs");
  const c = await service(t).connect();
  const look = { icon: randomGlyph(), color: "#1d4359" };
  const { id } = await c.must("addAgent", { name: "Vega", provider: "claude", model: "opus", look });
  const get = async () => (await c.must("snapshot")).agents.find(a => a.id === id);
  assert.deepEqual((await get()).look, look);
  const changed = { ...look, icon: randomGlyph(look.icon) };
  await c.must("look", { id, look: changed });
  assert.deepEqual((await get()).look, changed);
});
