const { app, BrowserWindow } = require("electron");
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const home = fs.mkdtempSync("/private/tmp/bs-v2-");
const data = path.join(home, "data");
fs.mkdirSync(data);
require("./fakes.cjs").install(home, "agy", "#!/bin/sh\nexit 1\n");
Object.assign(process.env, { HOME: home, TMPDIR: home, BLACKSEAL_DATA: data });
app.setPath("sessionData", data);
const { safeStorage } = require("electron");
const vault = new Map();
let unlocked = false;
safeStorage.isEncryptionAvailable = () => unlocked;
safeStorage.encryptString = (value) => {
  const handle = require("node:crypto").randomBytes(32);
  vault.set(handle.toString("hex"), value);
  return handle;
};
safeStorage.decryptString = (handle) => vault.get(handle.toString("hex"));
require("../core/main.cjs");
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
      if (await js(source)) return;
      if (errors.length) break;
      await delay(100);
    }
    throw Error(source + " | " + await js("document.body.innerText.slice(0,250)"));
  }
  await until('document.querySelector("#connection")?.innerText.includes("Keychain")');
  unlocked = true;
  await js('document.querySelector("#connection button").click()');
  await until('document.querySelector(".sw-head h1")?.innerText === "Connections"');
  assert.equal(await js('document.querySelectorAll(".row--agent").length'), 0);
  await until('document.querySelector("#connection").hidden && document.querySelector(".sw-body").offsetHeight > 0');
  wc.invalidate();
  await delay(650);
  console.log("Fresh setup", await js('document.body.innerText.slice(0,190)'));
  if (process.env.BS_CAPTURE) fs.writeFileSync(process.env.BS_CAPTURE, (await wc.capturePage()).resize({width:800}).toPNG());
  await js('document.querySelectorAll(".sw-nav button").forEach(button => button.click())');
  assert.equal(await js('document.querySelector(".sw-head h1").innerText'), "Software Update");
  await js('document.querySelector(".sw-close").click()');
  await js('window.desk.action("addAgent",{name:"Vega",provider:"shell"})');
  await until('document.querySelector(".row--agent")?.innerText.includes("Vega")');
  await until('document.querySelector("[data-act=assignee] svg path")');
  assert.equal(await js('document.querySelector("[data-act=assignee]").textContent'), "");
  assert.equal(await js('document.querySelector("[data-act=assignee]").ariaLabel'), "Pick for Me");
  console.log("Agent patch and star passed");
  const loaded = new Promise(resolve => wc.once("did-finish-load", resolve));
  wc.reload();
  await loaded;
  await until('document.querySelector(".row--agent")?.innerText.includes("Vega")');
  assert.equal(await js('!!document.querySelector(".settings-window")'), false);
  console.log("Reload passed");
  assert.deepEqual(errors, []);
}
app.whenReady().then(exercise).then(() => finish(0), err => {console.error(err,errors.slice(0,5),home); finish(1);});
function finish(code) {
  try {
    const {pid} = JSON.parse(fs.readFileSync(path.join(data,"daemon.json")));
    process.kill(pid,"SIGTERM");
  } catch {}
  app.exit(code);
}

