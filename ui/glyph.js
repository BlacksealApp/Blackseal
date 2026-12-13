// Layered glyph shifts.
// Two layers of the same text share one grid cell. A soft edge runs through them in
// reading order: ahead of it the old letters thicken through heavier stacks of
// outline shapes and fade, behind it the new letters climb back out through lighter
// stacks. Letters stay faintly visible under their glyphs, so the layers read
// through each other. Glyphs are thin outlines in Blackseal's model colours, at the
// text's own size, never on a filled background. Letters keep their width, so
// nothing reflows.
//   glyph.sweep(el, text?)   shift el's text to `text` (default: the same text)
//   glyph.set(el, text)      set text without cutting off a shift to the same text
//   glyph.spinner(el)        three cells of shifting stacks beside a still label
//   glyph.field(host, opts)  background field that stays empty except when a sweep
//                            band crosses it; never under `avoid` elements
//   glyph.pulse()            run a sweep through every visible field now
// Everything respects Reduce Motion, pauses while the window is hidden, and always
// settles back to plain text.
(function () {
  // Nine levels, light to heavy, on a 24-unit grid. Heavier levels stack more
  // outlines (dot, ring, square, diamond), never a solid block.
  const ring = (r, w) =>
    `<circle cx="12" cy="12" r="${r}" fill="none" stroke="#fff" stroke-width="${w}"/>`;
  const dot = (r) => `<circle cx="12" cy="12" r="${r}"/>`;
  const frame = (h, w) =>
    `<rect x="${12 - h}" y="${12 - h}" width="${2 * h}" height="${2 * h}" fill="none" stroke="#fff" stroke-width="${w}"/>`;
  const gem = (h, w) =>
    `<path d="M12 ${12 - h} ${12 + h} 12 12 ${12 + h} ${12 - h} 12Z" fill="none" stroke="#fff" stroke-width="${w}"/>`;
  const LEVELS = [
    "",
    dot(1.8),
    ring(3.2, 1.7),
    ring(3.2, 1.7) + dot(1.3),
    frame(6, 1.8),
    frame(6, 1.8) + ring(2.6, 1.6),
    frame(6, 1.8) + gem(3.4, 1.6),
    gem(10, 1.8) + frame(5, 1.7) + dot(1.5),
    gem(10, 1.8) + frame(5, 1.7) + ring(2.4, 1.5),
    ring(10.6, 1.5) + gem(9.4, 1.6) + frame(5, 1.6) + dot(1.7),
  ];
  const svg = (inner) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#fff">${inner}</svg>`;
  const URLS = LEVELS.map(
    (s) => `url("data:image/svg+xml,${encodeURIComponent(svg(s))}")`,
  );
  // Blackseal's model colours, so glyphs share the agents' palette.
  const TOKENS = ["--model-1", "--model-2", "--model-3", "--model-4"];
  const COLORS = TOKENS.map((t) => `var(${t})`);
  const DUR = 2400; // ms per shift, slower than the reference so it reads as a shift
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const still = () =>
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const running = new WeakMap();

  // ---------- Text shifts ----------
  function layer(text, off) {
    const q = document.createElement("span");
    q.className = "q";
    q.setAttribute("aria-hidden", "true");
    text.split(/(\s+)/).forEach((part) => {
      if (!part) return;
      if (/^\s+$/.test(part)) return q.append(part);
      const w = document.createElement("span");
      w.className = "w";
      for (const ch of part) {
        const c = document.createElement("span");
        c.className = off ? "c off" : "c";
        c.textContent = ch;
        w.append(c);
      }
      q.append(w);
    });
    return q;
  }
  function paint(c, level) {
    c.classList.remove("off");
    const fresh = !c.classList.contains("g");
    c.classList.add("g");
    if (fresh || Math.random() < 0.3) c.style.setProperty("--gc", pick(COLORS));
    if (c.dataset.l !== String(level)) {
      c.dataset.l = level;
      c.style.setProperty("--gm", URLS[level]);
    }
  }
  function finish(el, text, label) {
    const r = running.get(el);
    if (r) {
      cancelAnimationFrame(r.frame);
      clearTimeout(r.safety);
    }
    running.delete(el);
    el.textContent = text;
    if (label === null) el.removeAttribute("aria-label");
    else el.setAttribute("aria-label", label);
  }
  function measure(holder, q) {
    const r = holder.getBoundingClientRect(),
      lh = parseFloat(getComputedStyle(holder).lineHeight) || r.height || 1;
    return [...q.querySelectorAll(".c")].map((c) => {
      const cr = c.getBoundingClientRect();
      return {
        c,
        p:
          Math.round((cr.top - r.top) / lh) * r.width +
          (cr.left - r.left + cr.width / 2),
      };
    });
  }
  function sweep(el, text) {
    if (!el) return;
    const now = running.get(el);
    if (now && (text === undefined || now.text === text)) return; // let it finish
    const from = now?.text ?? el.textContent;
    text ??= from;
    if (now) finish(el, from, now.label);
    if (still() || document.hidden || !el.isConnected || !el.offsetParent) {
      el.textContent = text;
      return;
    }
    const label = el.getAttribute("aria-label");
    const holder = document.createElement("span");
    holder.className = "glyph-text";
    const a = layer(from, false),
      b = layer(text, true);
    holder.append(a, b);
    el.setAttribute("aria-label", label ?? text.trim());
    el.replaceChildren(holder);
    const olds = measure(holder, a),
      news = measure(holder, b);
    const r = holder.getBoundingClientRect(),
      lh = parseFloat(getComputedStyle(holder).lineHeight) || r.height || 1,
      size = parseFloat(getComputedStyle(holder).fontSize) || 14;
    const total = Math.max(1, Math.round(r.height / lh)) * r.width;
    // The edge is about a dozen letters wide on body text and scales with the type.
    const BAND = Math.max(160, size * 4.2),
      HALF = BAND / 2;
    const start = performance.now();
    const job = { text, label, frame: 0 };
    running.set(el, job);
    // A covered window gets no frames; settle anyway rather than freeze mid-shift.
    job.safety = setTimeout(() => {
      if (running.get(el) === job) finish(el, text, label);
    }, DUR + 600);
    const step = (t) => {
      if (running.get(el) !== job) return;
      if (document.hidden || !el.isConnected) return finish(el, text, label);
      const f = Math.min(1, (t - start) / DUR) * (total + BAND);
      for (const o of olds) {
        const d = f - o.p;
        if (d < 0) continue;
        if (d < HALF) paint(o.c, Math.min(9, 5 + Math.floor((d / HALF) * 5)));
        else o.c.classList.add("off");
      }
      for (const n of news) {
        const d = f - n.p;
        if (d > BAND) n.c.classList.remove("off", "g");
        else if (d > HALF)
          paint(n.c, Math.max(1, 9 - Math.floor(((d - HALF) / HALF) * 9)));
      }
      if (f >= total + BAND) return finish(el, text, label);
      job.frame = requestAnimationFrame(step);
    };
    job.frame = requestAnimationFrame(step);
  }
  function set(el, text) {
    if (!el) return;
    const r = running.get(el);
    if (r) {
      if (r.text !== text) finish(el, text, r.label);
      return;
    }
    if (el.textContent !== text) el.textContent = text;
  }

  // ---------- Working indicator ----------
  // Three fixed-width cells; the label beside them never moves.
  function spinner(el) {
    if (!el) return () => {};
    el.classList.add("glyph-cells");
    el.setAttribute("aria-hidden", "true");
    const cs = [0, 1, 2].map((k) => {
      const c = document.createElement("span");
      c.style.setProperty("--gc", COLORS[k % COLORS.length]);
      return c;
    });
    el.replaceChildren(...cs);
    const show = (c, level) => {
      if (c.dataset.l === String(level)) return;
      c.dataset.l = level;
      c.style.setProperty("--gm", URLS[level]);
    };
    if (still()) {
      cs.forEach((c, k) => show(c, [3, 6, 9][k]));
      return () => {};
    }
    let phase = 0,
      id = 0;
    const tick = () => {
      if (!document.hidden && el.offsetParent) {
        phase++;
        cs.forEach((c, k) => {
          const v = (Math.sin((phase - k * 2.4) / 3) + 1) / 2;
          show(c, Math.max(1, Math.round(v * 9)));
          if (Math.random() < 0.06) c.style.setProperty("--gc", pick(COLORS));
        });
      }
      id = setTimeout(tick, 130);
    };
    tick();
    return () => clearTimeout(id);
  }

  // ---------- Background fields ----------
  // A canvas grid behind an empty surface. Sprites are the same outline stacks,
  // tinted once per colour.
  const sprites = { ready: null, map: new Map(), imgs: [] };
  function loadSprites() {
    sprites.ready ??= Promise.all(
      LEVELS.map((s, n) => {
        if (!n) return null;
        const img = new Image();
        img.src = "data:image/svg+xml," + encodeURIComponent(svg(s));
        return img.decode().then(() => img);
      }),
    ).then((imgs) => (sprites.imgs = imgs));
    return sprites.ready;
  }
  function sprite(level, color, px) {
    const key = level + color + px;
    let c = sprites.map.get(key);
    if (c) return c;
    c = document.createElement("canvas");
    c.width = c.height = px;
    const g = c.getContext("2d");
    g.drawImage(sprites.imgs[level], 0, 0, px, px);
    g.globalCompositeOperation = "source-in";
    g.fillStyle = color;
    g.fillRect(0, 0, px, px);
    sprites.map.set(key, c);
    return c;
  }
  const token = (name) =>
    getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const fields = new Set();
  let loop = 0,
    last = 0;
  function frameAll(t) {
    loop = 0;
    if (!fields.size) return;
    if (t - last > 70 && !document.hidden) {
      last = t;
      for (const f of fields) f.step(t);
    }
    loop = requestAnimationFrame(frameAll);
  }
  function wake() {
    if (!loop && fields.size) loop = requestAnimationFrame(frameAll);
  }
  document.addEventListener("visibilitychange", wake);

  function field(host, opts = {}) {
    if (!host || still()) return () => {};
    const CELL = opts.cell || 26; // css px per cell
    const canvas = document.createElement("canvas");
    canvas.className = "glyph-field";
    canvas.setAttribute("aria-hidden", "true");
    host.prepend(canvas);
    const g = canvas.getContext("2d");
    let W = 0,
      H = 0,
      cols = 0,
      dpr = 1,
      cells = [],
      colors = [],
      sweepFrom = -1,
      sweepAt = performance.now() + 1500 + Math.random() * 3000;
    const tint = new Map(); // cell -> colour for the current sweep
    function layout() {
      dpr = window.devicePixelRatio || 1;
      W = host.clientWidth;
      H = host.clientHeight;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      cols = Math.ceil(W / CELL);
      const rows = Math.ceil(H / CELL);
      // Cells under content (the `avoid` elements, padded) never light up. Only
      // every other cell is used, so the band reads as a lattice, not a wall.
      const hr = host.getBoundingClientRect(),
        pad = opts.pad ?? 28;
      const keep = [
        ...host.querySelectorAll(opts.avoid || ":scope > :not(canvas)"),
      ]
        .filter((e) => e !== canvas && e.getClientRects().length)
        .map((e) => {
          const r = e.getBoundingClientRect();
          return [
            r.left - hr.left - pad,
            r.top - hr.top - pad,
            r.right - hr.left + pad,
            r.bottom - hr.top + pad,
          ];
        });
      cells = [];
      for (let y = 0; y < rows; y++)
        for (let x = 0; x < cols; x++) {
          if ((x + y) % 2) continue;
          const cx = x * CELL + CELL / 2,
            cy = y * CELL + CELL / 2;
          if (
            !keep.some(([l, t, r, b]) => cx > l && cx < r && cy > t && cy < b)
          )
            cells.push(y * cols + x);
        }
      colors = TOKENS.map(token);
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, canvas.width, canvas.height);
    }
    const ro = new ResizeObserver(layout);
    ro.observe(host);
    for (const e of opts.avoid ? host.querySelectorAll(opts.avoid) : [])
      ro.observe(e);
    function start(t) {
      sweepFrom = t;
      tint.clear();
    }
    // The band is a few cells wide: light at its front, heaviest in the middle,
    // light again at its tail, the same shape as the text shift.
    const BAND = opts.band ?? 7;
    // Each field leans its sweep a little differently, so neighbours never match.
    const lean = 0.35 + Math.random() * 0.6;
    const self = {
      pulse: start,
      step(t) {
        if (!host.isConnected) return stop();
        if (!host.offsetParent || !W || !cells.length) return;
        if (t >= sweepAt && sweepFrom < 0) start(t);
        if (sweepFrom >= 0 && t - sweepFrom > DUR * 4) {
          sweepFrom = -1; // a sweep that ran while this field was out of sight
          sweepAt = t + (opts.every ?? 12000) + Math.random() * 6000;
        }
        if (sweepFrom < 0) return;
        const span = cols + Math.ceil(H / CELL) * lean,
          edge = ((t - sweepFrom) / (DUR * 1.6)) * (span + BAND);
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, W, H);
        g.globalAlpha = opts.alpha ?? 0.85;
        const px = Math.round(CELL * 0.7 * dpr),
          size = px / dpr,
          half = BAND / 2;
        for (const i of cells) {
          const x = i % cols,
            y = (i / cols) | 0,
            d = edge - (x + y * lean);
          if (d <= 0 || d >= BAND) continue;
          const level = Math.max(
            1,
            Math.round(
              d < half ? 1 + (d / half) * 8 : 9 - ((d - half) / half) * 8,
            ),
          );
          if (!tint.has(i) || Math.random() < 0.04) tint.set(i, pick(colors));
          g.drawImage(
            sprite(level, tint.get(i), px),
            x * CELL + (CELL - size) / 2,
            y * CELL + (CELL - size) / 2,
            size,
            size,
          );
        }
        if (edge > span + BAND) {
          g.clearRect(0, 0, W, H);
          sweepFrom = -1;
          sweepAt = t + (opts.every ?? 12000) + Math.random() * 6000;
        }
      },
    };
    function stop() {
      fields.delete(self);
      ro.disconnect();
      canvas.remove();
    }
    loadSprites().then(() => {
      if (!host.isConnected) return canvas.remove();
      layout();
      fields.add(self);
      wake();
    });
    return stop;
  }
  // Visible fields sweep one after another rather than in lockstep.
  function pulse() {
    const t = performance.now();
    let k = 0;
    for (const f of fields) f.pulse(t + k++ * 450);
  }

  window.glyph = { sweep, set, spinner, field, pulse };
})();
