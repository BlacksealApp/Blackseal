const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  vm = require("node:vm"),
  { EventEmitter } = require("node:events"),
  keepSettings = require("../core/window-settings.cjs");

test("the window's settings are kept in the data folder and written only when they change", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-settings-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, "window.json"),
    localStorage = { theme: "dark", drafts: '{"a":"\u2028 hi"}' };
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { executeJavaScript: async (code) => vm.runInNewContext(code, { localStorage }) }),
  });
  const keep = keepSettings(win, file);
  await keep();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), localStorage);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const first = fs.statSync(file).ino;
  await keep();
  await keepSettings(win, file)();
  assert.equal(fs.statSync(file).ino, first);
  localStorage.theme = "light";
  win.emit("blur");
  await new Promise(setImmediate);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).theme, "light");
  win.webContents.executeJavaScript = () => Promise.reject(Error("gone"));
  await keep();
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).theme, "light");
});
