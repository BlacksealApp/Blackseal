const {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  safeStorage,
  screen,
  ShareMenu,
  shell,
  systemPreferences,
} = require("electron");
const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const { createClient } = require("./client.cjs"),
  native = require("./native.cjs"),
  { valid } = require("./providers.cjs"),
  { writeAtomic } = require("./store.cjs"),
  { WINDOWS, liveBlur } = require("./platform.cjs"),
  updater = require("./updater.cjs");

const base = path.join(__dirname, "..");
const keepSettings = require("./window-settings.cjs");
const inspection = require("./component-inspection.cjs").selections({ base, allowChartPreview: process.env.BLACKSEAL_CHART_PREVIEW === "1", enabled: !app.isPackaged && process.env.BLACKSEAL_COMPONENT_INSPECTION === "1" });
const EMERGENCY = "CommandOrControl+Shift+Escape";
const THUMBS_KEPT = 300;
const THUMB_SIZES = [96, 320, 900];
const PRIVATE_OPS = new Set(["secrets", "shutdown", "retire", "saveKey", "addServer", "grant", "updateSource"]);

app.setName("Blackseal");
if (WINDOWS) app.setAppUserModelId("dev.blackseal.workspace");
if (process.env.BLACKSEAL_DATA) app.setPath("userData", process.env.BLACKSEAL_DATA);
const data = app.getPath("userData");

let win = null,
  client = null,
  quitting = false,
  quiet = false,
  sounds = true;

const emit = (kind, value) => {
  if (win && !win.isDestroyed()) win.webContents.send("event", kind, value);
};
function show() {
  if (!win || win.isDestroyed()) return create();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
async function ask(options) {
  show();
  return (await dialog.showMessageBox(win, options)).response;
}
async function chooseFolder(title, start, message) {
  show();
  const r = await dialog.showOpenDialog(win, {
    title,
    message,
    defaultPath: typeof start === "string" ? start : undefined,
    properties: ["openDirectory", "createDirectory"],
  });
  return r.canceled ? null : fs.realpathSync(r.filePaths[0]);
}

function seal(text) {
  if (!safeStorage.isEncryptionAvailable()) throw Error(WINDOWS ? "Windows couldn't open its secure storage. Sign in again." : "Unlock your Mac Keychain first.");
  return safeStorage.encryptString(text).toString("base64");
}
const unseal = (sealed) => safeStorage.decryptString(Buffer.from(sealed, "base64"));
function unsealAll(list) {
  const out = {};
  for (const sealed of list)
    try {
      out[sealed] = unseal(sealed);
    } catch {}
  return out;
}
function daemonToken() {
  const file = path.join(data, "daemon.key");
  try {
    const saved = unseal(fs.readFileSync(file, "utf8"));
    if (/^[0-9a-f]{64}$/.test(saved)) return saved;
  } catch {}
  const token = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  writeAtomic(file, seal(token));
  return token;
}

const thumbs = new Map();
async function thumbnail(file, size) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { missing: true };
  }
  const key = file + ":" + st.mtimeMs + ":" + size;
  if (!thumbs.has(key)) {
    thumbs.set(
      key,
      nativeImage
        .createThumbnailFromPath(file, { width: size, height: size })
        .then((img) => (img.isEmpty() ? null : img.toDataURL()))
        .catch(() => null),
    );
    if (thumbs.size > THUMBS_KEPT) thumbs.delete(thumbs.keys().next().value);
  }
  return { url: await thumbs.get(key), bytes: st.size };
}

const dictation = require("./dictation.cjs")(path.join(base, "build/dictation"), emit);
const glass = require("./glass.cjs")(path.join(base, "build/glass.node"));
const wallpaper = require("./wallpaper.cjs")({ nativeImage });
const mac = require("./mac-control.cjs")(path.join(base, "build/control"));
const providerLabel = { claude: "Claude", codex: "Codex", antigravity: "Gemini" };
async function answerDaemon(kind, details) {
  if (kind === "control") return mac.ask(details);
  if (kind !== "share") throw Error("Unknown request.");
  const choice = await ask({
    type: "question",
    buttons: ["Keep Private", "Share Once"],
    defaultId: 0,
    cancelId: 0,
    message: (WINDOWS ? "Share this data with " : "Share this Mac data with ") + details.name + "?",
    detail:
      (providerLabel[details.provider] || details.name) +
      " receives this and may keep it in its history.\n\n" +
      details.preview,
  });
  return choice === 1;
}

const NOTICES = {
  delivery: (v) => ({ title: v.from + " delivered something", body: v.title }),
  question: (v) => ({ title: v.from + " has a question", body: v.title }),
  permission: (v) => ({ title: v.from + " needs permission", body: v.title }),
};
function notify({ title, body }, target) {
  if (quiet || win?.isFocused() || !Notification.isSupported()) return;
  const n = new Notification({ title, body: String(body || "").slice(0, 200), silent: !sounds });
  n.on("click", () => {
    show();
    emit("navigate", target);
  });
  n.show();
}
function heard(event, value) {
  if (event === "arrived" && NOTICES[value.kind])
    notify(NOTICES[value.kind](value), { agent: value.agent, mail: value.kind === "permission" ? null : value.id });
  if (event === "finished" && !value.automatic && value.ended !== "stopped")
    notify(
      value.ended === "error"
        ? { title: value.name + " ran into a problem", body: value.text || "Open the chat to see what happened." }
        : { title: value.name + " replied", body: value.text },
      { agent: value.agent },
    );
  if (event === "state" && value.control === null) mac.stop();
  if (event === "connection" && !value.connected) mac.stop();
  const prefs = event === "state" ? value.prefs : event === "connection" ? value.state?.prefs : null;
  if (prefs) {
    quiet = prefs.notify === false;
    sounds = prefs.sounds !== false;
  }
  emit(event, value);
}

async function openFile(op, args) {
  const file = await client.call(op, args);
  if (!file || file.exists === false) throw Error("That file was moved or deleted.");
  if (args.look && !WINDOWS) return win.previewFile(file.path);
  return args.reveal || !file.opens ? shell.showItemInFolder(file.path) : shell.openPath(file.path);
}
function share(filePaths) {
  if (WINDOWS) return shell.showItemInFolder(filePaths[0]);
  new ShareMenu({ filePaths }).popup({ window: win });
}
function macOnly(feature) {
  if (WINDOWS) throw Error(feature + " isn't available on Windows yet.");
}
const controlReady = () => ({
  trusted: !WINDOWS && systemPreferences.isTrustedAccessibilityClient(false),
  shortcut: globalShortcut.isRegistered(EMERGENCY),
});

const local = {
  hello: async () => ({
    state: await client.call("snapshot"),
    version: app.getVersion(),
    packaged: app.isPackaged,
    control: controlReady(),
    login: app.getLoginItemSettings().openAtLogin,
    rustService: native.find(data) ? native.chosen(data) : null,
  }),
  chooseFolder: ({ title, start, message }) =>
    chooseFolder(String(title || "Choose a folder"), start, message),
  chooseFiles: async ({ id }) => {
    const r = await dialog.showOpenDialog(win, {
      title: "Attach files",
      message: "Files outside this project are copied into its uploads folder.",
      properties: ["openFile", "multiSelections"],
    });
    return r.canceled ? [] : client.call("attach", { id, paths: r.filePaths });
  },
  dropFiles: ({ id, paths = [], blobs = [] }) =>
    client.call("attach", {
      id,
      paths,
      blobs: blobs.map((b) => ({ name: b.name, data: Buffer.from(b.data).toString("base64") })),
    }),
  thumb: async ({ mail, n, agent, path: file, size }) => {
    const found = mail ? await client.call("mailFile", { id: mail, n }) : await client.call("previewFile", { id: agent, path: file });
    return found ? thumbnail(found.path, THUMB_SIZES.includes(size) ? size : 320) : null;
  },
  openMailFile: x => openFile("mailFile", x),
  shareMailFiles: async ({ id, count }) => {
    const files = await Promise.all(Array.from({ length: Math.min(count, 50) }, (_, n) => client.call("mailFile", { id, n })));
    const filePaths = files.filter((f) => f?.exists).map((f) => f.path);
    if (!filePaths.length) throw Error("That file was moved or deleted.");
    share(filePaths);
  },
  shareNote: async ({ name }) => share([await client.call("noteFile", { name })]),
  openPreviewFile: x => openFile("previewFile", x),
  revealFolder: async ({ path: dir }) => {
    if (typeof dir !== "string" || !fs.statSync(dir).isDirectory()) throw Error("That folder is gone.");
    shell.showItemInFolder(dir);
  },
  openLink: ({ url }) => {
    const { protocol, href } = new URL(url);
    if (!["https:", "http:", "mailto:"].includes(protocol)) throw Error("Blackseal only opens web links.");
    return shell.openExternal(href);
  },
  controlReady,
  allowControl: async () => {
    macOnly("Computer control");
    systemPreferences.isTrustedAccessibilityClient(true);
    await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
  },
  grant: ({ id, all }) => {
    macOnly("Computer control");
    const ready = controlReady();
    if (!ready.trusted) throw Error("Turn on Accessibility for Blackseal in System Settings first.");
    if (!ready.shortcut) throw Error("⌘⇧Esc is taken by another app, so Mac control can't be stopped safely.");
    return client.call("grant", { id, all });
  },
  saveKey: async ({ key }) => {
    const plain = typeof key === "string" ? key.trim() : "";
    if (plain.length > 300) throw Error("Paste a valid API key.");
    await client.call("saveKey", plain ? { sealed: seal(plain), plain } : {});
    return client.call("openrouter", { force: true });
  },
  addServer: ({ name, source, config }) => {
    if (source) return client.call("addServer", { name, source });
    const checked = valid(config);
    return client.call("addServer", { name, config: checked, sealed: seal(JSON.stringify(checked)) });
  },
  voiceStart: ({ id }) => {
    macOnly("Dictation");
    return dictation.start(id);
  },
  voiceStop: ({ id }) => dictation.stop(id),
  voiceCancel: ({ id }) => dictation.cancel(id),
  badge: ({ count }) => app.dock?.setBadge(count > 0 ? String(count) : ""),
  theme: ({ mode }) => {
    nativeTheme.themeSource = ["light", "dark"].includes(mode) ? mode : "system";
  },
  glass: ({ on }) => (WINDOWS ? material(on === true) : glass(win, on === true, background())),
  window: ({ act }) => {
    if (act === "close") win.close();
    else if (act === "minimize") win.minimize();
    else if (act === "maximize") win.isMaximized() ? win.unmaximize() : win.maximize();
    else throw Error("Unknown window action.");
  },
  wallpaper: async () => {
    if (!WINDOWS) return null;
    place();
    return wallpaper.load();
  },
  openAtLogin: ({ on }) => {
    if (!app.isPackaged) throw Error("Opening at login works in the installed app.");
    app.setLoginItemSettings({ openAtLogin: on === true });
    return app.getLoginItemSettings().openAtLogin;
  },
  checkForUpdates: () => void checkForUpdates(),
  rustService: ({ on }) => {
    native.choose(data, on === true);
    client.renew();
    return native.chosen(data);
  },
  reconnect: () => client.connect().then(() => null),
};
const inspectComponent = require("./component-inspection.cjs").endpoint({ window: () => win, client: () => client, store: inspection });

async function perform(event, op, args) {
  if (event.sender !== win?.webContents) throw Error("Unknown window.");
  if (["glass", "theme", "wallpaper", "window"].includes(op)) return local[op](args || {});
  if (!client) {
    if (op !== "hello") throw Error("Connect to Blackseal first.");
    client = createClient({ data, token: daemonToken(), base, onEvent: heard, onAsk: answerDaemon, unseal: unsealAll });
    client.connect().catch(restartStuckDaemon).catch((error) => emit("connection", { connected: false, error: error.message }));
  }
  const x = args && typeof args === "object" ? args : {};
  if (Object.hasOwn(local, op)) return local[op](x);
  if (PRIVATE_OPS.has(op)) throw Error("Unknown operation: " + op);
  return client.call(op, x);
}

const checkForUpdates = require("./update-window.cjs")({
  target: app.isPackaged ? updater.bundleOf(process.execPath) : null,
  installed: updater.stamp(base),
  source: () => client.call("updateFolder"),
  remember: (dir) => client.call("updateSource", { path: dir }),
  ask,
  chooseFolder,
  show: (step) => emit("update", step),
  quit: () => app.quit(),
});

const ACRYLIC = WINDOWS && liveBlur();
let clear = ACRYLIC;
function material(on) {
  if (!ACRYLIC) return false;
  clear = on;
  win.setBackgroundMaterial(on ? "acrylic" : "none");
  win.setBackgroundColor(on ? "#00000000" : background());
  return on;
}
function place() {
  if (!win || win.isDestroyed()) return;
  const { x, y, width, height } = win.getContentBounds(),
    { bounds } = screen.getDisplayMatching(win.getBounds());
  emit("place", { x: x - bounds.x, y: y - bounds.y, width: Math.max(bounds.width, width), height: Math.max(bounds.height, height) });
}
const background = () => (nativeTheme.shouldUseDarkColors ? "#161617" : "#f5f5f7");
function create() {
  inspection.clear();
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 860,
    minHeight: 580,
    show: false,
    ...(WINDOWS
      ? {
          autoHideMenuBar: true,
          frame: false,
          ...(ACRYLIC ? { backgroundMaterial: "acrylic", backgroundColor: "#00000000" } : { backgroundColor: background() }),
        }
      : {
          titleBarStyle: "hiddenInset",
          trafficLightPosition: { x: 18, y: 27 },
          transparent: true,
          backgroundColor: "#00000000",
        }),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  });
  if (WINDOWS) {
    for (const event of ["move", "resize", "maximize", "unmaximize", "restore"]) win.on(event, place);
    const syncFocus = () => emit("focused", win.isFocused());
    for (const event of ["focus", "blur"]) win.on(event, syncFocus);
    win.webContents.on("did-finish-load", syncFocus);
    win.on("focus", () => emit("wallpaper"));
  }
  const syncFullscreen = () => emit("fullscreen", win.isFullScreen());
  win.on("enter-full-screen", syncFullscreen);
  win.on("leave-full-screen", syncFullscreen);
  win.webContents.on("did-finish-load", syncFullscreen);
  win.webContents.on("did-start-navigation", () => inspection.clear());
  win.webContents.on("render-process-gone", () => inspection.clear());
  keepSettings(win, path.join(data, "window.json"));
  win.once("ready-to-show", () => win.show());
  win.webContents.setWindowOpenHandler(({ url }) => {
    local.openLink({ url }).catch?.(() => {});
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_, __, done) => done(false));
  win.loadFile(path.join(base, "ui/index.html"));
  win.on("close", (e) => {
    if (quitting || WINDOWS) return;
    e.preventDefault();
    win.hide();
  });
  for (const event of ["hide", "minimize", "closed"]) win.on(event, () => dictation.cancel());
  win.webContents.on("render-process-gone", (_, details) => {
    dictation.cancel();
    client?.call("revoke").catch(() => {});
    if (details.reason !== "clean-exit") win.reload();
  });
}

async function stopEverything() {
  if (!client) return app.quit();
  const status = await client.call("status").catch(() => null);
  if (status?.running.length) {
    const choice = await ask({
      type: "warning",
      buttons: ["Stop and Quit", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: "Stop all running agents?",
      detail: status.running.join(", ") + (status.running.length === 1 ? " is" : " are") + " working now.",
    });
    if (choice !== 0) return;
  }
  await client.call("shutdown").catch(() => {});
  app.quit();
}
function menu() {
  return Menu.buildFromTemplate([
    {
      label: "Blackseal",
      submenu: [
        { role: "about" },
        ...(WINDOWS ? [] : [{ label: "Check for Updates…", click: () => checkForUpdates() }]),
        { type: "separator" },
        { label: "Settings…", accelerator: "CommandOrControl+,", click: () => (show(), emit("navigate", { page: "settings" })) },
        { type: "separator" },
        ...(WINDOWS ? [] : [{ role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }]),
        { label: "Quit and Stop All Agents", accelerator: "CommandOrControl+Alt+Q", click: () => stopEverything() },
        { role: "quit", label: "Quit Blackseal" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "resetZoom", accelerator: "CommandOrControl+Alt+0" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
        ...(app.isPackaged ? [] : [{ role: "reload" }, { role: "toggleDevTools" }]),
      ],
    },
    WINDOWS ? { label: "Window", submenu: [{ role: "minimize" }] } : { role: "windowMenu" },
  ]);
}

async function restartStuckDaemon(error) {
  if (!error.refused) return;
  const choice = await ask({
    type: "warning",
    buttons: ["Restart Agents", "Cancel"],
    defaultId: 0,
    cancelId: 1,
    message: "Blackseal can't reach its running agents.",
    detail: "The key that connects this window to them changed. Restarting stops what they are doing now; their chats are kept.",
  });
  if (choice !== 0) return;
  const { pid } = JSON.parse(fs.readFileSync(path.join(data, "daemon.json"), "utf8"));
  process.kill(pid, "SIGTERM");
  await client.connect();
}

if (!app.requestSingleInstanceLock()) app.exit(0);
else
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(menu());
    ipcMain.handle("action", perform);
    ipcMain.handle("component-inspection", inspectComponent);
    ipcMain.on("write", (e, id, text) => e.sender === win?.webContents && client?.notify("write", { id, text }));
    ipcMain.on("resize", (e, id, cols, rows) => e.sender === win?.webContents && client?.notify("resize", { id, cols, rows }));
    if (!WINDOWS)
      globalShortcut.register(EMERGENCY, () => {
        mac.stop();
        client?.call("revoke").catch(() => {});
      });
    create();
    if (WINDOWS) {
      nativeTheme.on("updated", () => {
        if (win && !win.isDestroyed() && !clear) win.setBackgroundColor(background());
      });
      screen.on("display-metrics-changed", place);
    }
    app.on("activate", show);
    app.on("second-instance", show);
    updater.sweep();
  });
app.on("window-all-closed", () => WINDOWS && app.quit());
app.on("before-quit", () => {
  quitting = true;
  dictation.cancel();
  mac.stop();
  client?.close();
});
app.on("will-quit", () => globalShortcut.unregisterAll());
