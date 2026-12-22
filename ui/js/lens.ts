interface Entry {
  filter: SVGFilterElement;
  ready: boolean;
  timer?: number;
}
function buildLensMap(w: number, h: number, r: number, edge: number) {
  const scale = w * h > 220000 ? 0.5 : 1;
  const cw = Math.max(16, Math.round(w * scale));
  const ch = Math.max(16, Math.round(h * scale));
  const cr = Math.min(r * scale, Math.min(cw, ch) / 2);
  const ce = Math.max(4, edge * scale);
  const c = document.createElement("canvas");
  c.width = cw;
  c.height = ch;
  const g = c.getContext("2d")!;
  const img = g.createImageData(cw, ch);
  const d = img.data;
  const flat = new Uint32Array(d.buffer);
  const inset = Math.ceil(Math.max(cr, ce));
  const hw = cw / 2;
  const hh = ch / 2;

  for (let y = 0; y < ch; y++) {
    const dy = y + 0.5 - hh;
    const qy = Math.abs(dy) - (hh - cr);
    for (let x = 0; x < cw; x++) {
      if (x === inset && y >= inset && y < ch - inset && cw > 2 * inset) {
        flat.fill(0xff808080, y * cw + x, (y + 1) * cw - inset);
        x = cw - inset;
      }
      const dx = x + 0.5 - hw;
      const qx = Math.abs(dx) - (hw - cr);
      const ox = Math.max(qx, 0), oy = Math.max(qy, 0);
      const corner = Math.hypot(ox, oy);
      const depth = cr - corner - Math.min(Math.max(qx, qy), 0);
      const t = Math.min(1, Math.max(0, 1 - depth / ce));
      const bend = 1 - Math.sqrt(1 - t * t);
      const nx = corner ? ox / corner : qx > qy ? 1 : 0;
      const ny = corner ? oy / corner : qx > qy ? 0 : 1;
      const i = (y * cw + x) * 4;
      d[i] = Math.round(128 - Math.sign(dx) * nx * bend * 127);
      d[i + 1] = Math.round(128 - Math.sign(dy) * ny * bend * 127);
      d[i + 2] = 128;
      d[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c.toDataURL();
}

let reduced: MediaQueryList, defs: SVGSVGElement, resize: ResizeObserver, serial = 0;
const filters = new Map<HTMLElement, Entry>(), maps = new Map<string, string>();
function initialize() {
  reduced = matchMedia("(prefers-reduced-transparency: reduce)");
  defs = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  defs.style.cssText = "position:absolute;width:0;height:0;pointer-events:none";
  defs.setAttribute("aria-hidden", "true");
  document.body.append(defs);
  resize = new ResizeObserver(resized);
  new MutationObserver(lenses).observe(document.documentElement, { attributes: true, attributeFilter: ["data-transparency"] });
  reduced.addEventListener("change", lenses);
}

function render(el: HTMLElement, entry: Entry) {
  const w = el.offsetWidth, h = el.offsetHeight;
  if (w < 24 || h < 20) return;
  const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 16;
  const bevel = Math.min(26, h * 0.42);
  const key = [w, h, radius].join();
  const map = maps.get(key) || buildLensMap(w, h, Math.min(radius, h / 2), bevel);
  maps.delete(key);
  maps.set(key, map);
  if (maps.size > 24) maps.delete(maps.keys().next().value!);
  entry.filter.innerHTML = `<feImage href="${map}" width="100%" height="100%" preserveAspectRatio="none" result="m"/><feDisplacementMap in="SourceGraphic" in2="m" scale="${Math.round(bevel * 3.4)}" xChannelSelector="R" yChannelSelector="G"/>`;
  entry.ready = true;
  apply(el, entry);
}
function apply(el: HTMLElement, entry: Entry) {
  el.classList.toggle("lens-ready", entry.ready);
  if (entry.ready) el.style.setProperty("--lens", "url(#" + entry.filter.id + ")");
}
function resized(entries: ResizeObserverEntry[]) {
  for (const { target: el } of entries) {
    const entry = filters.get(el as HTMLElement);
    if (!entry) continue;
    clearTimeout(entry.timer);
    if (entry.ready) entry.timer = setTimeout(() => render(el as HTMLElement, entry), 120);
    else render(el as HTMLElement, entry);
  }
}
export function lenses() {
  if (!defs) initialize();
  const off = reduced.matches || document.documentElement.dataset.transparency === "reduce";
  for (const [el, entry] of filters) {
    if (el.isConnected && !off) continue;
    clearTimeout(entry.timer);
    resize.unobserve(el);
    entry.filter.remove();
    el.classList.remove("lens-ready");
    el.style.removeProperty("--lens");
    filters.delete(el);
  }
  if (off) return;
  for (const el of document.querySelectorAll<HTMLElement>(".glass--lens, .composer, .capsule.glass, .spotlight.glass")) {
    if (filters.has(el)) { apply(el, filters.get(el)!); continue; }
    const filter = document.createElementNS(defs.namespaceURI, "filter") as SVGFilterElement;
    filter.id = "bs-lens-" + serial++;
    filter.setAttribute("color-interpolation-filters", "sRGB");
    for (const [key, value] of Object.entries({ x: 0, y: 0, width: "100%", height: "100%" })) filter.setAttribute(key, value as string);
    defs.append(filter);
    filters.set(el, { filter, ready: false });
    resize.observe(el);
  }
}
