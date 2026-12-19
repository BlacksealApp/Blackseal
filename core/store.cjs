const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");

const MAIL_KEPT = 300;
const SAVE_DELAY_MS = 150;

function writeAtomic(file, text) {
  const tmp = file + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}
const isState = (s) => !!s && typeof s === "object" && Array.isArray(s.panes);

function loadState(file) {
  if (!fs.existsSync(file)) return { state: null, recovered: null };
  const state = readJson(file);
  if (isState(state)) {
    fs.copyFileSync(file, file + ".backup");
    fs.chmodSync(file + ".backup", 0o600);
    if (!state.chatsMigrated && state.panes.length && !fs.existsSync(file + ".before-daemon"))
      fs.copyFileSync(file, file + ".before-daemon");
    return { state, recovered: null };
  }
  const damaged = file.replace(/\.json$/, "") + ".damaged-" + Date.now() + ".json";
  fs.renameSync(file, damaged);
  const backup = readJson(file + ".backup");
  return { state: isState(backup) ? backup : null, recovered: damaged };
}

function openStore(data) {
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const file = path.join(data, "workspace.json"),
    mailFile = path.join(data, "mail.json");
  const { state: saved, recovered } = loadState(file);
  const state = { cwd: "", panes: [], servers: [], ...saved };
  const letters = (readJson(mailFile) || []).filter((m) => m && typeof m.id === "string");
  const ids = new Set(letters.map((m) => m.id));
  state.mail = [...letters, ...(state.mail || []).filter((m) => m?.id && !ids.has(m.id))];
  for (const m of state.mail)
    if (!m.kind && m.files) {
      m.kind = "delivery";
      m.fromId ??= state.panes.find((p) => p.name === m.from)?.id;
    }
  state.servers ??= [];

  let timer = null;
  const written = new Map();
  function put(target, text) {
    if (written.get(target) === text) return;
    writeAtomic(target, text);
    written.set(target, text);
  }
  function flush() {
    clearTimeout(timer);
    timer = null;
    put(mailFile, JSON.stringify(state.mail.slice(0, MAIL_KEPT)));
    put(file, JSON.stringify({ ...state, mail: undefined }));
  }
  function save() {
    if (timer) return;
    timer = setTimeout(() => {
      try {
        flush();
      } catch (e) {
        console.error("Could not save the workspace: " + e.message);
      }
    }, SAVE_DELAY_MS);
  }
  return { state, save, flush, recovered, fresh: !saved };
}

module.exports = { openStore, loadState, writeAtomic, readJson, MAIL_KEPT };
