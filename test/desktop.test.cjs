const test = require("node:test"), assert = require("node:assert/strict");
const { compileFunction } = require("node:vm"), { readFileSync } = require("node:fs");
const path = require("node:path"), { EventEmitter } = require("node:events");

function desktop() {
  const notices = [], writes = [], events = [];
  const app = {
    setName() {}, setPath() {}, getPath: () => "/unused", on() {},
    requestSingleInstanceLock: () => false, exit() {},
    setLoginItemSettings: v => writes.push(v),
    getLoginItemSettings: () => ({ openAtLogin: false }),
  };
  const win = {
    isDestroyed: () => false, isMinimized: () => false, isFocused: () => win.focused,
    show() {}, focus() {}, webContents: { send: (...args) => events.push(args) },
  };
  class Notification extends EventEmitter {
    static isSupported() { return win.supported; }
    constructor(options) { super(); this.options = options; }
    show() { notices.push(this); }
  }
  const file = require.resolve("../core/main.cjs");
  const load = compileFunction(readFileSync(file, "utf8") + "\nwin = fake; return { heard, local };", ["require", "__dirname", "fake"]);
  const api = load(id => id === "electron" ? { app, Notification } : id === "./updater.cjs" ? { stamp() {} } : id === "./component-inspection.cjs" ? { selections: () => ({}), endpoint() {} } : id.startsWith("node:") ? require(id) : () => ({}), path.dirname(file), win);
  return { ...api, win, notices, writes, events, app };
}

test("notification routing and sound follow snapshots and patches", () => {
  const { heard, win, notices, events } = desktop();
  for (const source of ["state", "connection"])
    for (let bits = 0; bits < 16; bits++) {
      const prefs = { notify: !!(bits & 1), sounds: !!(bits & 2) };
      win.focused = !!(bits & 4);
      win.supported = !!(bits & 8);
      heard(source, { connected: true, ...(source === "state" ? { prefs } : { state: { prefs } }) });
      heard("state", {});
      for (const kind of ["delivery", "question", "permission", "other", "reply", "error", "automatic", "stopped"]) {
        const mail = ["delivery", "question", "permission", "other"].includes(kind);
        const body = "x".repeat(210);
        heard(mail ? "arrived" : "finished", { kind, agent: "a", id: "m", title: body, text: body, ended: kind, automatic: kind === "automatic" });
        const expected = prefs.notify && !win.focused && win.supported && !["other", "automatic", "stopped"].includes(kind);
        assert.equal(notices.length, Number(expected));
        if (!expected) continue;
        const notice = notices.pop();
        assert.equal(notice.options.silent, !prefs.sounds);
        assert.equal(notice.options.body, body.slice(0, 200));
        notice.emit("click");
        assert.deepEqual(events.at(-1), ["event", "navigate", { agent: "a", ...(mail ? { mail: kind === "permission" ? null : "m" } : {}) }]);
      }
    }
});

test("login requires a packaged app and reports OS readback", () => {
  const { app, local, writes } = desktop();
  assert.throws(() => local.openAtLogin({ on: true }), /installed/);
  assert.deepEqual(writes, []);
  app.isPackaged = true;
  for (const on of [true, false, "true"]) assert.equal(local.openAtLogin({ on }), false);
  assert.deepEqual(writes, [true, false, false].map(openAtLogin => ({ openAtLogin })));
});
