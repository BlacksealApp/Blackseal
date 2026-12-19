const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");

const SHOWN = /\.(png|jpe?g|gif|webp|heic|svg|pdf|html?|mp4|mov|m4v)$/i;
const OPENS = /\.(png|jpe?g|gif|webp|heic|pdf|mp4|mov|m4v|mp3|wav|m4a|md|txt|csv|docx|xlsx|pptx|key|pages|numbers|glb|gltf|usdz|blend|stl)$/i;
const SKIPPED = /(^|\/)(node_modules|\.git|\.next|dist|build|__pycache__)(\/|$)/;
const WALK_LIMIT = 4000;
const WALK_DEPTH = 3;
const RECENT = 9;
const SETTLE_MS = 400;
const MAX_ATTACHED = 20;
const MAX_BYTES = 50e6;

const SECRET_FOLDERS = [".ssh", ".gnupg", ".aws", ".config/gh", "Library/Keychains"];
const SECRET_FILES = [
  ".claude/.credentials.json",
  ".codex/auth.json",
  ".gemini/oauth_creds.json",
  ".npmrc",
  ".netrc",
  ".git-credentials",
];
function isSecret(file, { home = os.homedir(), folders = [] } = {}) {
  const f = file.toLowerCase();
  const under = (d) => f.startsWith(d.toLowerCase() + path.sep);
  return (
    SECRET_FOLDERS.some((d) => under(path.join(home, d))) ||
    folders.some(under) ||
    SECRET_FILES.some((d) => f === path.join(home, d).toLowerCase()) ||
    /(^|\/)\.env(\.|$)/.test(f) ||
    /\.ticket$/.test(f)
  );
}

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
  return out.map((file) => ({ path: file, name: path.basename(file).replace(/^\d+-/, ""), size: fs.statSync(file).size }));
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
        else if (SHOWN.test(e.name))
          try {
            recent.set(full, fs.statSync(full).mtimeMs);
          } catch {}
      }
    })(cwd, 0);
  }
  function watch(id, cwd) {
    close(id);
    const recent = new Map();
    let timer = null,
      watcher = null;
    const push = () => {
      const top = [...recent].sort((a, b) => b[1] - a[1]).slice(0, RECENT);
      recent.clear();
      for (const [file, at] of top) if (fs.existsSync(file)) recent.set(file, at);
      emit("preview", {
        agent: id,
        cwd,
        items: [...recent].map(([file, at]) => ({ path: file, name: path.relative(cwd, file), at })),
      });
    };
    try {
      watcher = fs.watch(cwd, { recursive: true }, (_, name) => {
        if (!name || !SHOWN.test(name) || SKIPPED.test("/" + name)) return;
        recent.set(path.join(cwd, name), Date.now());
        clearTimeout(timer);
        timer = setTimeout(push, SETTLE_MS);
      });
      watcher.on("error", () => {});
    } catch {}
    open.set(id, {
      cwd,
      close() {
        clearTimeout(timer);
        watcher?.close();
      },
    });
    setImmediate(() => {
      seed(cwd, recent);
      if (open.has(id)) push();
    });
    return { cwd };
  }
  function resolve(id, file) {
    const w = open.get(id);
    if (!w || typeof file !== "string" || !SHOWN.test(file)) return null;
    try {
      const root = fs.realpathSync(w.cwd),
        real = fs.realpathSync(path.resolve(w.cwd, file));
      return real.startsWith(root + path.sep) ? real : null;
    } catch {
      return null;
    }
  }
  return { watch, close, resolve, closeAll: () => [...open.keys()].forEach(close) };
}

const opensDirectly = (file) => OPENS.test(file);
module.exports = { adopt, previews, isSecret, opensDirectly };
