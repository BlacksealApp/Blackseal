const test = require("node:test"),
  assert = require("node:assert/strict");
const { withLevels } = require("../core/models.cjs");

test("Antigravity models offer the effort levels their own family has", () => {
  const list = withLevels([
    { id: "gemini-4-neon-low", label: "Neon Low" },
    { id: "gemini-4-neon-high", label: "Neon High" },
    { id: "gemini-4-neon-medium", label: "Neon Medium" },
    { id: "gemini-4-flash", label: "Flash" },
    { id: "other-high", label: "Other" },
  ]);
  const by = Object.fromEntries(list.map((m) => [m.id, m.levels]));
  assert.deepEqual(by["gemini-4-neon-high"], ["low", "medium", "high"]);
  assert.deepEqual(by["gemini-4-neon-low"], ["low", "medium", "high"]);
  assert.deepEqual(by["gemini-4-flash"], []);
  assert.deepEqual(by["other-high"], []);
});

test("damaged rows in the saved model list are left out", (t) => {
  const fs = require("node:fs"),
    os = require("node:os"),
    path = require("node:path"),
    cp = require("node:child_process");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bs-models-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".gemini/config"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".gemini/config/blackseal-models.json"),
    JSON.stringify([{}, null, 5, { id: 5 }, { id: "gemini-4-flash", label: "Flash" }]),
  );
  const script = `console.log(JSON.stringify(require(${JSON.stringify(path.join(__dirname, "../core/models.cjs"))}).models().antigravity))`;
  const out = cp.execFileSync(process.execPath, ["-e", script], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
  assert.deepEqual(JSON.parse(out).map((m) => m.id), ["gemini-4-flash"]);
});

test("an empty model list is retried at once and the saved list is private and whole", async (t) => {
  const fs = require("node:fs"),
    os = require("node:os"),
    path = require("node:path"),
    cp = require("node:child_process");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bs-models-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "agy"),
    `#!/bin/sh\nif [ -f "${home}/seen" ]; then printf 'gemini-4-neon-low\\tNeon Low\\ngemini-4-neon-high\\tNeon High\\n'; fi\ntouch "${home}/seen"\n`,
    { mode: 0o755 },
  );
  const script = `
    const m = require(${JSON.stringify(path.join(__dirname, "../core/models.cjs"))});
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    (async () => {
      m.models();
      await wait(600);
      const first = m.models().antigravity;
      await wait(600);
      console.log(JSON.stringify({ first, second: m.models().antigravity }));
    })();
  `;
  const out = cp.execFileSync(process.execPath, ["-e", script], {
    env: { HOME: home, PATH: bin + ":" + process.env.PATH },
    encoding: "utf8",
  });
  const { first, second } = JSON.parse(out);
  assert.deepEqual(first, []);
  assert.deepEqual(second.map((m) => m.levels), [["low", "high"], ["low", "high"]]);
  const file = path.join(home, ".gemini/config/blackseal-models.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).length, 2);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["blackseal-models.json"]);
});
