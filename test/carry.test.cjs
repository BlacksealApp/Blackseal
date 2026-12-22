const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path"),
  vm = require("node:vm");

const carry = fs.readFileSync(path.join(__dirname, "../crates/app/src/carry.js"), "utf8").trimEnd();

test("Electron's window settings are taken once and never replace newer ones", () => {
  const kept = new Map([["theme", "light"]]);
  const localStorage = { getItem: (name) => kept.get(name) ?? null, setItem: (name, value) => void kept.set(name, value) };
  const window = {};
  window.top = window;
  const run = (saved, page = window) => vm.runInNewContext(`(${carry})(${JSON.stringify(saved)});`, { window: page, localStorage });
  run({ accent: "red" }, { top: null });
  assert.equal(kept.size, 1);
  run({ theme: "dark", drafts: '{"a":"\u2028</script>"}' });
  assert.deepEqual([...kept], [["theme", "light"], ["drafts", '{"a":"\u2028</script>"}'], ["carried", "1"]]);
  run({ accent: "red" });
  assert.equal(kept.has("accent"), false);
});
