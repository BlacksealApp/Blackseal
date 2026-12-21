const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");

const SHOWN = /\.(png|jpe?g|gif|webp|heic|svg|pdf|html?|mp4|mov|m4v)$/i;
const OPENS = /\.(png|jpe?g|gif|webp|heic|pdf|mp4|mov|m4v|mp3|wav|m4a|md|txt|csv|docx|xlsx|pptx|key|pages|numbers|glb|gltf|usdz|blend|stl)$/i;
const SKIPPED = /(^|[\\/])(node_modules|\.git|\.next|dist|build|__pycache__)([\\/]|$)/;
const WALK_LIMIT = 4000;
const WALK_DEPTH = 3;
const RECENT = 9;
const SETTLE_MS = 400;
const MAX_ATTACHED = 20;
const MAX_BYTES = 50e6;

const SECRET_FOLDERS = [".ssh", ".gnupg", ".aws", ".config/gh", "Library/Keychains", "AppData/Roaming/GitHub CLI", "AppData/Roaming/gnupg"];
const SECRET_FILES = [
  ".claude/.credentials.json",
  ".codex/auth.json",
  ".gemini/oauth_creds.json",
  ".npmrc",
  ".netrc",
  ".git-credentials",
];
const fold = (text) => text.toUpperCase().toLowerCase();
function isSecret(file, { home = os.homedir(), folders = [] } = {}) {
  const f = fold(file);
  const under = (d) => f.startsWith(fold(d) + path.sep);
  return (
    SECRET_FOLDERS.some((d) => under(path.join(home, d))) ||
    folders.some(under) ||
    SECRET_FILES.some((d) => f === fold(path.join(home, d))) ||
    /(^|[\\/])\.env([.\\/]|$)/.test(f) ||
    /\.ticket$/.test(f)
  );
}

const attachedName = (file) => {
  const name = path.basename(file);
  return /^uploads-[A-Za-z0-9]{6}$/.test(path.basename(path.dirname(file))) ? name.replace(/^\d+-/, "") : name;
};
function adopt(root, { paths = [], blobs = [] }) {
  if (paths.length + blobs.length > MAX_ATTACHED) throw Error("Attach up to 20 files at once.");
  if (!paths.every((f) => typeof f === "string" && path.isAbsolute(f)))
    throw Error("Choose a regular file.");
  const sources = paths.map((f) => fs.realpathSync(f));
  if (!sources.every((f) => fs.statSync(f).isFile()))
    throw Error("Folders can't be attached. Choose files.");
  const bytes = blobs.map((b) => {
    const data = Buffer.from(String(b?.data || ""), "base64");
    if (typeof b?.name !== "string" || data.length > MAX_BYTES)
      throw Error("Files must be under 50 MB.");
    return { name: b.name, data };
  });
  const cwd = fs.realpathSync(root),
    out = [];
  let folder = null;
  const copyPath = (name) => {
    folder ??= fs.mkdtempSync(path.join(cwd, "uploads-"));
    const safe = path.basename(name).replace(/[^\w.\- ]+/g, "_").slice(-80) || "file";
    return path.join(folder, out.length + "-" + safe);
  };
  for (const source of sources) {
    if (source.startsWith(cwd + path.sep)) {
      out.push(source);
      continue;
    }
    const copy = copyPath(source);
    fs.copyFileSync(source, copy, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(copy, 0o600);
    out.push(copy);
  }
  for (const b of bytes) {
    const copy = copyPath(b.name);
    fs.writeFileSync(copy, b.data, { flag: "wx", mode: 0o600 });
    out.push(copy);
  }
  return out.map((file) => ({ path: file, name: attachedName(file), size: fs.statSync(file).size }));
}

function previews(emit) {
  const open = new Map();
  function close(id) {
    open.get(id)?.close();
    open.delete(id);
  }
  function seed(cwd, recent) {
    let seen = 0;
    (function walk(dir, depth) {
      if (depth > WALK_DEPTH || seen > WALK_LIMIT) return;
      let list = [];
      try {
        list = fs.readdirSync(dir, { withFileTypes: true });
      } catch {}
      for (const e of list) {
        if (++seen > WALK_LIMIT) return;
        const full = path.join(dir, e.name);
        if (e.name.startsWith(".") || SKIPPED.test(full.slice(cwd.length))) continue;
        if (e.isDirectory()) walk(full, depth + 1);
        else if (e.isFile() && SHOWN.test(e.name))
          try {
            recent.set(full, fs.statSync(full).mtimeMs);
          } catch {}
      }
    })(cwd, 0);
  }
  function watch(id, cwd) {
    close(id);
    cwd = fs.realpathSync(cwd);
    const recent = new Map();
    let timer = null,
      watcher = null;
    const push = () => {
      if (open.get(id) !== entry) return;
      const top = [...recent].sort((a, b) => b[1] - a[1]);
      recent.clear();
      for (const [file, at] of top) {
        if (resolve(id, file)) recent.set(file, at);
        if (recent.size === RECENT) break;
      }
      emit("preview", {
        agent: id,
        cwd,
        items: [...recent].map(([file, at]) => ({ path: file, name: path.relative(cwd, file), at })),
      });
    };
    try {
      watcher = fs.watch(cwd, { recursive: true }, (_, name) => {
        if (open.get(id) !== entry || !name || !SHOWN.test(name) || SKIPPED.test("/" + name)) return;
        recent.set(path.join(cwd, name), Date.now());
        clearTimeout(timer);
        timer = setTimeout(push, SETTLE_MS);
      });
      watcher.on("error", () => {});
    } catch {}
    const entry = {
      cwd,
      close() {
        clearTimeout(timer);
        watcher?.close();
      },
    };
    open.set(id, entry);
    setImmediate(() => {
      if (open.get(id) !== entry) return;
      seed(cwd, recent);
      push();
    });
    return { cwd };
  }
  function resolve(id, file) {
    const w = open.get(id);
    if (!w || typeof file !== "string" || !SHOWN.test(file)) return null;
    try {
      const full = path.resolve(w.cwd, file), name = path.relative(w.cwd, full);
      if (!name || name.split(path.sep).some(part => part.startsWith(".")) || SKIPPED.test(name) || isSecret(full)) return null;
      return fs.realpathSync(full) === full && fs.statSync(full).isFile() ? full : null;
    } catch {
      return null;
    }
  }
  return { watch, close, resolve, closeAll: () => [...open.keys()].forEach(close) };
}

const opensDirectly = (file) => OPENS.test(file);
module.exports = { adopt, previews, isSecret, opensDirectly };
