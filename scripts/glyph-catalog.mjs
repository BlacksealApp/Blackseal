import fs from "node:fs";
import { glyph, marks, stacks, isAllowedGlyph } from "../ui/js/glyphs.ts";

const icon = fs.readFileSync("ui/assets/icon.svg", "utf8");
const cells = [];
function collect(ids, start) {
  if (isAllowedGlyph(ids)) cells.push(ids);
  if (ids.length < 3) for (const i of Object.keys(marks).map(Number).filter(i => i >= start)) collect([...ids, i], i + 1);
}
collect([], 0);
function card(ids, label) {
  const name = ids.map(i => marks[i][0]).join(" + ");
  return `<figure title="${name}"><svg aria-label="${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">${glyph(ids)}</svg><figcaption>${label}</figcaption></figure>`;
}
function section(title, group, label) {
  return `<h2>${title} <small>${group.length}</small></h2><section>${group.map((ids, i) => card(ids, label(ids, i))).join("\n")}</section>`;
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
<p>Each glyph stacks up to three marks on a 3 × 3 grid. Asterisk has been retired. Thin curved remnants are automatically excluded. <a href="logo-options.html">Compare six new glass logo options →</a></p></div></header>
${section("Agent picker", stacks, (_, i) => "Glyph " + (i + 1))}
<h2>Construction</h2><p>On a 100-unit square, the grid lines sit at 15, 50 and 85. Strokes are 15 units wide with round ends. Read the numbers below each stack as mark IDs. Hover for the names.</p>
${section("Base marks", cells.filter(a => a.length === 1), ([i]) => i + " " + marks[i][0])}
<p>These ${cells.length} approved recipes pass the curve-clearance check. Each exposed curve must extend at least 5 construction units beyond an overlapping mark. IDs stay stable; 10 is retired.</p>
${[2,3].map(n => section(n === 2 ? "Pairs" : "Triples", cells.filter(a => a.length === n), ids => ids.join(" + "))).join("")}
</html>\n`;
fs.writeFileSync("design/glyph-library.html", html);
