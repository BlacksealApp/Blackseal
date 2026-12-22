import fs from "node:fs";
import path from "node:path";
import "./strip.cjs";
import { fileURLToPath } from "node:url";
import * as lucide from "lucide";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const pascal = (name) =>
  name.replace(/(^|-)([a-z0-9])/g, (_, __, c) => c.toUpperCase());
const shapes = (name) => lucide[pascal(name)] || lucide.icons?.[pascal(name)];

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) return sources(file);
    return e.name.endsWith(".js") && e.name !== "icons.js" ? [fs.readFileSync(file, "utf8")] : [];
  });
}
const words = new Set(
  sources(path.join(root, "ui/js")).flatMap((text) => [...text.matchAll(/["'`]([a-z][a-z0-9-]*)["'`]/g)].map((m) => m[1])),
);
const markup = (nodes) =>
  nodes
    .map(([tag, attrs]) => "<" + tag + Object.entries(attrs).map(([k, v]) => ` ${k}="${v}"`).join("") + "/>")
    .join("");
const found = [...words].filter((w) => Array.isArray(shapes(w))).sort();
const lines = found.map((name) => `  ${JSON.stringify(name)}: ${JSON.stringify(markup(shapes(name)))},`);
const file = path.join(root, "ui/js/icons.js");
const text = "export const ICONS = {\n" + lines.join("\n") + "\n};\n";
if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) fs.writeFileSync(file, text);
console.log(found.length + " icons");
