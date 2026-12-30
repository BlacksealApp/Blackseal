export type Action = (target: HTMLElement, event: Event) => unknown;
export interface Page {
  html(): string;
  enter?(host: HTMLElement): unknown;
  leave?(): unknown;
  update?(host: HTMLElement): unknown;
}
import { $, $$, paint } from "./dom.js";
import { attempt, closeLayers, toast } from "./overlay.js";
import { agent, call, current, desk, on, remember, ui } from "./store.js";

const actions = new Map();
export function act(handlers: Record<string, Action>) {
  for (const [name, fn] of Object.entries(handlers)) actions.set(name, fn);
}
const pages = new Map<string, Page>();
export const page = (name: string, spec: Page) => pages.set(name, spec);
const regions: { selector: string; html: () => string }[] = [];
export const region = (selector: string, html: () => string) => regions.push({ selector, html });

let frame = 0,
  route = "",
  after: (() => unknown)[] = [];
const FILL = new Set(["home", "agent", "inbox", "notes", "workspace"]);
const routeOf = () => ui.page + ":" + (ui.page === "agent" ? ui.agent : "");

export function settle(root: ParentNode = document) {
  for (const seg of $$(".seg", root)) placeThumb(seg);
  for (const area of $$<HTMLTextAreaElement>("textarea[data-grow]", root)) grow(area);
}
export function placeThumb(seg: Element) {
  const thumb = $(".thumb", seg),
    chosen = $('[aria-selected="true"]', seg);
  if (!thumb || !chosen || !chosen.offsetWidth) return;
  const first = !thumb.style.width;
  if (first) thumb.style.transition = "none";
  thumb.style.width = chosen.offsetWidth + "px";
  thumb.style.transform = `translateX(${chosen.offsetLeft - 2}px)`;
  if (first) requestAnimationFrame(() => (thumb.style.transition = ""));
}
export const seg = (name: string, act: string, options: [value: unknown, text: string, extra?: string][], chosen: unknown, cls = "", label = "") =>
  `<div class="seg ${cls}" data-seg="${name}" role="tablist"${label ? ` aria-label="${label}"` : ""}><span class="thumb" data-own="style"></span>${options.map(([value, text, extra = ""]) => `<button type="button" role="tab" data-act="${act}" data-v="${value}" aria-selected="${chosen === value}" ${extra}>${text}</button>`).join("")}</div>`;
export function grow(area: HTMLTextAreaElement) {
  if (!area.value) {
    area.style.height = "";
    return;
  }
  const limit = Number(area.dataset.grow) || 180;
  area.style.height = "auto";
  area.style.height = Math.min(area.scrollHeight, limit) + "px";
}

function paintPage() {
  const host = $(".page")!,
    spec = pages.get(ui.page)!,
    next = routeOf(),
    moved = next !== route;
  if (moved) {
    pages.get(route.split(":")[0]!)?.leave?.();
    host.className = "page" + (FILL.has(ui.page) ? " fill" : "");
    host.replaceChildren();
    paint(host, "");
  }
  paint(host, spec.html());
  if (moved) {
    route = next;
    host.scrollTop = 0;
    $(".content")!.classList.remove("scrolled");
    spec.enter?.(host);
  }
  spec.update?.(host);
}
function flush() {
  frame = 0;
  for (const { selector, html } of regions) paint($(selector), html());
  paintPage();
  settle();
  const tasks = after;
  after = [];
  tasks.forEach((fn) => fn());
}
export function draw(then?: () => unknown) {
  if (then) after.push(then);
  frame ||= requestAnimationFrame(flush);
}
export function drawNow() {
  cancelAnimationFrame(frame);
  flush();
}

export function go(name: string, id?: string) {
  if (name === "agent") {
    if (!agent(id)) return;
    ui.agent = id!;
    ui.used = [id!, ...ui.used.filter((x) => x !== id)];
    if (!ui.panels.includes(id!)) ui.panels = [...ui.panels, id!];
    call("used", { id }).catch(() => {});
  }
  ui.page = name;
  remember();
  closeLayers();
  draw();
}

export function run(name: string, target?: EventTarget | null, event?: Event): Promise<unknown> | void {
  const fn = actions.get(name);
  if (fn) return attempt(() => fn(target as HTMLElement, event!));
}
document.addEventListener("click", (e) => {
  const t = (e.target as Element).closest<HTMLElement>("[data-act], [data-go], [data-agent], [data-link]");
  if (!t) return;
  if (t.dataset.link) {
    e.preventDefault();
    return attempt(() => call("openLink", { url: t.dataset.link }));
  }
  if (t.dataset.act) return run(t.dataset.act, t, e);
  if (t.closest(".sheet, .settings-window, #layer")) return;
  if (t.dataset.go) return go(t.dataset.go);
  if (t.dataset.agent) go("agent", t.dataset.agent);
});
document.addEventListener(
  "wheel",
  (e) => {
    const target = (e.target as Element)?.closest?.<HTMLElement>(".hm-roster");
    if (!target || target.scrollWidth <= target.clientWidth) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      target.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  },
  { passive: false },
);
act({
  openLocalFile: async (t) => {
    const raw = t.dataset.path || "";
    const path = raw.replace(/^file:\/\//i, "");
    const id = current()?.id || "";
    if (!path) return;
    try {
      await call("openPreviewFile", { id, path });
    } catch {
      await navigator.clipboard?.writeText(path).catch(() => {});
      toast(`Copied path: ${path}`, { icon: "copy" });
    }
  },
});
document.addEventListener("keydown", (e) => {
  if (!["Enter", " "].includes(e.key) || (e.target as HTMLElement).getAttribute?.("role") !== "button" || (e.target as HTMLElement).tagName === "BUTTON") return;
  e.preventDefault();
  (e.target as HTMLElement).click();
});
document.addEventListener("submit", (e) => {
  e.preventDefault();
  if ((e.target as HTMLElement).dataset.form) run((e.target as HTMLElement).dataset.form!, e.target, e);
});
document.addEventListener("input", (e) => {
  if ((e.target as Element).matches("textarea[data-grow]")) grow(e.target as HTMLTextAreaElement);
  if ((e.target as HTMLElement).dataset.input) run((e.target as HTMLElement).dataset.input!, e.target, e);
});
document.addEventListener(
  "scroll",
  (e) => {
    if ((e.target as Element).matches?.(".page, .convo, .split-list, .split-detail"))
      $(".content")!.classList.toggle("scrolled", (e.target as Element).scrollTop > 4);
  },
  true,
);
let resized = 0;
addEventListener("resize", () => {
  cancelAnimationFrame(resized);
  resized = requestAnimationFrame(() => $$(".seg").forEach(placeThumb));
});
on("change", () => { if (desk.connected) draw(); });
