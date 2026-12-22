const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");

const CSS = path.join(__dirname, "../ui/css");
const MOVED = new Set(["transform", "opacity"]);

test("every endless animation only moves or fades a layer, so the page never repaints for it", () => {
  const all = fs.readdirSync(CSS).map((file) => fs.readFileSync(path.join(CSS, file), "utf8")).join("\n");
  const loops = [...all.matchAll(/animation(?:-name)?:([^;}]*\binfinite\b[^;}]*)/g)].map(([, rule]) => rule.trim());
  assert.ok(loops.length);
  for (const rule of loops) {
    const [name] = rule.split(/\s+/),
      frames = new RegExp(`@keyframes ${name}\\s*\\{((?:[^{}]*\\{[^{}]*\\})*)`).exec(all)?.[1];
    assert.ok(frames, rule);
    const changed = [...frames.matchAll(/([a-z-]+)\s*:/g)].map(([, property]) => property);
    assert.deepEqual(changed.filter((property) => !MOVED.has(property)), [], rule);
  }
});
