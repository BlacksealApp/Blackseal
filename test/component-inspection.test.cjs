require("../scripts/strip.cjs");
const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const { selections, resolve, endpoint, sources, TTL } = require("../core/component-inspection.cjs");
const BASE = path.join(__dirname, "..");
const fixture = () => ({ component: "usage", bounds: { x: 2, y: 4, width: 500, height: 300 }, styles: { display: "grid", gap: "12px", "font-size": "14px" } });

test("inspection and capture are denied by default, including unknown senders", async () => {
  const store = selections({ base: BASE });
  assert.equal(store.config().enabled, false);
  assert.equal(store.config().capture, false);
  assert.throws(() => store.select(fixture()), /disabled/);
  assert.throws(() => store.get("missing"), /disabled/);
  assert.throws(() => store.capture(), /disabled/);
  const webContents = { mainFrame: {} };
  const run = endpoint({ window: () => ({ webContents }), client: () => null, store });
  await assert.rejects(run({ sender: {}, senderFrame: {} }, "config"), /Unknown window/);
  await assert.rejects(run({ sender: webContents, senderFrame: {} }, "config"), /Unknown window/);
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  await assert.rejects(run(event, "select", fixture()), /disabled/);
  await assert.rejects(run(event, "capture", { preview: true, share: true }), /disabled/);
});

test("only layout fields survive inspection, never text, attributes, state or arbitrary style values", () => {
  const store = selections({ base: BASE, enabled: true });
  const value = { ...fixture(), textContent: "private-chat", innerHTML: "password", attributes: { title: "secret" }, state: { token: "private-credential-739" }, errors: ["private-stack"] };
  Object.assign(value.styles, { background: 'url(secret)', display: "private-secret", "font-size": "var(--credential)", gap: "12px", width: "safe-token" });
  const { id } = store.select(value);
  const report = resolve(BASE, store.get(id));
  const serialized = JSON.stringify(report);
  for (const secret of ["private-chat", "password", "private-secret", "private-stack", "private-credential-739", "safe-token", "url(secret)"]) assert.equal(serialized.includes(secret), false);
  assert.deepEqual(report.styles, { gap: "12px" });
  assert.deepEqual(report.state, {});
  assert.deepEqual(report.errors, []);
  assert.equal(report.source.file, "ui/js/views/usage.js");
  assert.ok(report.source.line > 0);
  assert.equal(report.mismatch, false);
  assert.equal(report.capture.enabled, false);
  assert.throws(() => store.select({ ...fixture(), component: "../../secrets" }), /supported/);
  assert.throws(() => store.select({ ...fixture(), bounds: { ...fixture().bounds, width: Infinity } }), /bounds/);
});

test("IDs expire, supersede earlier IDs, are copied, and clear on navigation", () => {
  let now = 1000;
  const store = selections({ base: BASE, enabled: true, now: () => now });
  const first = store.select(fixture());
  const packet = store.get(first.id);
  packet.value.bounds.width = 999;
  assert.equal(store.get(first.id).value.bounds.width, 500);
  const next = store.select(fixture());
  assert.throws(() => store.get(first.id), /expired/);
  now += TTL;
  assert.throws(() => store.get(next.id), /expired/);
  assert.throws(() => resolve(BASE, packet, now), /expired/);
  const third = store.select(fixture());
  store.clear();
  assert.throws(() => store.get(third.id), /expired/);
});

test("source edits and a different build suppress mapping", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "blackseal-component-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, "ui/js/views"), { recursive: true });
  const file = path.join(base, "ui/js/views/usage.js");
  fs.writeFileSync(file, '\npage("usage", {});\n');
  const store = selections({ base, enabled: true });
  const { id } = store.select(fixture());
  const packet = store.get(id);
  assert.equal(resolve(base, packet).source.line, 2);
  fs.writeFileSync(file, '\n\npage("usage", {});\n');
  const changed = resolve(base, packet);
  assert.equal(changed.mismatch, true);
  assert.equal(changed.source, null);
  assert.notEqual(changed.buildRevision, changed.sourceRevision);
  assert.throws(() => resolve(base, { ...packet, revision: "secret" }), /revision/);
  assert.equal(sources(base), changed.sourceRevision);
});

test("the IPC endpoint sends only a valid selection packet to the daemon", async () => {
  const store = selections({ base: BASE, enabled: true });
  const webContents = { mainFrame: {} }, event = { sender: webContents, senderFrame: webContents.mainFrame };
  const calls = [];
  const run = endpoint({ window: () => ({ webContents }), client: () => ({ call: (op, args) => { calls.push(op); return resolve(BASE, args.packet); } }), store });
  const { id } = await run(event, "select", fixture());
  assert.equal((await run(event, "resolve", id)).selection, id);
  assert.deepEqual(calls, ["inspectComponent"]);
  await run(event, "clear");
  await assert.rejects(run(event, "resolve", id), /expired/);
  await assert.rejects(run(event, "desktop", id), /unavailable/);
  assert.deepEqual(calls, ["inspectComponent"]);
});

async function renderer(enabled = true, capture = false) {
  const vm = require("node:vm");
  const store = selections({ base: BASE, enabled, allowChartPreview: capture });
  const listeners = {}, changes = [], sent = [], menus = [], previews = [];
  const ui = { page: "usage", agent: null };
  const nodes = { select: { value: "agent-one" }, textarea: { value: "Fix the spacing" }, "[data-share]": { disabled: false } };
  const context = {
    window: { desk: { inspectComponent: async (action, value) => {
      if (action === "config") return store.config();
      if (action === "select") return store.select(value);
      if (action === "resolve") return resolve(BASE, store.get(value));
      if (action === "clear") return store.clear();
      if (action === "capture" && capture) return "data:image/png;base64,AAAA";
      throw Error("Capture disabled");
    } }, addEventListener() {} },
    requestAnimationFrame: fn => fn(), innerWidth: 800, innerHeight: 600,
    document: { querySelectorAll: () => [], querySelector: () => ({}), addEventListener: (event, callback) => { listeners[event] = callback; } },
    MutationObserver: class { constructor(fn) { changes.push(fn); } observe() {} },
    ui, agents: () => [{ id: "agent-one", name: "Agent One", provider: "codex" }],
    call: async (op, args) => { sent.push({ op, args }); if (op === "attach") return [{ path: "chart.png" }]; },
    esc: (value) => String(value).replaceAll("<", "&lt;"),
    menu: (anchor, items) => menus.push(items), at: () => ({}), toast() {}, attempt: (fn) => fn(),
    sheet: (html, options) => {
      const el = { html, querySelector: (key) => nodes[key], close: () => options.onClose() };
      previews.push(el);
      return el;
    },
    getComputedStyle: () => ({ getPropertyValue: (key) => fixture().styles[key] || "" }),
    Date, crypto: { randomUUID: () => "share-id" },
  };
  const code = fs.readFileSync(path.join(BASE, "ui/js/component-inspection.js"), "utf8").replace(/^import .*;\n/gm, "");
  vm.runInNewContext(code, context);
  await new Promise((done) => setImmediate(done));
  const chart = { querySelector: () => null, textContent: "", getBoundingClientRect: () => ({ left: 10, top: 10, right: 100, bottom: 80 }) };
  const element = { querySelector: () => chart, isConnected: true, contains: () => false, getBoundingClientRect: () => fixture().bounds };
  const event = (privateTarget = false) => ({ defaultPrevented: false, target: { closest: (selector) => selector === ".usage" ? element : selector === ".u-chart" ? chart : privateTarget && selector.includes("textarea") ? {} : null }, preventDefault() { this.defaultPrevented = true; } });
  return { listeners, changes, sent, menus, previews, ui, nodes, event, element };
}

test("renderer remains inert by default and ignores private targets", async () => {
  const disabled = await renderer(false);
  assert.equal(disabled.listeners.contextmenu, undefined);
  const pilot = await renderer();
  pilot.listeners.contextmenu(pilot.event(true));
  assert.equal(pilot.menus.length, 0);
  pilot.listeners.contextmenu(pilot.event());
  assert.equal(pilot.menus[0][0].label, "Ask Agent About This…");
});

test("renderer previews metadata, requires explicit share, and never attaches an image", async () => {
  const pilot = await renderer();
  pilot.listeners.contextmenu(pilot.event());
  await pilot.menus[0][0].run();
  assert.equal(pilot.previews.length, 1);
  assert.equal(pilot.sent.length, 0);
  assert.match(pilot.previews[0].html, /Region capture is unavailable/);
  await pilot.nodes["[data-share]"].onclick();
  assert.equal(pilot.sent.length, 1);
  assert.equal(pilot.sent[0].op, "send");
  assert.deepEqual(Array.from(pilot.sent[0].args.images), []);
  assert.deepEqual(Array.from(pilot.sent[0].args.files), []);
  assert.equal(pilot.sent[0].args.id, "agent-one");
  assert.match(pilot.sent[0].args.text, /Fix the spacing/);
});

test("renderer navigation invalidates a preview before sharing", async () => {
  const pilot = await renderer();
  pilot.listeners.contextmenu(pilot.event());
  await pilot.menus[0][0].run();
  pilot.ui.page = "workspace";
  pilot.changes[0]();
  await assert.rejects(pilot.nodes["[data-share]"].onclick(), /expired/);
  assert.equal(pilot.sent.length, 0);
});

test("daemon operation requires the explicit development gate", { skip: !fs.existsSync(path.join(BASE, ".git")) }, async (t) => {
  const before = process.env.BLACKSEAL_COMPONENT_INSPECTION;
  t.after(() => {
    if (before === undefined) delete process.env.BLACKSEAL_COMPONENT_INSPECTION;
    else process.env.BLACKSEAL_COMPONENT_INSPECTION = before;
  });
  const ops = require("../core/ops.cjs")({ base: BASE, state: {}, jobs: new Map() });
  delete process.env.BLACKSEAL_COMPONENT_INSPECTION;
  await assert.rejects(ops.run("inspectComponent", {}), /disabled/);
  process.env.BLACKSEAL_COMPONENT_INSPECTION = "1";
  const store = selections({ base: BASE, enabled: true });
  const { id } = store.select(fixture());
  assert.equal((await ops.run("inspectComponent", { packet: store.get(id) })).selection, id);
  const installed = require("../core/ops.cjs")({ base: os.tmpdir(), state: {}, jobs: new Map() });
  await assert.rejects(installed.run("inspectComponent", { packet: store.get(id) }), /disabled/);
});

test("chart preview only captures an in-bounds rectangle for the current selection", async () => {
  const store = selections({ base: BASE, enabled: true, allowChartPreview: true });
  const images = [];
  const webContents = {
    mainFrame: {}, getZoomFactor: () => 1,
    capturePage: async rect => {
      images.push(rect);
      return { isEmpty: () => false, toPNG: () => Buffer.from("fixture") };
    },
  };
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const call = endpoint({ window: () => ({ webContents }), client: () => ({ call: (_, args) => resolve(BASE, args.packet) }), store });
  const { id } = store.select(fixture());
  const bounds = { x: 10, y: 10, width: 135, height: 70 };
  await assert.rejects(call(event, "capture", { id, bounds: { ...bounds, width: 520 } }), /region/);
  assert.equal(images.length, 0);
  assert.match(await call(event, "capture", { id, bounds }), /^data:image\/png;base64,/);
  assert.deepEqual(images, [bounds]);
  store.clear();
  await assert.rejects(call(event, "capture", { id, bounds }), /expired/);
  const other = store.select({ ...fixture(), component: "toolbar" });
  await assert.rejects(call(event, "capture", { id: other.id, bounds }), /Usage chart/);
  assert.equal(images.length, 1);
});

test("all registered layout components map to current declarations", () => {
  const store = selections({ base: BASE, enabled: true });
  for (const component of Object.keys(store.config().components)) {
    const { id } = store.select({ ...fixture(), component });
    const report = resolve(BASE, store.get(id));
    assert.ok(report.source.line > 0, component);
    assert.ok(fs.existsSync(path.join(BASE, report.source.styles)));
  }
});

test("image preview requires separate explicit share and cancellation creates no attachment", async () => {
  const pilot = await renderer(true, true);
  pilot.listeners.contextmenu(pilot.event());
  await pilot.menus[0][1].run();
  assert.match(pilot.previews[0].html, /Share chart image and layout/);
  pilot.previews[0].close();
  assert.equal(pilot.sent.length, 0);
  await pilot.menus[0][1].run();
  assert.equal(pilot.sent.length, 0);
  await pilot.nodes["[data-share]"].onclick();
  assert.deepEqual(pilot.sent.map(s => s.op), ["attach", "send"]);
  assert.equal(pilot.sent[1].args.images[0], "chart.png");
  assert.doesNotMatch(pilot.sent[1].args.text, /base64/);
});
