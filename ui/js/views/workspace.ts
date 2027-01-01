import type { Agent } from "../model.js";
import type { Axis, Box, Layout } from "../layout.js";
import type { Anchor } from "../overlay.js";
import { symbols } from "../keys.js";
import { $, $$, element, esc, icon } from "../dom.js";
import { act, draw, drawNow, go, page, placeThumb, seg } from "../app.js";
import { avatar, stateWord } from "../avatar.js";
import { mount } from "../chats.js";
import { copyOf, corners, crowd, dropped, edgeOf, edges, endOf, fit, fresh, guides, middle, moveEdge, readingOrder } from "../layout.js";
import { at, closeLayers, menu, popover, toast } from "../overlay.js";
import { agent, agents, openAgents, remember, ui } from "../store.js";
import { count } from "../format.js";
import { idleOpenAgents } from "./agents.js";
import { composer } from "./compose.js";
import { mountTerminal } from "./terminal.js";
import { toolbarFor, viewOf } from "./toolbar.js";

const KEY = "workspace";
const GAP = 10;
const SIDE = 0.16;
const MAX_SAVED = 5;
const MOVES: Record<string, string> = { replace: "Replace", split: "Split", left: "Place Left", right: "Place Right" };

interface State {
  auto: Layout;
  split: Layout;
  saved: { id: string; name: string; layout: Layout }[];
  now: Layout | null;
  before: string[] | null;
  active: string;
  closedOpen: boolean;
}

const valid = (l?: Layout | null) => Array.isArray(l?.boxes) && l!.boxes.every((b) => b.id && b.w > 0 && b.h > 0);
function load() {
  const start: State = { auto: fresh(), split: fresh(true), saved: [], now: null, before: null, active: "auto", closedOpen: false };
  try {
    const was: Partial<State> = JSON.parse(localStorage.getItem(KEY)!) || {};
    if (valid(was.auto)) start.auto = was.auto!;
    if (valid(was.split)) start.split = was.split!;
    start.saved = (was.saved || []).filter((l) => l.id && l.name && valid(l.layout));
    if (was.active === "split" || start.saved.some((l) => l.id === was.active)) start.active = was.active!;
    if (typeof was.closedOpen === "boolean") start.closedOpen = was.closedOpen;
  } catch {}
  return start;
}
let ws = load();
const saved = (id = ws.active) => ws.saved.find((l) => l.id === id);
const live = (): Layout => (saved() ? (ws.now ||= copyOf(saved()!.layout)) : ws[ws.active as "auto"]);
function save() {
  const { auto, split, saved: list, active, closedOpen } = ws;
  localStorage.setItem(KEY, JSON.stringify({ auto, split, saved: list, active, closedOpen }));
  remember();
}
const calm = () => document.documentElement.dataset.motion === "reduce" || matchMedia("(prefers-reduced-motion: reduce)").matches;
function canvasSize() {
  const c = $(".ws-canvas");
  if (c) return { w: c.offsetWidth || 1000, h: c.offsetHeight || 700 };
  const { offsetWidth: w = 0, offsetHeight: h = 0 } = $(".page") || ({} as Partial<HTMLElement>);
  return { w: w || 1000, h: h || 700 };
}

const names = (list: Box[]) => list.map((b) => agent(b.id)?.name).filter(Boolean).join(" and ");
function handles(boxes: Box[]) {
  const bars = [...edges(boxes)].map(([key, e]) => {
    const x = e.axis === "x";
    return `<div class="ws-gutter ws-gutter--${e.axis}" data-edge="${esc(key)}" style="--at:${e.at};--from:${e.from};--len:${e.to - e.from}" role="separator" tabindex="0" aria-orientation="${x ? "vertical" : "horizontal"}" aria-label="Resize ${esc(names(e.before))}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(e.at * 100)}"><i></i></div>`;
  });
  const dots = corners(boxes).map((c) => `<div class="ws-corner" data-corner="${esc(c.left)}|${esc(c.above)}" style="--x:${c.x};--y:${c.y}" aria-hidden="true"><i></i></div>`);
  return bars.join("") + dots.join("");
}
function tile(box: Box, n: number) {
  const a = agent(box.id)!,
    terminal = viewOf(a) === "terminal";
  const state = ["needs-you", "stopped"].includes(a.status) ? `<span class="tile-state">${stateWord(a)}</span>` : "";
  const slot = openAgents().findIndex((x) => x.id === a.id);
  return `<section class="tile card" data-key="tile-${a.id}" data-tile="${a.id}" aria-label="${esc(a.name)}" style="--x:${box.x};--y:${box.y};--w:${box.w};--h:${box.h}">
    <div class="tile-head" data-ctx="agent" data-agent="${a.id}">${avatar(a, "avatar--sm")}<b>${esc(a.name)}</b>${state}<span class="flex"></span>${n < 9 && slot >= 0 && slot < 9 ? `<kbd class="tile-kbd">${symbols("Cmd+")}${slot + 1}</kbd>` : ""}${terminal ? "" : `<button class="ib" data-act="newChat" data-id="${a.id}" data-tip="New conversation" aria-label="New conversation with ${esc(a.name)}">${icon("square-pen")}</button>`}<button class="ib" data-act="openAgent" data-id="${a.id}" data-tip="Full screen" aria-label="Open ${esc(a.name)} full screen">${icon("maximize-2")}</button><button class="ib" data-act="closePanel" data-id="${a.id}" data-tip="Close" aria-label="Close ${esc(a.name)}">${icon("x")}</button></div>
    <div class="tile-body scroll" data-live data-key="${a.id}-${terminal ? "term" : "chat"}" data-kind="${terminal ? "terminal" : "chat"}"></div>
    ${terminal ? "" : `<div class="tile-foot"><div class="tile-foot-inner">${composer(a)}</div></div>`}
  </section>`;
}
const opener = (a: Agent, cls: string, extra = "") => `<button class="${cls}" data-act="openBeside" data-id="${a.id}" aria-label="Open ${esc(a.name)}">${avatar(a, "avatar--xs", { still: true })}${extra || `<span>${esc(a.name)}</span>`}</button>`;
const mounted = new Map<Element, () => unknown>();

function canvas() {
  const ids = ui.panels.filter((id) => agent(id)),
    closed = agents().filter((a) => !ids.includes(a.id));
  if (!ids.length)
    return `<div class="empty"><div class="e-icon">${icon("layout-grid")}</div><h3>No open agents</h3><p>Open agents here to see them side by side.</p>${closed.length ? `<div class="reopen-inline">${closed.map((a) => opener(a, "btn btn--pill")).join("")}</div>` : `<button class="btn btn--pill btn--primary" data-act="newAgent">New agent</button>`}</div>`;
  const l = live();
  ui.panels = fit(l, ids, canvasSize());
  const screens = l.scroll ? Math.max(1, l.rows / 2) : 1;
  const tray = closed.length
    ? `<div class="closed-tray${ws.closedOpen ? " is-open" : ""}"><button type="button" class="ct-toggle" data-act="toggleWsClosed" aria-expanded="${ws.closedOpen}" aria-label="${ws.closedOpen ? "Hide" : "Show"} closed agents">${icon(ws.closedOpen ? "chevron-left" : "chevron-right")}<span class="ct-lbl">Closed</span><span class="ct-count">${closed.length}</span></button><div class="ct-drawer" aria-hidden="${!ws.closedOpen}"${ws.closedOpen ? "" : " inert"}><div class="ct-drawer-inner"><div class="ct-list">${closed.map((a) => opener(a, "ct-head", `<b>${esc(a.name)}</b><span class="ct-plus">${icon("plus")}</span>`)).join("")}</div></div></div></div>`
    : "";
  return `<div class="side-wrap${closed.length ? " has-closed" : ""}">${tray}<div class="side"><div class="ws-canvas${screens > 1 ? " ws-canvas--more" : ""}" style="--screens:${screens};--minh:${crowd(l.boxes, "y") * 180}px;--minw:${crowd(l.boxes, "x") * 240}px">${[...l.boxes].sort((a, b) => (a.id < b.id ? -1 : 1)).map(tile).join("")}<div class="ws-handles">${handles(l.boxes)}</div></div></div></div>`;
}

page("workspace", {
  html: () => `<div class="ws-host" data-key="canvas">${canvas()}</div>`,
  update(host) {
    const present = new Set();
    for (const body of $$(".tile-body", host)) {
      present.add(body);
      if (mounted.has(body)) continue;
      const { tile: id } = body.closest<HTMLElement>(".tile")!.dataset as { tile: string };
      const empty = () => `<p class="tile-empty">Nothing here yet. Send ${esc(agent(id)?.name)} a message to start.</p>`;
      mounted.set(body, body.dataset.kind === "terminal" ? mountTerminal(body, id) : mount(body, id, { empty, compact: true }));
    }
    for (const [body, close] of mounted)
      if (!present.has(body)) {
        mounted.delete(body);
        close();
      }
  },
  leave() {
    for (const close of mounted.values()) close();
    mounted.clear();
  },
});

function drawBoxes() {
  for (const b of live().boxes) {
    const el = $(`.tile[data-tile="${b.id}"]`);
    if (el) for (const k of ["x", "y", "w", "h"]) el.style.setProperty("--" + k, b[k as "x"] as unknown as string);
  }
}
function relayout(change: () => unknown, from?: { id: string; rect: DOMRect }) {
  const before = new Map($$<HTMLElement>(".side .tile").map((el) => [el.dataset.tile, el.getBoundingClientRect()]));
  if (from) before.set(from.id, from.rect);
  change();
  save();
  drawNow();
  if (calm()) return;
  for (const el of $$<HTMLElement>(".side .tile")) {
    const was = before.get(el.dataset.tile!),
      now = el.getBoundingClientRect();
    if (!was || (Math.abs(was.left - now.left) < 1 && Math.abs(was.top - now.top) < 1)) continue;
    el.animate([{ transform: `translate(${was.left - now.left}px, ${was.top - now.top}px)` }, { transform: "none" }], { duration: 260, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
  }
}
function snapshot() {
  const was = copyOf(ws),
    panels = [...ui.panels];
  return () =>
    relayout(() => {
      ws = was;
      ui.panels = panels;
    });
}
function setLayout(id: string) {
  const same = id === ws.active,
    undo = snapshot(),
    target = saved(id);
  relayout(() => {
    if (target) {
      const ids = target.layout.boxes.map((b) => b.id).filter(agent);
      if (!ids.length) return;
      if (!saved()) ws.before = [...ui.panels];
      ws.now = copyOf(target.layout);
      ui.panels = ids;
    } else {
      if (same) ws[id as "auto"] = fresh(id === "split");
      if (saved() && ws.before) ui.panels = ws.before.filter(agent);
      ws.before = ws.now = null;
    }
    ws.active = id;
  });
  if (same) toast(target ? "Back to " + target.name : "Layout reset", { icon: "layout-grid", undo });
}
const tabOf = (id: string) => $(`[data-act="layout"][data-v="${id}"]`);
function saveLayout() {
  if (!live().boxes.length) return toast("Open an agent first", { icon: "layout-grid" });
  if (ws.saved.length >= MAX_SAVED) return toast(`You can save ${MAX_SAVED} layouts. Right-click one to delete it.`, { icon: "layout-grid" });
  let n = 1;
  while (ws.saved.some((l) => l.name === "Layout " + n)) n++;
  const l = { id: "l" + Date.now(), name: "Layout " + n, layout: { ...copyOf(live()), custom: true } };
  if (!saved()) ws.before = [...ui.panels];
  ws.saved.push(l);
  ws.now = copyOf(l.layout);
  ws.active = l.id;
  save();
  drawNow();
  rename(l.id);
}
function rename(id: string) {
  const l = saved(id),
    tab = tabOf(id);
  const p = l && tab && popover(tab, `<form class="field ws-name"><input value="${esc(l.name)}" maxlength="24" aria-label="Layout name" spellcheck="false" autocomplete="off"></form>`, "center", "pop-name");
  if (!p) return;
  const input = $<HTMLInputElement>("input", p)!,
    was = l!.name;
  input.addEventListener("input", () => {
    l!.name = input.value.trim() || was;
    save();
    draw(() => $$(".ws-tabs .seg").forEach(placeThumb));
  });
  $("form", p)!.addEventListener("submit", () => closeLayers());
  input.focus({ preventScroll: true });
  input.select();
}
function layoutMenu(anchor: Anchor, id: string) {
  const l = saved(id);
  menu(anchor, [
    { icon: "pencil", label: "Rename", run: () => rename(id) },
    ws.active === id && { icon: "check", label: "Update to current layout", run: () => {
      l!.layout = { ...copyOf(live()), custom: true };
      save();
      toast("Updated " + l!.name);
    } },
    "-",
    { icon: "trash-2", label: "Delete layout", danger: true, run: () => {
      const undo = snapshot();
      if (ws.active === id) setLayout("auto");
      ws.saved = ws.saved.filter((x) => x.id !== id);
      save();
      draw();
      toast(l!.name + " deleted", { icon: "trash-2", undo });
    } },
  ]);
}
document.addEventListener("contextmenu", (e) => {
  const tab = (e.target as Element).closest?.<HTMLElement>('[data-ctx="layout"]');
  if (!tab) return;
  e.preventDefault();
  layoutMenu(at(e.clientX, e.clientY), tab.dataset.v!);
});
toolbarFor("workspace", () => {
  const tabs: [string, string, string?][] = [["auto", "<span>Auto</span>", 'data-tip="Fits everyone on screen. Click again to reset."'], ["split", "<span>Split</span>", 'data-tip="Two by two. Scroll for more."'], ...ws.saved.map((l): [string, string, string?] => [l.id, `<span>${esc(l.name)}</span>`, 'data-ctx="layout" data-tip="Click again to restore. Right-click for more."'])];
  const idle = idleOpenAgents().length;
  return `<div class="capsule glass ws-tabs">${seg("layout", "layout", tabs, ws.active, "seg--glass", "Layout")}<span class="cap-sep"></span><button class="ib" data-act="closeIdlePanels" data-tip="${idle ? `Close ${count(idle, "idle agent")}` : "No idle agents open"}" aria-label="Close idle agents"${idle ? "" : " disabled"}>${icon("circle-minus")}</button><button class="ib" data-act="saveLayout" data-tip="Save this layout" aria-label="Save this layout">${icon("save")}</button><button class="ib" data-act="addPanel" data-tip="Open another agent" aria-label="Open another agent">${icon("user-round-plus")}</button></div>`;
});
act({
  layout: (t) => setLayout(t.dataset.v!),
  saveLayout,
  openAgent: (t) => go("agent", t.dataset.id!),
  toggleWsClosed: () => {
    ws.closedOpen = !ws.closedOpen;
    save();
    draw();
  },
});

function commit() {
  live().custom = true;
  ui.panels = readingOrder(live().boxes);
  save();
  draw();
}
function follow(onMove: (e: PointerEvent) => void, onEnd: (done: boolean) => void) {
  const end = (done: boolean) => () => {
    removeEventListener("pointermove", onMove);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", cancel);
    onEnd(done);
  };
  const up = end(true),
    cancel = end(false);
  addEventListener("pointermove", onMove);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", cancel);
  return cancel;
}
function startResize(e: PointerEvent, grip: HTMLElement) {
  const l = live(),
    start = copyOf(l.boxes),
    size = canvasSize(),
    corner = grip.dataset.corner?.split("|"),
    edge = corner ? null : edges(start).get(grip.dataset.edge!);
  if (!corner && !edge) return;
  e.preventDefault();
  grip.focus?.({ preventScroll: true });
  const host = grip.closest(".side")!,
    from = { x: e.clientX - host.scrollLeft, y: e.clientY - host.scrollTop },
    axis = corner ? "both" : edge!.axis;
  grip.classList.add("dragging");
  document.body.classList.add("ws-resizing", "ws-resizing--" + axis);
  let moved = false;
  follow(
    (ev) => {
      const d = { x: (ev.clientX - host.scrollLeft - from.x) / size.w, y: (ev.clientY - host.scrollTop - from.y) / size.h };
      if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 2) return;
      moved = true;
      const boxes = copyOf(start);
      const push = (ax: Axis, id: string) => {
        const box = boxes.find((b) => b.id === id),
          found = box && edgeOf(boxes, box, ax, !!corner);
        if (found) moveEdge(found, found.at + d[ax], ax === "x" ? size.w : size.h, guides(boxes, found));
        return found;
      };
      if (corner) {
        const x = push("x", corner[0]!),
          y = push("y", corner[1]!);
        if (x) grip.style.setProperty("--x", endOf(x) as unknown as string);
        if (y) grip.style.setProperty("--y", endOf(y) as unknown as string);
      } else {
        const found = push(edge!.axis, edge!.before[0]!.id);
        if (found) grip.style.setProperty("--at", endOf(found) as unknown as string);
      }
      l.boxes = boxes;
      l.custom = true;
      drawBoxes();
    },
    () => {
      grip.classList.remove("dragging");
      document.body.classList.remove("ws-resizing", "ws-resizing--" + axis);
      if (moved) commit();
    },
  );
}
function nudge(grip: HTMLElement, step?: number) {
  const e = edges(live().boxes).get(grip.dataset.edge!),
    size = canvasSize();
  if (!e) return;
  moveEdge(e, step ? e.at + step : middle(e), e.axis === "x" ? size.w : size.h);
  drawBoxes();
  commit();
}
document.addEventListener("dblclick", (e) => {
  const grip = (e.target as Element).closest?.<HTMLElement>("[data-edge]");
  if (grip) nudge(grip);
});
document.addEventListener("keydown", (e) => {
  const grip = (e.target as Element).closest?.<HTMLElement>("[data-edge]");
  if (!grip || e.metaKey || e.ctrlKey || e.altKey) return;
  const x = grip.classList.contains("ws-gutter--x"),
    step = ({ [x ? "ArrowLeft" : "ArrowUp"]: -0.02, [x ? "ArrowRight" : "ArrowDown"]: 0.02 } as Record<string, number>)[e.key];
  if (!step && e.key !== "Enter") return;
  e.preventDefault();
  nudge(grip, step);
});

function aimAt(over: HTMLElement, x: number, y: number, id: string) {
  const r = over.getBoundingClientRect(),
    rx = (x - r.left) / r.width,
    lower = (y - r.top) / r.height >= 0.5 ? "split" : "replace";
  const want = rx < SIDE ? "left" : rx > 1 - SIDE ? "right" : lower;
  for (const zone of [want, lower, "replace"]) {
    const boxes = dropped(live().boxes, id, over.dataset.tile!, zone, canvasSize());
    if (boxes) return { zone, boxes };
  }
  return null;
}
let quietUntil = 0;
function startDrag(e: PointerEvent, head: Element) {
  const lifted = head.closest<HTMLElement>(".tile")!,
    host = head.closest(".side")!,
    { tile: id } = lifted.dataset as { tile: string },
    origin = lifted.getBoundingClientRect(),
    grab = { x: Math.min(e.clientX - origin.left, 180), y: e.clientY - origin.top };
  let chip: HTMLElement | null = null,
    mark: HTMLElement | null = null,
    drop: ReturnType<typeof aimAt> = null;
  const lift = () => {
    const a = agent(id)!;
    chip = element(`<div class="ws-chip">${avatar(a, "avatar--sm", { still: true })}<b>${esc(a.name)}</b></div>`);
    mark = element('<div class="ws-drop"><span></span></div>');
    document.body.append(mark, chip);
    document.body.classList.add("is-dragging-tile");
    lifted.classList.add("is-lifted");
  };
  const aim = (x: number, y: number) => {
    const over = document.elementFromPoint(x, y)?.closest?.<HTMLElement>(".side .tile");
    drop = over && over !== lifted ? aimAt(over, x, y, id) : null;
    mark!.classList.toggle("on", !!drop);
    if (!drop) return;
    const c = $(".ws-canvas")!.getBoundingClientRect(),
      box = drop.boxes.find((b) => b.id === id)!;
    const place = { left: c.left + box.x * c.width + GAP / 2, top: c.top + box.y * c.height + GAP / 2, width: box.w * c.width - GAP, height: box.h * c.height - GAP };
    for (const [k, v] of Object.entries(place)) mark!.style[k as "left"] = v + "px";
    mark!.firstElementChild!.textContent = MOVES[drop.zone]!;
  };
  const cancel = follow(
    (ev) => {
      if (!chip && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 5) return;
      if (!chip) lift();
      ev.preventDefault();
      chip!.style.transform = `translate(${ev.clientX - grab.x}px, ${ev.clientY - grab.y}px)`;
      const r = host.getBoundingClientRect();
      if (ev.clientY < r.top + 36) host.scrollTop -= 14;
      else if (ev.clientY > r.bottom - 36) host.scrollTop += 14;
      aim(ev.clientX, ev.clientY);
    },
    (done) => {
      document.removeEventListener("keydown", onKey, true);
      if (!chip) return;
      quietUntil = Date.now() + 250;
      document.body.classList.remove("is-dragging-tile");
      lifted.classList.remove("is-lifted");
      const rect = chip.getBoundingClientRect();
      chip.remove();
      mark!.remove();
      if (done && drop)
        relayout(() => {
          Object.assign(live(), { boxes: drop!.boxes, custom: true });
          ui.panels = readingOrder(drop!.boxes);
        }, { id, rect });
    },
  );
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || !chip) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    cancel();
  };
  document.addEventListener("keydown", onKey, true);
}
document.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  const grip = (e.target as Element).closest?.<HTMLElement>("[data-edge], [data-corner]");
  if (grip) return startResize(e, grip);
  const head = (e.target as Element).closest?.(".tile-head");
  if (head && !(e.target as Element).closest("button, a, input")) startDrag(e, head);
});
document.addEventListener("dblclick", (e) => {
  const head = (e.target as Element).closest?.<HTMLElement>(".tile-head");
  if (!head || (e.target as Element).closest("button, a, input")) return;
  const id = head.closest<HTMLElement>(".tile")?.dataset.tile;
  if (id) go("agent", id);
});
document.addEventListener("click", (e) => {
  if (Date.now() >= quietUntil || !(e.target as Element).closest?.(".tile-head")) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);
