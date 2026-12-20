const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");

const UI = path.join(__dirname, "../ui");
const read = (dir, kind) =>
  fs
    .readdirSync(path.join(UI, dir), { recursive: true })
    .filter((f) => f.endsWith(kind) && f !== "icons.js")
    .map((f) => fs.readFileSync(path.join(UI, dir, f), "utf8"))
    .join("\n");

test("every style class and animation is used by the interface", () => {
  const script = read("js", ".js") + fs.readFileSync(path.join(UI, "index.html"), "utf8"),
    styles = read("css", ".css");
  const words = new Set(script.match(/[A-Za-z][\w-]*/g)),
    starts = [...script.matchAll(/([A-Za-z][\w-]+)\$\{/g), ...script.matchAll(/([A-Za-z][\w-]*-)["'`]\s*\+/g)].map((m) => m[1]),
    ends = [...script.matchAll(/\}(-[\w-]{2,})/g)].map((m) => m[1]);
  const selectors = styles.replace(/\{[^{}]*\}/g, " ");
  const classes = new Set([...selectors.matchAll(/\.([A-Za-z][\w-]*)/g)].map((m) => m[1]));
  const unused = [...classes].filter(
    (c) => !words.has(c) && !c.startsWith("xterm") && !starts.some((s) => c.startsWith(s)) && !ends.some((e) => c.endsWith(e)),
  );
  assert.deepEqual(unused, []);
  const frames = [...styles.matchAll(/@keyframes ([\w-]+)/g)].map((m) => m[1]);
  assert.deepEqual(frames.filter((f) => styles.split(f).length < 3 && !words.has(f)), []);
});
