const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const digest = (text) => crypto.createHash("sha256").update(text).digest("hex");
const cache = new Map();
function load(root) {
  const previous = cache.get(root) || new Map(),
    current = new Map();
  const notes = [];
  if (!root || !fs.existsSync(root)) return notes;
  function visit(dir, depth) {
    if (depth > 8 || notes.length >= 600) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {}
    for (const entry of entries) {
      if (
        entry.name.startsWith(".") ||
        entry.isSymbolicLink() ||
        entry.name === "node_modules"
      )
        continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".md")) {
        try {
          const st = fs.statSync(file);
          if (st.size >= 262144) continue;
          const key = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
          const prior = previous.get(file);
          const found =
            prior?.key === key
              ? prior
              : (() => {
                  const raw = fs.readFileSync(file);
                  return { key, text: raw.toString("utf8"), rev: digest(raw), at: st.mtimeMs };
                })();
          current.set(file, found);
          notes.push({
            name: path.relative(root, file).slice(0, -3).split(path.sep).join("/"),
            text: found.text,
            rev: found.rev,
            at: found.at,
          });
        } catch {}
      }
      if (notes.length >= 600) return;
    }
  }
  visit(root, 0);
  cache.set(root, current);
  return notes;
}
function write(root, { name, text, rev }) {
  if (
    !root ||
    !name ||
    name.length > 200 ||
    name
      .split("/")
      .some((s) => !s.trim() || s.startsWith(".") || /[\\:*?"<>|]/.test(s)) ||
    Buffer.byteLength(text) > 262143
  )
    throw Error("Choose a safe title and keep notes under 256 KB.");
  const dir = fs.realpathSync(root),
    file = path.join(dir, name + ".md");
  let parent;
  try {
    parent = fs.realpathSync(path.dirname(file));
  } catch {
    throw Error("Use an existing folder inside this vault.");
  }
  if (parent !== path.dirname(file) || !file.startsWith(dir + path.sep))
    throw Error("Use an existing folder inside this vault.");
  if (!rev) {
    fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
    return;
  }
  let current = null;
  try {
    if (!fs.lstatSync(file).isSymbolicLink()) current = digest(fs.readFileSync(file));
  } catch {}
  if (current !== rev)
    throw Error(
      "Note changed on disk. Copy your edits and refresh before saving.",
    );
  const tmp = path.join(path.dirname(file), "." + crypto.randomUUID() + ".tmp");
  fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
}
function tool(root, args = {}) {
  const notes = load(root);
  if (args.action === "list") {
    const query = String(args.query || "").toLowerCase();
    const matches = notes.filter(
      (n) =>
        !query ||
        n.name.toLowerCase().includes(query) ||
        n.text.toLowerCase().includes(query),
    );
    const index = matches
      .slice(0, 40)
      .map(({ name, rev }) => ({
        name,
        kind: name.startsWith("Briefs/")
          ? "fresh-chat brief"
          : ["AGENTS", "CLAUDE"].includes(name)
            ? "instructions"
            : "reusable note",
        rev,
      }));
    return {
      root,
      revision: digest(JSON.stringify(index)),
      total: matches.length,
      notes: index,
      truncated: matches.length > 40,
    };
  }
  if (args.action === "write") {
    if (typeof args.text !== "string" || args.text.length > 12000)
      throw Error(
        "Keep shared agent notes under 12,000 characters. Use a concise handoff.",
      );
    const name = String(args.name || "").replace(/\.md$/i, "");
    const taken = notes.some((n) => n.name === name) || (notes.length >= 600 && fs.existsSync(path.join(root, name + ".md")));
    const top = !args.rev && name && !name.includes("/") && !taken;
    args = { ...args, name: top && fs.existsSync(path.join(root, "Notes")) ? "Notes/" + name : name };
    write(root, args);
    return { name: args.name, rev: digest(args.text), saved: true };
  }
  if (!["read", "brief"].includes(args.action))
    throw Error("Use list, read, brief or write.");
  const wanted = String(args.name || "Handoff").replace(/\.md$/i, "");
  const note = notes.find((n) => n.name === wanted);
  if (!note) throw Error("Note not found. Use list to choose a name.");
  if (args.action === "read")
    return {
      ...note,
      text: note.text.slice(0, 12000),
      truncated: note.text.length > 12000,
    };
  const linked = notes
    .filter((n) => n !== note && note.text.includes("[[" + n.name + "]]"))
    .slice(0, 4);
  const text = [
    "# " + note.name,
    note.text.slice(0, 1800),
    ...linked.map((n) => "## " + n.name + "\n" + n.text.slice(0, 360)),
  ]
    .join("\n")
    .slice(0, 3400);
  return { text, rev: note.rev, characters: text.length };
}
module.exports = { load, write, tool };
