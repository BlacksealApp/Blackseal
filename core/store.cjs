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
function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
function parse(text) {
  try {
    return JSON.parse(text);
  } catch {}
}
const isState = (s) => !!s && typeof s === "object" && Array.isArray(s.panes);

function loadState(file) {
  const text = readText(file);
  if (text === undefined) return { state: null, recovered: null };
  const state = parse(text);
  if (isState(state)) {
    fs.copyFileSync(file, file + ".backup");
    fs.chmodSync(file + ".backup", 0o600);
    if (!state.chatsMigrated && state.panes.length && !fs.existsSync(file + ".before-daemon"))
      fs.copyFileSync(file, file + ".before-daemon");
    return { state, recovered: null };
  }
  const damaged = file.replace(/\.json$/, "") + ".damaged-" + Date.now() + ".json";
  const saved = readText(file + ".backup"),
    backup = parse(saved);
  if (!isState(backup)) {
    fs.renameSync(file, damaged);
    return { state: null, recovered: damaged };
  }
  fs.copyFileSync(file, damaged);
  writeAtomic(file, saved);
  return { state: backup, recovered: damaged };
}

function loadMail(file) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (!fs.existsSync(file + ".backup")) return { letters: [] };
  }
  const valid = m => typeof m?.id === "string" && m.id.length > 0;
  let rows;
  try {
    rows = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {}
  if (Array.isArray(rows) && rows.every(valid)) return { letters: rows };
  const backup = parse(readText(file + ".backup"));
  const mailDamage = bytes ? path.join(path.dirname(file), "mail.damaged-" + crypto.randomUUID() + ".json") : null;
  if (bytes) fs.writeFileSync(mailDamage, bytes, { mode: 0o600, flag: "wx" });
  const letters = Array.isArray(backup) && backup.every(valid) ? backup : [];
  const seen = new Set(letters.map(m => m.id));
  if (Array.isArray(rows))
    for (const row of rows) if (valid(row) && !seen.has(row.id)) {
      letters.push(row);
      seen.add(row.id);
    }
  for (const m of letters) {
    if (!m.wake || m.agentRead) continue;
    delete m.heldUntil;
    delete m.dispatching;
    m.held = "Recovered mail. Review the conversation before sending again.";
  }
  return { letters, mailDamage };
}

function openStore(data) {
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const file = path.join(data, "workspace.json"),
    mailFile = path.join(data, "mail.json");
  const { state: saved, recovered } = loadState(file);
  const state = { cwd: "", panes: [], servers: [], ...saved };
  const { letters, mailDamage } = loadMail(mailFile);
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
    const mail = JSON.stringify(state.mail.slice(0, MAIL_KEPT));
    put(mailFile, mail);
    put(mailFile + ".backup", mail);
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
  function settle() {
    if (!timer) return;
    try {
      flush();
    } catch (e) {
      save();
      throw Error("Could not save the workspace: " + e.message);
    }
  }
  return { state, save, settle, flush, recovered, mailDamage, fresh: !saved };
}

module.exports = { openStore, loadState, writeAtomic, readJson, MAIL_KEPT };
