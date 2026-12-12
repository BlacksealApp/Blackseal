const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const digest = (text) => crypto.createHash("sha256").update(text).digest("hex");
function load(root) {
  const notes = [];
  if (!root || !fs.existsSync(root)) return notes;
  function visit(dir, depth) {
    if (depth > 8 || notes.length >= 600) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name.startsWith(".") ||
        entry.isSymbolicLink() ||
        entry.name === "node_modules"
      )
        continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file, depth + 1);
      else if (
        entry.isFile() &&
        entry.name.endsWith(".md") &&
        fs.statSync(file).size < 262144
      ) {
        const text = fs.readFileSync(file, "utf8");
        notes.push({
          name: path.relative(root, file).slice(0, -3),
          text,
          rev: digest(text),
        });
      }
      if (notes.length >= 600) return;
    }
  }
  visit(root, 0);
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
  if (
    fs.realpathSync(path.dirname(file)) !== path.dirname(file) ||
    !file.startsWith(dir + path.sep)
  )
    throw Error("Use an existing folder inside this vault.");
  if (!rev) {
    fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
    return;
  }
  if (
    fs.lstatSync(file).isSymbolicLink() ||
    digest(fs.readFileSync(file)) !== rev
  )
    throw Error(
      "Note changed on disk. Copy your edits and refresh before saving.",
    );
  const tmp = path.join(path.dirname(file), "." + crypto.randomUUID() + ".tmp");
  fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
}
module.exports = { load, write };
