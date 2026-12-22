const fs = require("node:fs"),
  path = require("node:path"),
  { stripTypeScriptTypes } = require("node:module");

const UI = path.join(__dirname, "../ui/js");

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(file);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") ? [file] : [];
  });
}
const read = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
for (const source of sources(UI)) {
  const file = source.slice(0, -2) + "js",
    text = stripTypeScriptTypes(fs.readFileSync(source, "utf8")).replace(/[ \t]+$/gm, "");
  if (read(file) === text) continue;
  const draft = file + "." + process.pid;
  fs.writeFileSync(draft, text);
  fs.renameSync(draft, file);
}
