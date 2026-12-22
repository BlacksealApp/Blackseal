require("../scripts/strip.cjs");
const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");

const CSS = path.join(__dirname, "../ui/css");
const load = () => import("../ui/js/motion.js");

function page(animations = []) {
  const heard = {};
  return {
    hidden: false,
    animations,
    getAnimations() {
      return this.animations;
    },
    addEventListener: (kind, fn) => (heard[kind] = fn),
    fire: (kind, event = {}) => heard[kind](event),
  };
}

test("every endless animation is driven by the shared clock or only turns a layer", async () => {
  const { LOOPS } = await load();
  const found = new Set(),
    all = fs.readdirSync(CSS).map((file) => fs.readFileSync(path.join(CSS, file), "utf8")).join("\n");
  assert.deepEqual(all.match(/@keyframes turn\b[^@]*?\}\s*\}/g), ["@keyframes turn { to { transform: rotate(360deg); } }"]);
  for (const file of fs.readdirSync(CSS))
    for (const [rule] of fs.readFileSync(path.join(CSS, file), "utf8").matchAll(/animation:[^;}]*\binfinite\b[^;}]*/g)) {
      if (/^animation: turn [\d.]+m?s linear infinite$/.test(rule)) continue;
      const name = [...LOOPS].find((loop) => rule.includes(loop));
      assert.ok(name && /\bpaused\b/.test(rule), `${file}: ${rule}`);
      found.add(name);
    }
  assert.deepEqual([...found].sort(), [...LOOPS].sort());
});

test("for every order of events the clock runs only while a visible loop exists", async () => {
  const { createMotion } = await load();
  const steps = ["add", "remove", "hide", "show", "tick", "other"];
  const orders = steps.flatMap((a) => steps.flatMap((b) => steps.flatMap((c) => steps.map((d) => [a, b, c, d]))));
  for (const order of orders) {
    const loop = { animationName: "shimmer", currentTime: 0 },
      other = { animationName: "pop-in", currentTime: 7 },
      doc = page([other]);
    let beat = null,
      live = 0;
    const motion = createMotion(doc, {
      now: () => 500,
      every: (fn) => ((beat = fn), ++live),
      cancel: () => ((beat = null), live--),
    });
    for (const step of order) {
      if (step === "add") {
        doc.animations = [other, loop];
        doc.fire("animationstart", { animationName: "shimmer" });
      } else if (step === "remove") doc.animations = [other];
      else if (step === "other") doc.fire("animationstart", { animationName: "pop-in" });
      else if (step === "tick") beat?.();
      else {
        doc.hidden = step === "hide";
        doc.fire("visibilitychange");
      }
      assert.ok(live === 0 || live === 1, order.join());
    }
    beat?.();
    const wanted = !doc.hidden && doc.animations.includes(loop);
    assert.equal(motion.running(), wanted, order.join());
    if (wanted) assert.equal(loop.currentTime, 500, order.join());
    assert.equal(other.currentTime, 7);
  }
});
