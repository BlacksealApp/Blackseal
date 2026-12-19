const { app, BrowserWindow, ipcMain, safeStorage, globalShortcut, Notification, Menu } = require("electron");
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const { setTimeout: wait } = require("node:timers/promises");
const { install } = require("./fakes.cjs");
const home = fs.mkdtempSync("/private/tmp/bs-v2-"), data = path.join(home, "data");
fs.mkdirSync(data);
assert.ok(app.isPackaged && fs.realpathSync(data) === data && !(fs.statSync(home).mode & 0o077));
for (const key of Object.keys(process.env)) {
  if (!["LANG", "USER", "LOGNAME", "__CF_USER_TEXT_ENCODING"].includes(key)) delete process.env[key];
}
Object.assign(process.env, {
  HOME: home, TMPDIR: home, BLACKSEAL_DATA: data, SHELL: "/bin/sh",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
});
app.setPath("sessionData", data);
fs.writeFileSync(path.join(home, "review-team"), "");
install(home, "claude", fs.readFileSync(path.join(__dirname, "v2-provider.cjs"), "utf8"));
require("./fakes.cjs").modelFixtures(home);
const vault = new Map();
safeStorage.isEncryptionAvailable = () => true;
safeStorage.encryptString = value => {
  const id = require("node:crypto").randomBytes(32);
  vault.set(id.toString("hex"), value);
  return id;
};
safeStorage.decryptString = id => vault.get(id.toString("hex"));
Notification.isSupported = globalShortcut.register = () => false;
const handle = ipcMain.handle.bind(ipcMain);
const permitted = new Set(("hello noteFile shareNote snapshot brief notes chats usage openChat newChat askHandoff renameChat removeChat send stop assign answer markRead archive removeMail " +
  "saveNote renameNote removeNote restoreNote pref theme glass badge used controlReady reconnect preview previewFile role suggestName renameAgent look " +
  "addAgent removeAgent configure model roles level assignRule createRole saveRole removeRole setting setKeybind resetKeybinds addServer removeServer toggleServer").split(" "));
let seeded = false;
ipcMain.handle = (channel, run) => handle(channel, async (event, op, args) => {
  if (channel !== "action") return run(event, op, args);
  if (op === "usage") {
    const sample = {
      claude: [22,48,31,12,64,88,52,40,70,61,43],
      codex: [8,30,12,0,22,41,38,12,36,28,0],
      gemini: [0,12,20,9,30,44,26,19,41,52,36],
      openrouter: [0,0,0,14,17,0,0,0,0,0,0],
    };
    const hours = {};
    for (const [kind, values] of Object.entries(sample)) {
      hours[kind] = Array.from({ length: 672 }, (_, i) =>
        (values[i % 24 - 10] || 0) * (i >= 648 ? 1000 : 500 + Math.floor(i / 24) * 370 % 1100));
    }
    const usage = {};
    const limit = (used_percent, window_minutes, seconds) => ({ used_percent, window_minutes, resets_at: Date.now() / 1000 + seconds });
    for (const [kind, short, week] of [["claude",74,42], ["codex",100,86], ["gemini",38,29]])
      usage[kind] = { limits: { primary: limit(short, 300, 3600), secondary: limit(week, 10080, 172800) } };
    event.sender.send("event", "usage", usage);
    return { hours, days: 28, start: new Date().setHours(0,0,0,0) - 27 * 86400000 };
  }
  if (op === "openrouter") return { summary: { source: "credits", cap: 10, spent: 3.58, remaining: 6.42, label: "Spent" } };
  if (!permitted.has(op)) throw Error("Unavailable in this temporary review build.");
  if (["addAgent", "configure"].includes(op) && ["shell", "command"].includes(args?.provider)) throw Error("Terminals are off in this review build.");
  if (op !== "hello") return run(event, op, args);
  const hello = async () => {
    const response = await run(event, op, args);
    response.state.settings.keys = { ...response.state.settings.keys, openrouter: true };
    return response;
  };
  if (seeded) return hello();
  seeded = true;
  await run(event, op, args);
  const { id } = await run(event, "addAgent", { name: "Lumen", provider: "claude", roles: ["lead"] });
  for (const [name, provider, roles] of [["Vega", "claude", ["frontend", "reviewer"]], ["Orion", "codex", ["backend"]], ["Halley", "antigravity", ["tester"]]]) await run(event, "addAgent", { name, provider, roles });
  for (const [name, text] of [
    ["Launch", "# Launch\n\nCheck [[Notes/Design]] and [[Notes/Testing]] before the release. See [[Notes/Release notes]]."],
    ["Design", "# Design\n\nReview toolbar spacing with [[Roles/frontend]]."],
    ["Testing", "# Testing\n\n- [x] Review [[Notes/Design]]\n- [ ] Verify the upgrade with [[Roles/tester]]."],
    ["Release notes", "# Release notes\n\nSummarize the changes from [[Notes/Design]]."],
  ]) await run(event, "saveNote", { name: "Notes/" + name, text });
  await run(event, "send", { id, text: "team check" });
  return hello();
});
if (process.argv.includes("--verify-review")) app.on("browser-window-created", (_, w) => {
  w.show = () => w.showInactive();
  w.setPosition(-6000, -6000);
});
require("../core/main.cjs");
app.setName("Blackseal Review");
assert.equal(app.getPath("userData"), data);
app.on("quit", () => require("./fakes.cjs").closeProfile(home));
app.whenReady().then(async () => {
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: app.name, submenu: [{ role: "quit" }] }, { role: "editMenu" }, { role: "viewMenu", submenu: [{ role: "togglefullscreen" }] }]));
  const wc = BrowserWindow.getAllWindows()[0].webContents;
  wc.on("did-finish-load", () => wc.insertCSS('body::after{content:"REVIEW · TEMPORARY SAMPLE DATA · SCRIPTED REPLIES";position:fixed;top:4px;left:50%;transform:translateX(-50%);z-index:99999;pointer-events:none;font:600 10px system-ui;letter-spacing:1px;background:#ffdb86;color:#342206;border-radius:8px;padding:3px 9px}'));
  if (!process.argv.includes("--verify-review")) return;
  console.log("Verification profile", home);
  const js = code => wc.executeJavaScript(code);
  async function until(code) {
    for (let i = 0; i < 120; i++) {
      await wait(100);
      if (await js(code)) return;
    }
    throw Error(code);
  }
  await until('getComputedStyle(document.body, "::after").content.includes("REVIEW")');
  await until('document.querySelector(".row--agent")?.innerText.includes("Lumen")');
  await until('matchMedia("(prefers-reduced-transparency: reduce)").matches || document.documentElement.dataset.glass === "native"');
  const { agents, workspace, models } = await js('desk.action("snapshot")');
  assert.equal(agents.length, 4);
  assert.equal(models.codex.length, 9);
  assert.equal(models.antigravity.length, 23);
  assert.ok(workspace.organization.startsWith(home + "/"));
  await assert.rejects(js('desk.action("checkForUpdates")'), /Unavailable/);
  await js('document.querySelector(".row--agent").click()');
  await until('document.querySelector(".convo")?.innerText.includes("Received team check")');
  assert.ok(await js(`document.querySelector('.convo-inner[role="region"]') && document.querySelector('.convo-notice[role="status"]') !== null`));
  await js('document.querySelector(".sidebar [data-go=inbox]").click()');
  await until('document.querySelector(".page")?.innerText.includes("Review notes")');
  await until('document.querySelector("[data-act=answer][data-option=Proceed]") !== null');
  await js('document.querySelector("[data-act=answer][data-option=Proceed]").click()');
  await until('document.querySelector(".toast")?.innerText.includes("Answer sent")');
  await js('document.querySelector("[data-act=mailFilter][data-v=team]").click()');
  await until('document.querySelector(".inb-reader")?.innerText.includes("Lumen → Vega")');
  await js('document.querySelector(".sidebar [data-go=notes]").click()');
  await until('document.querySelector("[data-act=newNote]") !== null');
  await js('desk.action("saveNote", { name: "Notes/Review", text: "Review checklist" })');
  assert.ok((await js('desk.action("notes")')).some(n => n.text.includes("Review checklist")));
  await js('document.querySelector("[data-act=noteMap]").click()');
  await until('document.querySelectorAll(".vg-edge").length >= 5 && document.querySelector(".vg-pill")?.getBoundingClientRect().width > 0');
  await js('document.querySelector(".graph-sheet [data-close]").click()');
  await js('document.querySelector(".sidebar [data-go=usage]").click()');
  await until('document.querySelectorAll(".hbars--today .hb").length === 11 && document.querySelectorAll(".haxis span").length === 6 && document.querySelectorAll(".ua-meter").length === 7');
  console.log("Review profile, guarded updater, chat, question and delivery passed");
  app.quit();
}).catch(error => { console.error(error); app.exitCode = 1; app.quit(); });
