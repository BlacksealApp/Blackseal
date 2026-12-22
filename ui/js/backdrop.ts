import { call, on } from "./store.js";
import { WINDOWS } from "./system.js";

const root = document.documentElement;
const reduced = matchMedia("(prefers-reduced-transparency: reduce)");
const SOFT = 44;
const LIGHT = { tint: 0.97, limit: 0.7 };
const DARK = { tint: 0.07, limit: 0.4 };
const GRAIN = 0.02;
let layer: HTMLCanvasElement | null = null,
  source = "",
  picture: HTMLImageElement | null = null,
  area = { x: 0, y: 0, width: innerWidth, height: innerHeight },
  drawn = "";

const wanted = () => !reduced.matches && root.dataset.transparency !== "reduce";
function fallback(g: CanvasRenderingContext2D, w: number, h: number) {
  const dark = root.dataset.theme === "dark";
  g.fillStyle = dark ? "#10131c" : "#dfe8f6";
  g.fillRect(0, 0, w, h);
  const glow = (x: number, y: number, r: number, color: string) => {
    const fill = g.createRadialGradient(x * w, y * h, 0, x * w, y * h, r * w);
    fill.addColorStop(0, color);
    fill.addColorStop(1, "transparent");
    g.fillStyle = fill;
    g.fillRect(0, 0, w, h);
  };
  glow(0.1, 0.15, 0.5, dark ? "#2b4a8a" : "#9fc3ff");
  glow(0.35, 0.9, 0.45, dark ? "#5a2f78" : "#e3b9f2");
  glow(0.9, 0.2, 0.5, dark ? "#155e63" : "#a9e6dd");
}
function paint() {
  const w = 1280,
    h = Math.max(1, Math.round((w * area.height) / area.width)),
    key = [source.length, source.slice(-40), h, root.dataset.theme].join();
  if (key === drawn) return;
  drawn = key;
  layer!.width = w;
  layer!.height = h;
  const g = layer!.getContext("2d")!;
  if (!picture) return fallback(g, w, h);
  const cover = (grow: number) => {
    const scale = Math.max(w / picture!.naturalWidth, h / picture!.naturalHeight) * grow,
      pw = picture!.naturalWidth * scale,
      ph = picture!.naturalHeight * scale;
    g.drawImage(picture!, (w - pw) / 2, (h - ph) / 2, pw, ph);
  };
  g.filter = `blur(${(SOFT * w) / area.width}px) saturate(1.1)`;
  cover(1.25);
  cover(1);
  g.filter = "none";
  balance(g, w, h);
  grain(g, w, h);
}
function balance(g: CanvasRenderingContext2D, w: number, h: number) {
  const tiny = document.createElement("canvas");
  tiny.width = tiny.height = 16;
  const t = tiny.getContext("2d")!;
  t.drawImage(layer!, 0, 0, 16, 16);
  const { data } = t.getImageData(0, 0, 16, 16),
    levels: number[] = [];
  for (let i = 0; i < data.length; i += 4) levels.push((0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!) / 255);
  const dark = root.dataset.theme === "dark",
    { tint, limit } = dark ? DARK : LIGHT,
    worst = dark ? Math.max(...levels) : Math.min(...levels);
  if (dark ? worst <= limit : worst >= limit) return;
  const level = Math.round(tint * 255);
  g.fillStyle = `rgb(${level} ${level} ${level} / ${(worst - limit) / (worst - tint)})`;
  g.fillRect(0, 0, w, h);
}
function grain(g: CanvasRenderingContext2D, w: number, h: number) {
  const tile = document.createElement("canvas");
  tile.width = tile.height = 128;
  const t = tile.getContext("2d")!,
    dots = t.createImageData(128, 128);
  for (let i = 0; i < dots.data.length; i += 4) {
    dots.data.fill(Math.random() * 255, i, i + 3);
    dots.data[i + 3] = 255;
  }
  t.putImageData(dots, 0, 0);
  g.globalAlpha = GRAIN;
  g.fillStyle = g.createPattern(tile, "repeat")!;
  g.fillRect(0, 0, w, h);
  g.globalAlpha = 1;
}
function place() {
  if (!layer) return;
  layer.style.width = area.width + "px";
  layer.style.height = area.height + "px";
  layer.style.transform = `translate3d(${-area.x}px, ${-area.y}px, 0)`;
}
async function refresh() {
  if (!wanted()) {
    delete root.dataset.glass;
    layer?.remove();
    layer = null;
    drawn = "";
    return;
  }
  const next = (await call<string | null>("wallpaper").catch(() => null)) || "";
  if (!wanted()) return;
  if (next !== source) {
    const image = next ? new Image() : null;
    if (image) {
      image.src = next;
      await image.decode().catch(() => {});
    }
    picture = image?.naturalWidth ? image : null;
    source = next;
  }
  if (!layer) {
    layer = document.createElement("canvas");
    layer.className = "backdrop";
    layer.setAttribute("aria-hidden", "true");
    document.body.prepend(layer);
  }
  paint();
  place();
  if (!root.dataset.glass) root.dataset.glass = "wallpaper";
}
if (WINDOWS) {
  on("place", (next: typeof area) => {
    const resized = next.width !== area.width || next.height !== area.height;
    area = next;
    if (layer && resized) paint();
    place();
  });
  on("wallpaper", refresh);
  on("focused", (focused: boolean) => root.classList.toggle("away", !focused));
  reduced.addEventListener("change", refresh);
  new MutationObserver(refresh).observe(root, { attributes: true, attributeFilter: ["data-transparency", "data-theme"] });
  refresh();
}
