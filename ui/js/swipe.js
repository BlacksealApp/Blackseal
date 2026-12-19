const LATCH = -92;
const SNAP_AT = -38;
const COMMIT = -155;
const LEAVE_MS = 210;
const WHEEL_REST_MS = 160;
const handlers = {};
export const onSwipe = (kind, fn) => (handlers[kind] = fn);
const places = new WeakMap();
const xOf = (wrap) => places.get(wrap) || 0;
let open = null,
  drag = null,
  wheel = null,
  quietUntil = 0;

function move(wrap, x, settle = false) {
  const row = wrap.querySelector(".inb-row, .note-row"),
    back = wrap.querySelector(".inb-swipe-bg");
  places.set(wrap, x);
  wrap.classList.toggle("is-settling", settle);
  wrap.classList.toggle("is-swiping", x < -1);
  wrap.classList.toggle("is-full", x <= COMMIT);
  wrap.classList.toggle("is-latched", settle && x === LATCH);
  wrap.style.setProperty("--swipe-x", Math.max(0, -x).toFixed(1) + "px");
  row.style.transition = settle ? "transform 260ms var(--spring-snappy)" : "none";
  row.style.transform = x ? `translateX(${x.toFixed(1)}px)` : "";
  const shown = x < -1 || (settle && back.style.opacity === "1");
  Object.assign(back.style, { visibility: shown ? "visible" : "hidden", opacity: shown ? "1" : "0", pointerEvents: x < -1 ? "auto" : "none" });
  if (!settle) return;
  setTimeout(() => {
    wrap.classList.remove("is-settling");
    if (!xOf(wrap)) Object.assign(back.style, { visibility: "hidden", opacity: "0" });
  }, 280);
}
function closeOpen(except) {
  if (!open || open === except) return;
  if (open.isConnected) move(open, 0, true);
  open = null;
}
function commit(wrap) {
  const { swipe: kind, id } = wrap.dataset,
    row = wrap.querySelector(".inb-row, .note-row");
  if (open === wrap) open = null;
  wrap.style.height = wrap.offsetHeight + "px";
  wrap.classList.add("is-committing");
  row.style.transition = "transform 180ms var(--ease-out)";
  row.style.transform = `translateX(${-Math.max(wrap.offsetWidth, 340)}px)`;
  requestAnimationFrame(() => {
    wrap.classList.add("is-collapsing");
    Object.assign(wrap.style, { height: "0px", marginBottom: "0px", opacity: "0" });
  });
  setTimeout(() => {
    wrap.classList.remove("is-committing", "is-collapsing", "is-swiping", "is-full", "is-latched");
    wrap.removeAttribute("style");
    row.removeAttribute("style");
    places.delete(wrap);
    handlers[kind]?.(id);
  }, LEAVE_MS);
}
function release(wrap, from, x, fast) {
  const opening = !(from <= SNAP_AT && x > from + 24);
  if (x <= COMMIT || fast) return commit(wrap);
  if (opening && x <= SNAP_AT) {
    open = wrap;
    return move(wrap, LATCH, true);
  }
  if (open === wrap) open = null;
  move(wrap, 0, true);
}
document.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || e.target.closest("[data-swipe-do]")) return;
  const wrap = e.target.closest(".inb-swipe-wrap");
  closeOpen(wrap);
  if (wrap) drag = { wrap, x: e.clientX, y: e.clientY, from: xOf(wrap), at: e.timeStamp, last: e.clientX, speed: 0, on: false };
});
document.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x,
    dy = e.clientY - drag.y;
  if (!drag.on) {
    if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
    if (Math.abs(dy) > Math.abs(dx)) return (drag = null);
    drag.on = true;
  }
  drag.speed = (e.clientX - drag.last) / Math.max(8, e.timeStamp - drag.at);
  drag.last = e.clientX;
  drag.at = e.timeStamp;
  const x = drag.from + dx;
  move(drag.wrap, x > 0 ? x * 0.18 : Math.max(x, -drag.wrap.offsetWidth));
});
function drop(e) {
  if (!drag) return;
  const { wrap, from, on, speed, at } = drag;
  drag = null;
  if (!on) return;
  quietUntil = performance.now() + 260;
  const x = xOf(wrap);
  release(wrap, from, x, e.timeStamp - at < 80 && speed < -1.15 && x <= LATCH);
}
document.addEventListener("pointerup", drop);
document.addEventListener("pointercancel", drop);
document.addEventListener(
  "wheel",
  (e) => {
    const wrap = e.target.closest?.(".inb-swipe-wrap");
    if (!wrap || wrap.classList.contains("is-committing")) return;
    if (wheel?.wrap !== wrap) {
      if (Math.abs(e.deltaX) < Math.abs(e.deltaY) || Math.abs(e.deltaX) < 1) return;
      closeOpen(wrap);
      wheel = { wrap, from: xOf(wrap) };
    }
    e.preventDefault();
    move(wrap, Math.min(0, Math.max(-wrap.offsetWidth, xOf(wrap) - e.deltaX * 1.2)));
    clearTimeout(wheel.timer);
    const held = wheel;
    wheel.timer = setTimeout(() => {
      if (wheel === held) wheel = null;
      if (wrap.isConnected) release(wrap, held.from, xOf(wrap), false);
    }, WHEEL_REST_MS);
  },
  { passive: false },
);
document.addEventListener(
  "click",
  (e) => {
    const button = e.target.closest?.("[data-swipe-do]");
    if (button) {
      e.stopPropagation();
      return commit(button.closest(".inb-swipe-wrap"));
    }
    const wrap = e.target.closest?.(".inb-swipe-wrap");
    if (wrap && (performance.now() < quietUntil || xOf(wrap))) {
      e.preventDefault();
      e.stopPropagation();
      if (performance.now() >= quietUntil) closeOpen();
    }
  },
  true,
);
export const swipeRow = ({ kind, id, icon, label, danger, body }) =>
  `<div class="inb-swipe-wrap${danger ? " is-arch-row" : ""}" data-own="style class" data-key="${kind}-${id}" data-swipe="${kind}" data-id="${id}"><div class="inb-swipe-bg" data-own="style"><button type="button" class="inb-swipe-act${danger ? " is-danger" : ""}" data-swipe-do tabindex="-1" aria-label="${label}">${icon}<span>${label}</span></button></div>${body}</div>`;
