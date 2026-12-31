import { primary } from "./system.js";
import { $, $$, element, esc, icon } from "./dom.js";
import { readable } from "./format.js";
import type { On } from "./model.js";

export interface Anchor {
  getBoundingClientRect(): Pick<DOMRect, "left" | "right" | "top" | "bottom" | "width" | "height">;
  setAttribute?(name: string, value: string): void;
  removeAttribute?(name: string): void;
  closest?(selector: string): Element | null;
}
export type Align = "start" | "center" | "end";
type Run = (() => unknown) | undefined;
export type MenuEntry = "-" | MenuItem | false | null | undefined | 0 | "";
export interface MenuItem {
  header?: string;
  label?: string;
  check?: unknown;
  danger?: boolean;
  disabled?: boolean;
  avatar?: string;
  icon?: string;
  sub?: string;
  kbd?: string;
  run?: () => unknown;
  keep?: () => boolean | undefined;
  action?: { label: string; icon: string; danger?: boolean; instant?: boolean; disabled?: boolean; run: (e: MouseEvent) => unknown };
}
export type Sheet = HTMLElement & { close(): void };
interface Layer {
  el: HTMLElement;
  anchor: Anchor;
  parent: Element | null;
  focus: HTMLElement | null;
}
interface SheetEntry {
  el: Sheet;
  close(): void;
  recording?: () => unknown;
}

const EDGE = 8;
const GONE_MS = 220;
const TOAST_MS = 2600;
const TOAST_ACTION_MS = 6000;
const ERROR_MS = 8000;
const TIP_MS = 650;
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), summary, [tabindex="0"]';

let stack: Layer[] = [],
  sheets: SheetEntry[] = [],
  justClosed: Anchor | null = null;
const layer = () => $("#layer")!;

function removeLayer({ el, anchor, focus }: Layer) {
  anchor?.removeAttribute?.("aria-expanded");
  const hadFocus = el.contains(document.activeElement);
  el.classList.add("out");
  setTimeout(() => el.remove(), 140);
  if (hadFocus && focus?.isConnected) focus.focus({ preventScroll: true });
}
const closeFrom = (index: number) => stack.splice(index).reverse().forEach(removeLayer);
export const closeLayers = (except?: Element | null) => closeFrom(except ? stack.findIndex((x) => x.el === except) + 1 : 0);
export const layersOpen = () => stack.length > 0;
export const sheetOpen = () => sheets.length > 0;

function place(el: HTMLElement, anchor: Anchor, align: Align) {
  const r = anchor.getBoundingClientRect(),
    w = el.offsetWidth,
    h = el.offsetHeight;
  const wanted = align === "end" ? r.right - w : align === "center" ? r.left + r.width / 2 - w / 2 : r.left;
  const x = Math.max(EDGE, Math.min(wanted, innerWidth - w - EDGE));
  let y = r.bottom + 6;
  if (y + h > innerHeight - EDGE) y = Math.max(EDGE, r.top - h - 6);
  el.style.left = x + "px";
  el.style.top = y + "px";
  const origin = Math.max(12, Math.min(w - 12, r.left + r.width / 2 - x));
  el.style.setProperty("--origin", `${origin}px ${y > r.top ? 0 : h}px`);
}
function push(anchor: Anchor, el: HTMLElement, align: Align) {
  if (justClosed === anchor) return (justClosed = null);
  const same = stack.findIndex((x) => x.anchor === anchor);
  if (same >= 0) {
    closeFrom(same);
    return null;
  }
  const parent = anchor.closest?.("#layer > .popover, #layer > .menu") || null;
  closeLayers(parent);
  $$("#layer > .out").forEach((old) => old.remove());
  layer().append(el);
  place(el, anchor, align);
  anchor.setAttribute?.("aria-expanded", "true");
  stack.push({ el, anchor, parent, focus: document.activeElement as HTMLElement | null });
  return el;
}
export const at = (x: number, y: number) => ({
  getBoundingClientRect: () => ({ left: x, right: x, top: y, bottom: y, width: 0, height: 0 }),
});

const itemHtml = (it: "-" | MenuItem) => {
  if (it === "-") return '<hr role="separator">';
  if (it.header) return `<div class="mh">${esc(it.header)}</div>`;
  const checkable = it.check !== undefined;
  const primary = `<button class="mi${it.danger ? " danger" : ""}" role="${checkable ? "menuitemradio" : "menuitem"}"${checkable ? ` aria-checked="${!!it.check}"` : ""}${it.disabled ? " disabled" : ""}>${checkable ? `<span class="check">${it.check ? icon("check") : ""}</span>` : ""}${it.avatar || (it.icon ? icon(it.icon) : "")}<span class="mi-body"><span class="t">${esc(it.label)}</span>${it.sub ? `<span class="sub">${esc(it.sub)}</span>` : ""}</span>${it.kbd ? `<kbd>${esc(it.kbd)}</kbd>` : ""}</button>`;
  if (!it.action) return primary;
  return `<div class="mi-row" role="none">${primary}<button class="mi-action${it.action.danger ? " danger" : ""}${it.action.instant ? " instant" : ""}" role="menuitem" aria-label="${esc(it.action.label)}" title="${esc(it.action.label)}"${it.action.disabled ? " disabled" : ""}>${icon(it.action.icon)}</button></div>`;
};
export function menu(anchor: Anchor, items: MenuEntry[], align: Align = "start") {
  const listed = items.filter(Boolean) as ("-" | MenuItem)[];
  const el = element(`<div class="menu glass" role="menu"><div class="menu-scroll" role="none">${listed.map(itemHtml).join("")}</div></div>`);
  if (!push(anchor, el, align)) return null;
  const choices = listed.filter((x): x is MenuItem => x !== "-" && !x.header);
  const parent = stack.at(-1)!.parent;
  const buttons = $$(".mi", el);
  buttons.forEach((b, i) =>
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      if (choices[i]!.keep) {
        attempt(choices[i]!.run);
        return buttons.forEach((other, n) => {
          const on = choices[n]!.keep?.();
          if (on === undefined) return;
          other.setAttribute("aria-checked", on as unknown as string);
          $(".check", other)!.innerHTML = on ? icon("check") : "";
        });
      }
      closeLayers(parent);
      attempt(choices[i]!.run);
    }),
  );
  $$(".mi-action", el).forEach((b, i) => {
    const action = choices.filter((it) => it.action)[i]!.action!;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      closeLayers(parent);
      attempt(() => action.run(e));
    });
  });
  el.addEventListener("keydown", (e) => {
    const step = ({ ArrowDown: 1, ArrowUp: -1 } as Record<string, number>)[e.key];
    if (!step) return;
    e.preventDefault();
    const open = $$<HTMLButtonElement>(".mi, .mi-action", el).filter((b) => !b.disabled);
    open[(open.indexOf(document.activeElement as HTMLButtonElement) + step + open.length) % open.length]?.focus();
  });
  (buttons.find((b) => b.getAttribute("aria-checked") === "true") || buttons[0])?.focus({ preventScroll: true });
  return el;
}
export function popover(anchor: Anchor, html: string, align: Align = "center", cls = "") {
  return push(anchor, element(`<div class="popover glass ${cls}" role="dialog">${html}</div>`), align);
}

document.addEventListener(
  "pointerdown",
  (e) => {
    if (!stack.length) return;
    const path = e.composedPath();
    for (let i = stack.length - 1; i >= 0; i--) {
      if (path.includes(stack[i]!.el)) return closeFrom(i + 1);
      if (path.includes(stack[i]!.anchor as unknown as EventTarget)) {
        const anchor = (justClosed = stack[i]!.anchor);
        setTimeout(() => justClosed === anchor && (justClosed = null), 350);
        return closeFrom(i);
      }
    }
    closeFrom(0);
  },
  true,
);

const trackShift = (e: Event) => document.documentElement.classList.toggle("shift-held", (e as KeyboardEvent).shiftKey);
for (const type of ["keydown", "keyup", "pointermove"]) document.addEventListener(type, trackShift, true);
globalThis.addEventListener?.("blur", () => document.documentElement.classList.remove("shift-held"));

function keepFocusInside(el: HTMLElement, e: KeyboardEvent) {
  if (e.key !== "Tab") return;
  const items = $$(FOCUSABLE, el).filter((x) => x.offsetParent !== null);
  if (!items.length) return;
  const first = items[0],
    last = items.at(-1),
    here = document.activeElement;
  if (!el.contains(here) || (e.shiftKey && here === first) || (!e.shiftKey && here === last)) {
    e.preventDefault();
    (e.shiftKey ? last! : first!).focus();
  }
}
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key === "Escape" && stack.length) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return closeFrom(stack.length - 1);
    }
    const top = sheets.at(-1);
    if (!top) return;
    if (!stack.length) keepFocusInside(top.el, e);
    if (top.recording?.()) return;
    if (e.key === "Escape" || (primary(e) && e.key === "w")) {
      e.preventDefault();
      e.stopImmediatePropagation();
      top.close();
    }
  },
  true,
);

export function sheet(html: string, { cls = "", label = "", onClose, recording, role = "dialog", clear = false, autoFocus = true }: { cls?: string; label?: string; onClose?: () => unknown; recording?: () => unknown; role?: string; clear?: boolean; autoFocus?: boolean } = {}) {
  closeLayers();
  const before = document.activeElement as HTMLElement | null;
  const scrim = element(`<div class="scrim${clear ? " scrim--clear" : ""}"></div>`);
  const el = element(`<div class="${cls.startsWith("=") ? cls.slice(1) : "sheet " + cls}" role="${role}" aria-modal="true">${html}</div>`) as Sheet;
  const title = label || $("h2", el)?.textContent;
  if (title) el.setAttribute("aria-label", title);
  scrim.style.zIndex = (94 + sheets.length * 2) as unknown as string;
  el.style.zIndex = (95 + sheets.length * 2) as unknown as string;
  document.body.append(scrim, el);
  const entry = { el, close, recording };
  sheets.push(entry);
  function close() {
    if (!sheets.includes(entry)) return;
    sheets = sheets.filter((s) => s !== entry);
    closeLayers();
    const remove = () => { scrim.remove(); el.remove(); };
    if (clear) remove();
    else {
      scrim.classList.add("out");
      el.classList.add("out");
      setTimeout(remove, GONE_MS);
    }
    onClose?.();
    if (before?.isConnected) before.focus({ preventScroll: true });
  }
  scrim.addEventListener("click", close);
  el.addEventListener("click", (e) => {
    if ((e.target as Element).closest("[data-close]")) close();
  });
  el.close = close;
  requestAnimationFrame(() => {
    if (!el.isConnected || el.contains(document.activeElement)) return;
    if (!autoFocus) {
      el.setAttribute("tabindex", "-1");
      el.focus({ preventScroll: true });
      return;
    }
    ($("[autofocus], input, textarea", el) || $(".btn--primary", el) || $("button", el))?.focus({ preventScroll: true });
  });
  return el;
}
export function confirm({ art = "", title, text, actions }: { art?: string; title: string; text: string; actions: { label: string; style?: string; run?: () => unknown }[] }) {
  const el = sheet(
    `<div class="sheet-body">${art ? `<div class="alert-icon">${art}</div>` : ""}<h2>${esc(title)}</h2><p>${esc(text)}</p></div>
    <div class="sheet-foot">${actions.map((a, i) => `<button class="btn ${a.style || ""}" data-i="${i}">${esc(a.label)}</button>`).join("")}</div>`,
    { cls: "alert", role: "alertdialog" },
  );
  $$(".sheet-foot .btn", el).forEach((b) =>
    b.addEventListener("click", () => {
      el.close();
      attempt(actions[+b.dataset.i!]!.run);
    }),
  );
  return el;
}

export function toast(text: string, { icon: name = "circle-check", undo, action, stay, alert }: { icon?: string; undo?: Run; action?: { label: string; run?: () => unknown }; stay?: number; alert?: boolean } = {}) {
  $$(".toast").forEach((t) => t.remove());
  const act = action || (undo && { label: "Undo", run: undo });
  const t = element(
    `<div class="toast glass" role="${alert ? "alert" : "status"}">${icon(name)}<span>${esc(text)}</span>${act ? `<button class="btn btn--plain">${esc(act.label)}</button>` : ""}</div>`,
  );
  document.body.append(t);
  const leave = () => {
    t.classList.add("out");
    setTimeout(() => t.remove(), GONE_MS);
  };
  if (act)
    $("button", t)!.addEventListener("click", () => {
      t.remove();
      attempt(act.run);
    });
  setTimeout(leave, stay || (act ? TOAST_ACTION_MS : TOAST_MS));
}
export const complain = (error: unknown) =>
  toast(readable(error), { icon: "triangle-alert", stay: ERROR_MS, alert: true });
export async function attempt<T>(run: (() => T) | undefined): Promise<Awaited<T> | void> {
  try {
    return await run?.();
  } catch (e) {
    complain(e);
  }
}
export const copy = async (text: string, message = "Copied") => {
  await navigator.clipboard.writeText(text);
  toast(message, { icon: "copy" });
};

let tipTimer: number | null = null,
  tip: HTMLElement | null = null;
function hideTip() {
  clearTimeout(tipTimer!);
  tip?.remove();
  tip = null;
}
function showTip(el: HTMLElement) {
  if (!el.isConnected) return;
  tip = element(`<div class="tip" role="tooltip">${esc(el.dataset.tip)}${el.dataset.kbd ? `<kbd>${esc(el.dataset.kbd)}</kbd>` : ""}</div>`);
  document.body.append(tip);
  const r = el.getBoundingClientRect();
  const x = Math.max(EDGE, Math.min(r.left + r.width / 2 - tip.offsetWidth / 2, innerWidth - tip.offsetWidth - EDGE));
  const below = r.bottom + EDGE + tip.offsetHeight <= innerHeight;
  tip.style.left = x + "px";
  tip.style.top = (below ? r.bottom + EDGE : r.top - tip.offsetHeight - EDGE) + "px";
}
document.addEventListener("pointerover", (e) => {
  const el = (e.target as Element).closest?.<HTMLElement>("[data-tip]");
  hideTip();
  if (el) tipTimer = setTimeout(showTip, TIP_MS, el);
});
document.addEventListener("focusin", (e) => {
  hideTip();
  if ((e.target as Element).matches?.("[data-tip]:focus-visible")) tipTimer = setTimeout(showTip, TIP_MS, e.target as HTMLElement);
});
document.addEventListener("pointerout", (e) => {
  const owner = (e.target as Element).closest?.("[data-tip]");
  if (owner && !owner.contains(e.relatedTarget as Node | null)) hideTip();
});
window.addEventListener("blur", hideTip);
document.addEventListener("pointerdown", hideTip, true);
document.addEventListener("keydown", hideTip, true);
