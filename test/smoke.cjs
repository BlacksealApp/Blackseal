// Run with node_modules/.bin/electron test/smoke.cjs
const { app, BrowserWindow } = require("electron"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const folder = fs.mkdtempSync(path.join(os.tmpdir(), "bs-smoke-"));
app.setPath("userData", folder);
fs.writeFileSync(
  path.join(folder, "workspace.json"),
  JSON.stringify({
    cwd: folder,
    servers: [],
    mail: [],
    panes: Array.from({ length: 4 }, (_, i) => ({
      name: "Test " + i,
      provider: "shell",
      enabled: [],
      model: "",
    })),
  }),
);
require("../core/main.cjs");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
app
  .whenReady()
  .then(async () => {
    const w = BrowserWindow.getAllWindows()[0],
      wc = w.webContents;
    wc.on("console-message", (_, m) => {
      if (m.level === "error") console.error(m.message);
    });
    const js = (source) => wc.executeJavaScript(source);
    await new Promise((r) => wc.once("did-finish-load", r));
    await delay(650);
    assert.equal(await js("document.querySelectorAll('section').length"), 4);
    await js("Promise.all([0,1,2,3].map(launch))");
    await delay(550);
    assert.equal(await js("state.running.length"), 4);
    await js("slots.forEach((_,i)=>api.write(i,'echo $((278*3))\\r'))");
    await delay(700);
    assert.equal(
      await js(
        "slots.every(s=>Array.from({length:s.term.rows},(_,n)=>s.term.buffer.active.getLine(n)?.translateToString(true)).includes('834'))",
      ),
      true,
    );
    await js(
      "openPage('servers');openPage('mail');openPage('usage');openPage('control');close()",
    );
    console.log(
      "PASS: four interactive shells, terminal output and all drawers",
    );
    app.quit();
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
setTimeout(() => app.exit(2), 15000).unref();
