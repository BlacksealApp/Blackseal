interface Glide {
  x: number;
  y: number;
  tx: number;
  ty: number;
  gx: boolean;
  gy: boolean;
  raf: number;
  last: number;
}

const LINE_PX = 32;
const SPEED = 14;
const EPS = 0.5;
const SMOOTH_HOLD_MS = 250;
const SCROLL_NAV_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", " "]);
const states = new WeakMap<HTMLElement, Glide>();
const activeGlides = new Set<HTMLElement>();
let lastSmoothAt = 0;

export const reducedMotion = () =>
  document.documentElement.dataset.motion === "reduce" ||
  (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);

export function isSteppedWheel(e: WheelEvent): boolean {
  if (e.deltaMode !== 0) return true;
  if (e.deltaX !== 0 && e.deltaY !== 0) {
    lastSmoothAt = performance.now();
    return false;
  }
  const a = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? Math.abs(e.deltaY) : Math.abs(e.deltaX);
  const notch = a >= 50 && Number.isInteger(a) && (a % 100 === 0 || a % 120 === 0 || a % 40 === 0 || a === 50 || a === 53 || a === 60);
  if (!notch) {
    lastSmoothAt = performance.now();
    return false;
  }
  if (lastSmoothAt && performance.now() - lastSmoothAt < SMOOTH_HOLD_MS) {
    lastSmoothAt = performance.now();
    return false;
  }
  return true;
}

export function normalizeDelta(raw: number, mode: number, page: number): number {
  if (mode === 1) return raw * LINE_PX;
  if (mode === 2) return raw * page * 0.85;
  return raw;
}

function canScroll(value: string): boolean {
  return value === "auto" || value === "scroll" || value === "overlay";
}

function findScroller(start: Element | null, dx: number, dy: number): { el: HTMLElement; axis: "x" | "y" } | null {
  let node: Element | null = start;
  const preferX = Math.abs(dx) > Math.abs(dy);
  while (node && node instanceof HTMLElement) {
    const cs = getComputedStyle(node);
    const maxY = node.scrollHeight - node.clientHeight;
    const maxX = node.scrollWidth - node.clientWidth;
    const hasY = maxY > 1 && canScroll(cs.overflowY);
    const hasX = maxX > 1 && canScroll(cs.overflowX);
    if (preferX && hasX) {
      if ((dx < 0 && node.scrollLeft > 0) || (dx > 0 && node.scrollLeft < maxX - 0.5)) {
        return { el: node, axis: "x" };
      }
    } else if (!preferX && hasY) {
      if ((dy < 0 && node.scrollTop > 0) || (dy > 0 && node.scrollTop < maxY - 0.5)) {
        return { el: node, axis: "y" };
      }
    }
    node = node.parentElement;
  }
  return null;
}

export function glideBy(el: HTMLElement, dx: number, dy: number): void {
  const maxX = Math.max(0, el.scrollWidth - el.clientWidth);
  const maxY = Math.max(0, el.scrollHeight - el.clientHeight);
  let state = states.get(el);
  if (!state) {
    state = { x: el.scrollLeft, y: el.scrollTop, tx: el.scrollLeft, ty: el.scrollTop, gx: false, gy: false, raf: 0, last: 0 };
    states.set(el, state);
  } else if (!state.raf) {
    state.x = state.tx = el.scrollLeft;
    state.y = state.ty = el.scrollTop;
    state.gx = false;
    state.gy = false;
  }
  if (dx !== 0) {
    if (!state.gx) state.x = state.tx = el.scrollLeft;
    state.tx = Math.max(0, Math.min(maxX, state.tx + dx));
    state.gx = true;
  }
  if (dy !== 0) {
    if (!state.gy) state.y = state.ty = el.scrollTop;
    state.ty = Math.max(0, Math.min(maxY, state.ty + dy));
    state.gy = true;
  }
  const remX0 = state.gx ? Math.abs(state.tx - state.x) : 0;
  const remY0 = state.gy ? Math.abs(state.ty - state.y) : 0;
  if (remX0 < EPS && remY0 < EPS) {
    state.gx = false;
    state.gy = false;
    return;
  }
  if (state.raf) return;
  activeGlides.add(el);
  state.last = performance.now();
  const stop = () => {
    state!.raf = 0;
    state!.gx = false;
    state!.gy = false;
    activeGlides.delete(el);
  };
  const step = (now: number) => {
    if (!el.isConnected) {
      stop();
      return;
    }
    const dt = Math.min(0.05, Math.max(0.001, (now - state!.last) / 1000));
    state!.last = now;
    const k = 1 - Math.exp(-SPEED * dt);
    const liveMaxX = Math.max(0, el.scrollWidth - el.clientWidth);
    const liveMaxY = Math.max(0, el.scrollHeight - el.clientHeight);
    let moving = false;
    if (state!.gx) {
      state!.tx = Math.max(0, Math.min(liveMaxX, state!.tx));
      const remX = state!.tx - state!.x;
      if (Math.abs(remX) < EPS) {
        el.scrollLeft = state!.tx;
        state!.x = state!.tx;
        state!.gx = false;
      } else {
        state!.x += remX * k;
        el.scrollLeft = state!.x;
        moving = true;
      }
    }
    if (state!.gy) {
      state!.ty = Math.max(0, Math.min(liveMaxY, state!.ty));
      const remY = state!.ty - state!.y;
      if (Math.abs(remY) < EPS) {
        el.scrollTop = state!.ty;
        state!.y = state!.ty;
        state!.gy = false;
      } else {
        state!.y += remY * k;
        el.scrollTop = state!.y;
        moving = true;
      }
    }
    if (!moving) {
      stop();
      return;
    }
    state!.raf = requestAnimationFrame(step);
  };
  state.raf = requestAnimationFrame(step);
}

export function cancelGlidesFrom(start: Element | null): void {
  let node = start;
  while (node && node instanceof HTMLElement) {
    const state = states.get(node);
    if (state?.raf) {
      cancelAnimationFrame(state.raf);
      state.raf = 0;
      state.gx = false;
      state.gy = false;
      state.x = state.tx = node.scrollLeft;
      state.y = state.ty = node.scrollTop;
      activeGlides.delete(node);
    }
    node = node.parentElement;
  }
}

function cancelAllGlides(): void {
  for (const el of activeGlides) {
    const state = states.get(el);
    if (state?.raf) {
      cancelAnimationFrame(state.raf);
      state.raf = 0;
      state.gx = false;
      state.gy = false;
      state.x = state.tx = el.scrollLeft;
      state.y = state.ty = el.scrollTop;
    }
  }
  activeGlides.clear();
}

export function syncRosterFade(el: HTMLElement | null): void {
  if (!el) return;
  const max = el.scrollWidth - el.clientWidth;
  if (max <= 1) {
    delete el.dataset.fade;
    return;
  }
  const left = el.scrollLeft > 1;
  const right = el.scrollLeft < max - 1;
  el.dataset.fade = left && right ? "both" : left ? "left" : right ? "right" : "";
}

export function attachSmoothWheel(): void {
  document.addEventListener(
    "scroll",
    (e) => {
      const target = e.target as Element | null;
      if (target?.classList?.contains("hm-roster")) syncRosterFade(target as HTMLElement);
    },
    { passive: true, capture: true },
  );
  window.addEventListener(
    "resize",
    () => {
      for (const el of document.querySelectorAll<HTMLElement>(".hm-roster")) syncRosterFade(el);
    },
    { passive: true },
  );
  document.addEventListener(
    "wheel",
    (e) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const origin = e.target as Element | null;
      if (!origin || origin.closest(".xterm")) return;
      const stepped = isSteppedWheel(e);
      if (!stepped) cancelGlidesFrom(origin);
      const roster = origin.closest<HTMLElement>(".hm-roster");
      if (roster && roster.scrollWidth > roster.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        const dy = normalizeDelta(e.deltaY, e.deltaMode, roster.clientWidth);
        e.preventDefault();
        if (!reducedMotion() && stepped) glideBy(roster, dy, 0);
        else roster.scrollLeft += dy;
        return;
      }
      if (reducedMotion() || !stepped) return;
      const dx = normalizeDelta(e.deltaX, e.deltaMode, window.innerWidth);
      const dy = normalizeDelta(e.deltaY, e.deltaMode, window.innerHeight);
      if (!dx && !dy) return;
      const found = findScroller(origin, dx, dy);
      if (!found) return;
      const { el, axis } = found;
      const adx = axis === "x" ? normalizeDelta(e.deltaX, e.deltaMode, el.clientWidth) : 0;
      const ady = axis === "y" ? normalizeDelta(e.deltaY, e.deltaMode, el.clientHeight) : 0;
      if (!adx && !ady) return;
      e.preventDefault();
      glideBy(el, adx, ady);
    },
    { passive: false },
  );
  document.addEventListener("pointerdown", (e) => cancelGlidesFrom(e.target as Element | null), { passive: true, capture: true });
  document.addEventListener(
    "keydown",
    (e) => {
      if (!activeGlides.size || !SCROLL_NAV_KEYS.has(e.key)) return;
      const target = e.target as Element | null;
      if (target?.closest("input, textarea, [contenteditable], .xterm")) return;
      cancelAllGlides();
    },
    { passive: true, capture: true },
  );
}
