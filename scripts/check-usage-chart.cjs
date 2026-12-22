require("./strip.cjs");
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { selections, resolve } = require("../core/component-inspection.cjs");

const base = path.join(__dirname, "..");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "chart-fixture-"));
app.setPath("userData", profile);
app.on("quit", () => fs.rmSync(profile, { recursive: true, force: true }));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: { sandbox: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false } });
  const contents = win.webContents;
  const css = ["tokens", "base", "components", "screens", "workspace"].map(name => fs.readFileSync(path.join(base, "ui/css", name + ".css"), "utf8")).join("\n");
  const read = file => fs.readFileSync(path.join(base, "ui/js", file), "utf8");
  const usage = read("views/usage.js");
  const chart = usage.slice(usage.indexOf("function claudeBreakdown("), usage.indexOf('document.addEventListener("pointerover"'));
  const inspect = read("component-inspection.js");
  const preview = inspect.slice(inspect.indexOf("async function chartPreview"), inspect.indexOf("async function preview("));
  await win.loadURL("data:text/html;charset=UTF-8," + encodeURIComponent('<style>' + css + '</style><main class="usage"></main>'));
  const measure = () => contents.executeJavaScript(`(() => {
    const el = document.querySelector(".usage");
    const { x, y, width, height } = el.getBoundingClientRect();
    return { component: "usage", bounds: { x, y, width, height }, styles: { gap: getComputedStyle(el).gap } };
  })()`);
  await contents.executeJavaScript(`(() => {
    const ui = { usage: { range: "today" } }, trend = { claudeUsage: { input: [1], writes: [2], reads: [3], output: [4] } }, RANGES = { today: ["Today", 1] }, PROVIDERS = { test: { name: "Test", color: "blue" } };
    const providers = () => ["test"], slots = () => ({ bars: [1,2,4].map(test => ({ title: "Demo", values: { test } })), axis: [] });
    const sumOf = v => v.test, dots = (...parts) => parts.join(" · "), compact = String, esc = String, compare = () => "";
    ${chart}
    const el = document.querySelector(".usage");
    el.style.cssText = "display:grid;gap:36px;width:700px";
    el.innerHTML = chart() + "<div>Fixture</div>";
  })()`);
  assert.match(await contents.executeJavaScript('document.querySelector(".u-claude-usage").textContent'), /1 input · 2 cache writes · 3 cache reads · 4 output/);
  const store = selections({ base, enabled: true, allowChartPreview: true });
  const before = resolve(base, store.get(store.select(await measure()).id));
  assert.equal(before.styles.gap, "36px");
  assert.ok(before.source.line);
  await contents.executeJavaScript('document.querySelector(".usage").style.gap = "12px"');
  const { id } = store.select(await measure());
  const after = resolve(base, store.get(id));
  assert.equal(after.styles.gap, "12px");
  assert.equal(before.bounds.height - after.bounds.height, 24);
  const request = await contents.executeJavaScript(`(async () => {
    const valid = () => {}, api = (_, request) => request;
    ${preview}
    return chartPreview({ id: ${JSON.stringify(id)}, element: document.querySelector(".usage") });
  })()`);
  const png = await store.capture(request, contents);
  assert.match(png, /^data:image\/png;base64,iVBOR/);
  console.log("Usage component gap, source mapping and chart-only PNG preview passed");
  win.destroy();
  app.quit();
}).catch(error => {
  console.error(error.message.slice(0, 300));
  app.exit(1);
});
