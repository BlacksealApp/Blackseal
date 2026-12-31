import type { Anchor } from "./overlay.js";
import { $, $$ } from "./dom.js";
import { popover, closeLayers } from "./overlay.js";

const root = document.documentElement;
const LIGHT_MIN = 0.14,
  LIGHT_MAX = 0.88;
const SIZE = 208,
  DISC = 84,
  RING = SIZE / 2 - 6;
const START = "#007aff";

const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
export const isHex = (h: string | null | undefined): h is string => /^#[0-9a-f]{6}$/i.test(h || "");
const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

export function toHsl(hex: string): [number, number, number] {
  const [r, g, b] = channels(hex).map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b),
    min = Math.min(r, g, b),
    d = max - min,
    l = (max + min) / 2;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
export function toHex(h: number, s: number, l: number) {
  const a = s * Math.min(l, 1 - l);
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}
function luminance(hex: string) {
  const [r, g, b] = channels(hex).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
export function contrast(a: string, b: string) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}
export function legible(hex: string, background: string, ratio: number, direction: number) {
  const [h, s, start] = toHsl(hex);
  let l = start,
    out = hex;
  for (let i = 0; i < 50 && contrast(out, background) < ratio; i++) {
    l = clamp(l + direction * 0.02, 0, 1);
    out = toHex(h, s, l);
  }
  return out;
}

const badges = new Map<string, string>();
export function badgeVars(hex: string) {
  if (!badges.has(hex))
    badges.set(
      hex,
      `--own:${hex};--own-light:${legible(hex, "#f4f4f6", 2.6, -1)};--own-dark:${legible(hex, "#22252c", 3.2, 1)}`,
    );
  return badges.get(hex);
}

function accentRules(hex: string, dark: boolean) {
  const background = dark ? "#171920" : "#ffffff",
    direction = dark ? 1 : -1;
  const fill = legible(hex, background, 1.25, direction);
  const [h, s, l] = toHsl(fill);
  const hover = toHex(h, s, clamp(l + (l > 0.2 && !dark ? -0.07 : 0.07), 0, 1));
  const ink = contrast(fill, "#ffffff") >= contrast(fill, "#0e1015") ? "#ffffff" : "#0e1015";
  return `--accent:${fill};--accent-hover:${hover};--accent-ink:${ink};--accent-text:${legible(fill, background, 4.5, direction)}`;
}
export const ownAccent = () => {
  const saved = localStorage.getItem("accentHex");
  return isHex(saved) ? saved : null;
};
export function applyAccent(id: string, hex?: string | null, save = true) {
  if (id !== "custom") {
    if (id === "cobalt") delete root.dataset.accent;
    else root.dataset.accent = id;
    localStorage.setItem("accent", id === "cobalt" ? "" : id);
    return;
  }
  if (!isHex(hex)) return;
  const css = `:root[data-accent="custom"]{${accentRules(hex, false)}}:root[data-theme="dark"][data-accent="custom"]{${accentRules(hex, true)}}`;
  let tag = $("#accent-css");
  if (!tag) {
    tag = document.createElement("style");
    tag.id = "accent-css";
    document.head.append(tag);
  }
  tag.textContent = css;
  root.dataset.accent = "custom";
  for (const el of $$('[data-accent-pick="custom"]')) {
    el.style.setProperty("--own", hex);
    el.classList.add("has-own");
  }
  if (!save) return;
  localStorage.setItem("accent", "custom");
  localStorage.setItem("accentHex", hex);
  localStorage.setItem("accentCss", css);
}

function drag(event: PointerEvent, move: (e: PointerEvent) => void, done: () => void) {
  const finish = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", finish);
    removeEventListener("pointercancel", finish);
    done();
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", finish);
  addEventListener("pointercancel", finish);
  move(event);
}

export function openColorPicker(anchor: Anchor, { hex: from, onInput }: { hex?: string | null; onInput: (hex: string, done: boolean) => unknown }) {
  const p = popover(
    anchor,
    `<div class="cw">
      <div class="cw-ring"></div>
      <div class="cw-disc"></div>
      <span class="cw-knob cw-knob--ring" role="slider" tabindex="0" aria-label="Brightness" aria-valuemin="0" aria-valuemax="100"></span>
      <span class="cw-knob cw-knob--disc" role="slider" tabindex="0" aria-label="Color" aria-valuemin="0" aria-valuemax="359"></span>
    </div>
    <label class="field cw-hex"><i></i><input maxlength="9" aria-label="Hex code" placeholder="#007AFF" spellcheck="false" autocomplete="off"></label>`,
    "center",
    "pop-color",
  );
  if (!p) return;
  const wheel = $(".cw", p)!,
    ring = $(".cw-ring", p)!,
    brightness = $(".cw-knob--ring", p)!,
    color = $(".cw-knob--disc", p)!,
    field = $<HTMLInputElement>(".cw-hex input", p)!;
  let hex = isHex(from) ? from.toLowerCase() : START,
    side = 1,
    [h, s, l] = toHsl(hex);

  const put = (el: HTMLElement, degrees: number, r: number) => {
    const a = (degrees * Math.PI) / 180;
    el.style.left = SIZE / 2 + Math.sin(a) * r + "px";
    el.style.top = SIZE / 2 - Math.cos(a) * r + "px";
  };
  function draw() {
    const at = (v: number) => toHex(h, s, v),
      middle = (LIGHT_MIN + LIGHT_MAX) / 2;
    ring.style.background = `conic-gradient(${at(LIGHT_MIN)}, ${at(middle)} 90deg, ${at(LIGHT_MAX)} 180deg, ${at(middle)} 270deg, ${at(LIGHT_MIN)})`;
    put(brightness, (side * 180 * (clamp(l, LIGHT_MIN, LIGHT_MAX) - LIGHT_MIN)) / (LIGHT_MAX - LIGHT_MIN), RING);
    put(color, h, s * DISC);
    p!.style.setProperty("--k", hex);
    brightness.setAttribute("aria-valuenow", Math.round(l * 100) as unknown as string);
    color.setAttribute("aria-valuenow", (Math.round(h) % 360) as unknown as string);
    color.setAttribute("aria-valuetext", hex);
    if (document.activeElement !== field) field.value = hex.toUpperCase();
  }
  function changed(done: boolean) {
    hex = toHex(h, s, l);
    draw();
    onInput(hex, done);
  }
  draw();

  field.addEventListener("input", () => {
    let v = field.value.trim().replace(/^#/, "");
    if (/^[0-9a-f]{3}$/i.test(v)) v = v.replace(/./g, "$&$&");
    if (!isHex("#" + v)) return;
    hex = "#" + v.toLowerCase();
    [h, s, l] = toHsl(hex);
    draw();
    onInput(hex, true);
  });
  field.addEventListener("focus", () => requestAnimationFrame(() => field.select()));
  field.addEventListener("blur", () => (field.value = hex.toUpperCase()));
  field.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    e.stopPropagation();
    closeLayers();
  });
  wheel.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const box = wheel.getBoundingClientRect(),
      scale = box.width / SIZE || 1,
      cx = box.left + box.width / 2,
      cy = box.top + box.height / 2;
    const far = Math.hypot(e.clientX - cx, e.clientY - cy) / scale > DISC + 4;
    const onRing = e.target === brightness || (e.target !== color && far);
    (onRing ? brightness : color).focus({ preventScroll: true });
    wheel.classList.add("dragging");
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - cx) / scale,
        dy = (ev.clientY - cy) / scale,
        degrees = (Math.atan2(dx, -dy) * 180) / Math.PI;
      if (onRing) {
        side = degrees < 0 ? -1 : 1;
        l = LIGHT_MIN + (Math.abs(degrees) / 180) * (LIGHT_MAX - LIGHT_MIN);
      } else {
        h = (degrees + 360) % 360;
        s = clamp(Math.hypot(dx, dy) / DISC, 0, 1);
        l = clamp(l, 0.24, 0.8);
      }
      changed(false);
    };
    drag(e, move, () => {
      wheel.classList.remove("dragging");
      changed(true);
    });
  });
  wheel.addEventListener("keydown", (e) => {
    const dx = { ArrowLeft: -1, ArrowRight: 1 }[e.key] || 0,
      dy = { ArrowDown: -1, ArrowUp: 1 }[e.key] || 0;
    if (!dx && !dy) return;
    e.preventDefault();
    if (e.target === brightness) l = clamp(l + (dx + dy) * 0.02, LIGHT_MIN, LIGHT_MAX);
    else {
      h = (h + dx * 4 + 360) % 360;
      s = clamp(s + dy * 0.04, 0, 1);
    }
    changed(true);
  });
}
export function openAccentPicker(anchor: Anchor, onChange: () => unknown) {
  const saved = ownAccent(),
    shown = getComputedStyle(root).getPropertyValue("--accent").trim();
  const pick = (hex: string, done: boolean) => {
    applyAccent("custom", hex, done);
    onChange();
  };
  openColorPicker(anchor, { hex: saved || shown, onInput: pick });
  if (saved) pick(saved, true);
}
