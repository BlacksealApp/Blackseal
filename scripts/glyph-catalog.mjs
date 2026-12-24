import fs from "node:fs";
import { glyphGroups } from "../ui/js/glyphs.ts";

const icon = fs.readFileSync("ui/assets/icon.svg", "utf8");
function section({ title, items }) {
  const cards = items.map(({ key, title: name, art, ids }) =>
    `<figure id="${key}" title="${name}"><svg aria-label="${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">${art}</svg><figcaption>${ids.join(" + ")}${ids.length === 1 ? " " + name : ""}</figcaption></figure>`
  );
  return `<h2>${title} <small>${cards.length}</small></h2><section>${cards.join("\n")}</section>`;
}
const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Blackseal • Glyph library</title>
<style>
body{background:#f3f3f3;color:#15172e;font:16px/1.5 system-ui;margin:5vw auto;padding:0 5vw;max-width:1080px}
header{display:flex;align-items:center;gap:5vw}header svg{width:clamp(100px,20vw,214px);height:auto;flex:none;filter:drop-shadow(0 10px 12px #31165c24)}
h1{font-size:clamp(30px,5vw,64px);letter-spacing:-.055em;line-height:1.05;margin:10px 0}b,small{color:#555}b{letter-spacing:.16em;font-size:12px}
p{max-width:64ch;color:#50536a}h2{margin:40px 0 12px;letter-spacing:-.035em}small{font-size:14px;margin-left:6px}
section{display:grid;grid-template-columns:repeat(auto-fit,minmax(95px,1fr));gap:8px}
figure{margin:0;background:white;border-radius:14px;text-align:center;padding:18px 0 12px;break-inside:avoid}
figure:hover{color:#151515;background:#e5e5e5}figure svg{width:50px}figcaption{font:12px/1.5 ui-monospace,monospace;color:#616578;margin-top:8px}
@media(max-width:560px){header{display:block}}@media print{h2{break-after:avoid}figure svg{width:34px}}
</style>
<header>${icon}<div><b>BLACKSEAL / 01</b><h1>Glyph library</h1>
<p>Choose an agent mark from the rounded 3 × 3 set. Numbers identify the layers in drawing order. Hover over a stack to see its names.</p></div></header>
<p>The 108-unit square has anchors at 18, 54 and 90. Rounded strokes measure 10 units and all solid dots share a 15-unit diameter.</p>
${glyphGroups.map(section).join("\n")}
</html>\n`;
fs.writeFileSync("design/glyph-library.html", html);
