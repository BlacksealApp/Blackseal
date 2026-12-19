const { app, BrowserWindow } = require("electron");
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const home = fs.mkdtempSync("/private/tmp/bs-v2-");
const data = path.join(home, "data");
fs.mkdirSync(data);
assert.equal(fs.realpathSync(data), data);
assert.equal(fs.statSync(home).mode & 0o077, 0);
delete process.env.CODEX_HOME;
delete process.env.CLAUDE_CONFIG_DIR;
require("./fakes.cjs").modelFixtures(home);
Object.assign(process.env, { HOME: home, SHELL: "/bin/sh", TMPDIR: home, BLACKSEAL_DATA: data });
app.setPath("sessionData", data);
const populated = process.argv.includes("--populated");
const keys = process.argv.includes("--keys"), workflow = keys || process.argv.includes("--workflows");
if (workflow) {
  const fake = fs.readFileSync(path.join(__dirname, "v2-provider.cjs"), "utf8");
  require("./fakes.cjs").install(home, "claude", fake);
  const dir = path.join(home, "Sample Project");
  fs.mkdirSync(dir);
  require("electron").dialog.showOpenDialog = async (_, options) => {
    assert.ok(options.properties.includes("openDirectory"));
    return { canceled: false, filePaths: [dir] };
  };
}
const existing = process.argv.includes("--existing-empty");
if (existing) {
  fs.writeFileSync(path.join(data, "workspace.json"), JSON.stringify({ panes: [], prefs: { notify: false } }));
  fs.writeFileSync(path.join(data, "mail.json"), JSON.stringify([
    { id: "team-test", kind: "message", from: "Atlas", fromId: "a", toId: "b", toName: "Nova", body: "Have you reviewed this?", at: Date.now(), agentRead: false, read: false, files: [] },
    { id: "archived", kind: "delivery", title: "Saved report", body: "Test", at: Date.now(), archived: Date.now(), read: true, files: [] },
  ]));
}
const { safeStorage, Notification, globalShortcut } = require("electron");
Notification.isSupported = globalShortcut.register = () => false;
const vault = new Map();
let unlocked = false;
safeStorage.isEncryptionAvailable = () => unlocked;
safeStorage.encryptString = (value) => {
  const handle = require("node:crypto").randomBytes(32);
  vault.set(handle.toString("hex"), value);
  return handle;
};
safeStorage.decryptString = (handle) => vault.get(handle.toString("hex"));
const voice = require("../core/dictation.cjs");
const helper = require("./fakes.cjs").install(home, "fake-voice", `#!/bin/sh
echo '{"kind":"partial","text":"Listening to fixture"}'
read command
[ "$command" = stop ] && echo '{"kind":"final","text":"Spoken fixture"}'
`);
require.cache[require.resolve("../core/dictation.cjs")].exports = (_, emit) => voice(helper, emit);
if (populated || process.env.BS_BACKGROUND) app.on("browser-window-created", (_, w) => {
  w.show = () => w.showInactive();
  w.setPosition(-6000, -6000);
});
if (populated) require("./v2-populated.cjs").fixtures(require("electron").ipcMain);
require("../core/main.cjs");
assert.equal(app.getPath("userData"), data);
assert.equal(app.getPath("sessionData"), data);
const daemon = () => JSON.parse(fs.readFileSync(path.join(data, "daemon.json"))).pid;
const errors = [];
app.on("web-contents-created", (_, wc) => {
  wc.on("console-message", (m) => {
    if (m.level === "error") errors.push(m.message + " at " + m.sourceId + ":" + m.lineNumber);
  });
});
async function exercise() {
  const win = BrowserWindow.getAllWindows()[0], wc = win.webContents;
  wc.setBackgroundThrottling(false);
  const js = (source) => wc.executeJavaScript(source);
  async function until(source) {
    for (let i = 0; i < 100; i++) {
      if (await js("Boolean(" + source + ")")) return;
      if (errors.length) break;
      await delay(100);
    }
    throw Error(source + " | " + await js("document.body.innerText.slice(-450)"));
  }
  await until('document.querySelector("#connection")?.innerText.includes("Keychain")');
  unlocked = true;
  await js('document.querySelector("#connection button").click()');
  if (existing) {
    await until('document.querySelector("#connection").hidden && document.querySelector(".side-search")');
    assert.equal(await js('!!document.querySelector(".settings-window")'), false);
    assert.equal(await js('document.querySelectorAll(".row--agent").length'), 0);
    wc.send("event", "navigate", { mail: "archived" });
    await until('document.querySelector(".inb-reader h2")?.textContent === "Saved report"');
    await js('document.querySelector("[data-act=mailFilter][data-v=team]").click()');
    await until('document.querySelector(".inb-reader h2")?.textContent === "Atlas → Nova"');
    assert.equal(await js('document.querySelectorAll(".inb-reader button").length'), 0);
    assert.equal(await js('desk.action("snapshot", {}).then(s=>s.mail.find(m=>m.id==="team-test").agentRead)'), false);
    console.log("Existing empty profile and archived delivery navigation passed");
    assert.deepEqual(errors, []);
    return;
  }
  await until('document.querySelector(".sw-head h1")?.innerText === "Connections"');
  assert.equal(await js('document.querySelectorAll(".row--agent").length'), 0);
  await until('document.querySelector("#connection").hidden && document.querySelector(".sw-body").offsetHeight > 0');
  console.log("Fresh setup passed");
  async function shot(name) {
    if (!process.env.BS_CAPTURE) return;
    await delay(450);
    const file = process.env.BS_CAPTURE;
    fs.writeFileSync(name === "settings" ? file : file + "." + name + ".png", (await wc.capturePage()).resize({width:960}).toPNG());
  }
  await shot("settings");
  await js('document.querySelector(".sw-nav [data-v=team]").click()');
  assert.deepEqual(await js('[...document.querySelectorAll("[data-limit]")].map(el=>el.value)'), ["6","1","75"]);
  await js('document.querySelector("[data-set=editRole]").click()');
  await until('document.querySelector(".role-text")?.clientWidth > 300');
  await delay(500);
  assert.ok(await js('document.elementFromPoint(innerWidth/2, innerHeight/2).matches(".role-text")'));
  await js('document.querySelector(".role-sheet [data-close]").click()');
  wc.send("event","fullscreen",true);
  await until('document.querySelector(".side-toggle").getBoundingClientRect().left === 12');
  wc.send("event","fullscreen",false);
  await until('document.querySelector(".side-toggle").getBoundingClientRect().left === 86');
  assert.ok(await js('document.querySelector(".sw-close svg path") && document.querySelector(".sw-close").getBoundingClientRect().left < document.querySelector(".settings-window").getBoundingClientRect().left + 24'));
  assert.equal(await js('document.querySelector(".side-toggle").getBoundingClientRect().top + 14'), 34);
  await js('document.querySelectorAll(".sw-nav button").forEach(button => button.click())');
  assert.equal(await js('document.querySelector(".sw-head h1").innerText'), "Software Update");
  await js('document.querySelector(".sw-close").click()');
  async function click(selector) {
    const element = 'document.querySelector(' + JSON.stringify(selector) + ')';
    await until(element + ' && !' + element + '.disabled');
    await js(element + '.click()');
  }
  const type = (selector, value) => js(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  if (populated) {
    await until('!document.querySelector(".settings-window")');
    await require("./v2-populated.cjs").check({ js, until, click, type, shot, win });
    assert.deepEqual(errors, []);
    return;
  }
  if (workflow) {
    await require(keys ? "./v2-keys.cjs" : "./v2-workflows.cjs")({ js, until, click, type, home, wc, win, daemon });
    assert.deepEqual(errors, []);
    return;
  }
  await click(".sidebar [data-act=newAgent]");
  await until('document.querySelector(".na .list + .list")');
  await shot("form");
  assert.ok(await js('document.querySelector(".na .list + .list").offsetTop > document.querySelector(".na .list").offsetTop + document.querySelector(".na .list").offsetHeight'));
  const select = label => js('[...document.querySelectorAll(".menu:not(.out) .t")].find(t => t.textContent === ' + JSON.stringify(label) + ').click()');
  for (const [provider, labels] of Object.entries(require("./fakes.cjs").catalog)) {
    await click(".na [data-field=kind]");
    await select(provider);
    await click(".na [data-field=model]");
    assert.deepEqual(await js('[...document.querySelectorAll(".menu:not(.out) .t")].map(t => t.textContent)'), ["Default", ...labels, "Custom Model ID…"]);
    await select(labels.at(-1));
  }
  await click(".na [data-field=kind]");
  await select("Shell");
  await type(".na [data-text=name]", "Vega");
  await click(".sheet--na [data-save]");
  await until('document.querySelector(".row--agent")?.innerText.includes("Vega")');
  const id = await js('document.querySelector(".row--agent").dataset.agent');
  await until('document.querySelector(".toolbar h1")?.innerText === "Vega"');
  await click(".toolbar [data-act=inspector]");
  await click(".inspecting [data-act=editAgent]");
  await type(".sheet--na:not(.out) [data-text=name]", "Vega II");
  await click(".sheet--na:not(.out) [data-save]");
  await until('document.querySelector(".inspector h2")?.textContent === "Vega II"');
  assert.equal(await js('document.querySelector(".row--agent").dataset.agent'), id);
  await click(".inspector [data-act=inspector]");
  await click(".sidebar [data-go=home]");
  await until('document.querySelector("[data-act=assignee] svg path")');
  assert.equal(await js('document.querySelector("[data-act=assignee]").textContent'), "");
  assert.equal(await js('document.querySelector("[data-act=assignee]").ariaLabel'), "Assign automatically");
  await until('matchMedia("(prefers-reduced-transparency: reduce)").matches || document.documentElement.dataset.glass === "native"');
  await shot("star");
  assert.ok(await js('(() => { const b = document.querySelector("[data-act=assignee]"), r = b.getBoundingClientRect(), i = b.querySelector("svg").getBoundingClientRect(); return Math.abs(i.x + i.width/2 - r.x - r.width/2) < 1 && r.width === r.height })()'));
  await js('document.documentElement.dataset.transparency="reduce"');
  await until('!document.documentElement.dataset.glass');
  await js('delete document.documentElement.dataset.transparency');
  await until('matchMedia("(prefers-reduced-transparency: reduce)").matches || document.documentElement.dataset.glass === "native"');
  await click(".side-search");
  await type(".spotlight input", "vega ii");
  await js('document.querySelector(".spotlight input").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter"}))');
  await until('document.querySelector(".xterm")');
  console.log("Editor, inspector, star and search passed");
  await js('window.events = []; window.unsubscribe = desk.listen((event, value) => events.push({event, value})); void 0');
  await click("[data-act=startTerminal]");
  await until('events.some(e => e.event === "output")');
  await js(`desk.resize(${JSON.stringify(id)}, 93, 29); desk.write(${JSON.stringify(id)}, "stty size; echo $((331*7))\\r")`);
  await until('events.filter(e => e.event === "output").map(e => e.value.chunk).join("").includes("29 93\\r\\n2317")');
  await click("[data-act=endTerminal]");
  await until('events.some(e => e.event === "exit")');
  await js("events.length = 0");
  await click("[data-act=startTerminal]");
  await until('events.some(e => e.event === "output") && document.querySelector("[data-act=endTerminal]")');
  const pid = daemon();
  process.kill(pid, "SIGTERM");
  await until('events.some(e => e.event === "connection" && e.value.connected)');
  assert.notEqual(daemon(), pid);
  assert.deepEqual(await js('events.filter(e => e.event === "connection").map(e => e.value.connected)'), [false, true]);
  await until('document.querySelector("[data-act=startTerminal]")');
  const before = await js('unsubscribe(); events.length');
  await js('desk.action("renameAgent", { id: ' + JSON.stringify(id) + ', name: "Vega III" })');
  await until('document.querySelector(".toolbar h1")?.innerText === "Vega III"');
  assert.equal(await js("events.length"), before);
  await click(".sidebar [data-go=home]");
  await until('document.querySelector("[data-act=assignee]")');
  wc.send("event", "navigate", { agent: id });
  await until('document.querySelector(".toolbar h1")?.innerText === "Vega III"');
  wc.send("event", "navigate", { page: "settings" });
  await click(".sw-close");
  console.log("Terminal, reconnect and navigation passed");
  const loaded = new Promise(resolve => wc.once("did-finish-load", resolve));
  wc.reload();
  await loaded;
  await until('document.querySelector(".row--agent")?.innerText.includes("Vega III")');
  assert.equal(await js('!!document.querySelector(".settings-window")'), false);
  assert.equal(await js('document.querySelector(".row--agent").dataset.agent'), id);
  await click(".row--agent");
  await click(".toolbar [data-go=workspace]");
  await until('document.querySelector(".tile-body .xterm-screen")?.offsetHeight > 0');
  await click(".row--agent");
  await click(".toolbar [data-act=inspector]");
  await click(".inspector [data-act=inspTab][data-v=files]");
  await click(".inspector [data-act=deleteAgent]");
  await click(".alert .btn--danger");
  await until('!document.querySelector(".row--agent") && !document.querySelector(".window.inspecting")');
  await js('document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", metaKey: true, bubbles: true }))');
  await until('document.querySelector(".spotlight:not(.out) input")');
  await type(".spotlight:not(.out) input", "connections");
  await click(".spotlight:not(.out) .mi");
  await until('document.querySelector(".sw-head h1")?.innerText === "Connections"');
  assert.equal(await js('document.querySelectorAll(".spotlight").length'), 0);
  console.log("Reload, delete and Command-K passed");
  assert.deepEqual(errors, []);
}
app.whenReady().then(exercise).then(() => finish(0), err => {console.error(err,errors.slice(0,5),home); finish(1);});
function finish(code) {
  try {
    require("./fakes.cjs").closeProfile(home);
  } catch (error) {
    console.error(error);
    code = 1;
  }
  app.exit(code);
}
