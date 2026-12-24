import fs from "node:fs";
import { marks, isAllowedGlyph } from "../ui/js/glyphs.ts";

const options = [
  ["01", "Silver seal", [6, 8], "#e5e5e5", "#bcbcbc", "#171717", "#d8d8d8", "Pure grayscale · Plus + ring"],
  ["02", "Obsidian", [8, 9], "#292929", "#080808", "#555555", "#f0f0f0", "Pure grayscale · Ring + disc"],
  ["03", "Cut glass", [4], "#e9e9e9", "#bebebe", "#333333", "#f6f6f6", "Pure grayscale · Three diagonal strokes"],
  ["04", "Cold refraction", [5, 8], "#292b2d", "#08090a", "#656b70", "#a9c7cf", "Graphite with a restrained ice-blue reflection · Cross + ring"],
  ["05", "Warm refraction", [7, 8], "#dddcd9", "#b7b5b1", "#262626", "#cbbba4", "Silver with a muted champagne reflection · Frame + ring"],
  ["06", "Smoke", [8], "#343434", "#101010", "#3a3a3a", "#c2b8ce", "Black glass with a faint violet edge · Ring"],
];
fs.mkdirSync("design/concepts/glass-v2", { recursive: true });
for (const [id, name, ids, top, bottom, ink, accent] of options) {
  if (!isAllowedGlyph(ids)) throw Error(name);
  const art = `<g transform="translate(172 172) scale(6.8)" color="white" fill="none" stroke="white" stroke-width="15" stroke-linecap="round" stroke-linejoin="round">${ids.map(i => marks[i][1]).join("")}</g>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" role="img" aria-label="Blackseal ${name}">
<defs>
<linearGradient id="tile" x2=".8" y2="1"><stop stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient>
<linearGradient id="glass" x1=".15" y1="0" x2=".8" y2="1"><stop stop-color="#ffffff"/><stop offset=".12" stop-color="#b7b7b7"/><stop offset=".29" stop-color="${ink}"/><stop offset=".5" stop-color="#717171"/><stop offset=".68" stop-color="${ink}"/><stop offset=".91" stop-color="${accent}"/><stop offset="1" stop-color="#ffffff"/></linearGradient>
<linearGradient id="edge" x2=".2" y2="1"><stop stop-color="white"/><stop offset=".4" stop-color="#ffffff22"/><stop offset=".65" stop-color="#00000099"/><stop offset="1" stop-color="${accent}"/></linearGradient>
<filter id="shadow" x="-30%" y="-30%" width="160%" height="170%"><feDropShadow dx="0" dy="18" stdDeviation="15" flood-opacity=".38"/></filter>
<filter id="rim"><feMorphology in="SourceGraphic" operator="erode" radius="4" result="inner"/><feComposite in="SourceGraphic" in2="inner" operator="out"/></filter>
<mask id="shape">${art}</mask><mask id="rimMask"><g filter="url(#rim)">${art}</g></mask>
</defs>
<rect x="15" y="15" width="994" height="994" rx="218" fill="url(#tile)" stroke="#88888855" stroke-width="3"/>
<path d="M240 30H784Q994 30 994 240" fill="none" stroke="#ffffff77" stroke-width="3"/>
<g filter="url(#shadow)"><rect width="1024" height="1024" fill="url(#glass)" mask="url(#shape)"/></g>
<rect width="1024" height="1024" fill="url(#edge)" mask="url(#rimMask)"/>
</svg>\n`;
  fs.writeFileSync(`design/concepts/glass-v2/${id}.svg`, svg);
  if (id === "03") fs.writeFileSync("ui/assets/icon.svg", svg);
}
const cards = options.map(([id, name, , , , , , note]) => `<article><div class="hero"><img src="concepts/glass-v2/${id}.svg" alt="${name}"/></div><div class="meta"><span>${id}</span><h2>${name}</h2><p>${note}</p><div class="sizes"><img width="64" src="concepts/glass-v2/${id}.svg"/><img width="32" src="concepts/glass-v2/${id}.svg"/><img width="16" src="concepts/glass-v2/${id}.svg"/></div></div></article>`).join("\n");
fs.writeFileSync("design/logo-options.html", `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Blackseal / Glass studies II</title><style>*{box-sizing:border-box}body{margin:0;background:#ececeb;color:#202020;font:15px/1.5 system-ui;padding:48px;max-width:1440px;margin:auto}header{margin-bottom:32px;max-width:800px}small{font:12px ui-monospace;letter-spacing:.18em}h1{font-size:52px;letter-spacing:-.06em;line-height:1;margin:16px 0}header p{color:#666;max-width:650px}main{display:grid;grid-template-columns:repeat(3,1fr);gap:24px}article{border:1px solid #d0d0ce;border-radius:24px;overflow:hidden;background:#f6f6f5}.hero{padding:30px 50px;background:radial-gradient(at 30% 10%,#fff,#d6d6d4)}.hero img{display:block;width:100%;filter:drop-shadow(0 15px 12px #0002)}.meta{padding:20px 24px}.meta span{font:12px ui-monospace;color:#888}h2{font-size:22px;letter-spacing:-.03em;margin:4px 0}p{margin:4px 0 16px;color:#666;font-size:13px;min-height:38px}.sizes{display:flex;align-items:center;gap:20px}img{height:auto}@media(max-width:900px){main{grid-template-columns:repeat(2,1fr)}body{padding:24px}}@media(max-width:520px){main{grid-template-columns:1fr}}</style><header><small>BLACKSEAL / GLASS STUDIES II</small><h1>Black. Silver. A trace of light.</h1><p>Six glyph directions with fused glass strokes, sharp reflections, and room to breathe. The first three use pure grayscale. The others introduce color only in the reflected edge. Shown below each option at 64, 32 and 16 pixels.</p></header><main>${cards}</main></html>\n`);
