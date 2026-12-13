// Blackseal glyph system ("circuit glyphs"). Full write-up: design/glyph-how-2.md.
//
// A sweep turns a piece of text into glyphs and back. The text is laid on a square cell grid.
// Cells the letters fill become whole glyphs: small squares built from marks on a 3x3 lattice
// (dot grids, rows, hatching, crosses, rings, frames…). Each cell changes on its own beat,
// adding, dropping or swapping one mark at a time. Circuit traces grow along the grid lines
// out of the letters and end in terminals. Then every cell fills back up and is the letter again.
//
// Everything is vector: the resting text stays real text, the cells in glyph form are cut out of
// it with a CSS clip-path, and glyphs and traces are SVG paths, so it is sharp at any zoom.
// Every sweep draws a fresh random seed, so no two sweeps look the same.
//
//   glyph.sweep(el, text?)  set el's text (optional) and sweep it
//   glyph.set(el, text)     set text quietly
//   glyph.spinner(el)       one glyph cell that keeps changing; returns stop()
//
// Respects Reduce Motion, skips hidden windows and elements, never changes layout, and always
// settles back to the plain text.
(function () {
  const NS = "http://www.w3.org/2000/svg";
  const DUR = 1800; // ms per sweep
  const NAVY = "color-mix(in srgb, var(--seal-1), var(--text) 24%)";
  const still = () =>
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  // ---------- randomness ----------
  // hash(seed, …ints) → [0, 1). Fixed within a sweep, different for every seed.
  function hash(...n) {
    let h = 0x9e3779b9;
    for (const v of n) {
      h = Math.imul(h ^ (v | 0), 0x85ebca6b);
      h = (h ^ (h >>> 13)) >>> 0;
      h = Math.imul(h, 0xc2b2ae35);
      h ^= h >>> 16;
    }
    return (h >>> 0) / 4294967296;
  }
  // smooth value noise, for the drifting tone field
  function noise(seed, x, y) {
    const xi = Math.floor(x),
      yi = Math.floor(y),
      xf = x - xi,
      yf = y - yi;
    const s = (t) => t * t * (3 - 2 * t);
    const a = hash(seed, xi, yi),
      b = hash(seed, xi + 1, yi),
      c = hash(seed, xi, yi + 1),
      d = hash(seed, xi + 1, yi + 1);
    return (
      a + (b - a) * s(xf) + (c - a) * s(yf) + (a - b - c + d) * s(xf) * s(yf)
    );
  }
  const clamp = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
  const f = (n) => +n.toFixed(2);

  // ---------- marks on a 3x3 lattice ----------
  // C is the cell size. Lattice points sit at 0, 0.5 and 1 of the inner square.
  function cellGeom(C) {
    const P = C * 0.15,
      IN = C - 2 * P;
    return { C, P, IN, L: (k) => P + (IN * k) / 2 };
  }
  const line = (x1, y1, x2, y2) => `M${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}`;
  const circle = (cx, cy, r) =>
    `M${f(cx - r)} ${f(cy)}a${f(r)} ${f(r)} 0 1 0 ${f(2 * r)} 0a${f(r)} ${f(r)} 0 1 0 ${f(-2 * r)} 0Z`;
  const box = (x, y, w, h) => `M${f(x)} ${f(y)}h${f(w)}v${f(h)}h${f(-w)}Z`;
  const lat = (g, x, y, a, b, c, d) =>
    line(x + g.L(a), y + g.L(b), x + g.L(c), y + g.L(d));
  // [kind, draw(geometry, x, y) → path data]
  const MARKS = [
    // 3x3 dots
    [
      "fill",
      (g, x, y) => {
        let s = "";
        for (let a = 0; a < 3; a++)
          for (let b = 0; b < 3; b++)
            s += circle(x + g.L(a), y + g.L(b), g.C * 0.1);
        return s;
      },
    ],
    // corner dots
    [
      "fill",
      (g, x, y) =>
        [
          [0, 0],
          [2, 0],
          [0, 2],
          [2, 2],
        ]
          .map(([a, b]) => circle(x + g.L(a), y + g.L(b), g.C * 0.11))
          .join(""),
    ],
    // rows
    [
      "stroke",
      (g, x, y) => [0, 1, 2].map((b) => lat(g, x, y, 0, b, 2, b)).join(""),
    ],
    // columns
    [
      "stroke",
      (g, x, y) => [0, 1, 2].map((a) => lat(g, x, y, a, 0, a, 2)).join(""),
    ],
    // diagonal hatch
    [
      "stroke",
      (g, x, y) =>
        lat(g, x, y, 0, 2, 2, 0) +
        lat(g, x, y, 0, 1, 1, 0) +
        lat(g, x, y, 1, 2, 2, 1),
    ],
    // cross
    [
      "stroke",
      (g, x, y) => lat(g, x, y, 0, 0, 2, 2) + lat(g, x, y, 2, 0, 0, 2),
    ],
    // plus
    [
      "stroke",
      (g, x, y) => lat(g, x, y, 1, 0, 1, 2) + lat(g, x, y, 0, 1, 2, 1),
    ],
    // frame
    ["stroke", (g, x, y) => box(x + g.P, y + g.P, g.IN, g.IN)],
    // ring
    ["stroke", (g, x, y) => circle(x + g.L(1), y + g.L(1), g.IN / 2)],
    // centre disc
    ["fill", (g, x, y) => circle(x + g.L(1), y + g.L(1), g.C * 0.2)],
    // asterisk
    [
      "stroke",
      (g, x, y) =>
        lat(g, x, y, 1, 0, 1, 2) +
        lat(g, x, y, 0, 1, 2, 1) +
        lat(g, x, y, 0, 0, 2, 2) +
        lat(g, x, y, 2, 0, 0, 2),
    ],
    // inner block
    ["fill", (g, x, y) => box(x + g.L(0.5), y + g.L(0.5), g.IN / 2, g.IN / 2)],
  ];
  const solid = (g, x, y) => {
    const e = g.C * 0.04;
    return box(x + g.P - e, y + g.P - e, g.IN + 2 * e, g.IN + 2 * e);
  };

  // The k marks a cell shows at time t. Each cell has its own beat, and slot s only
  // turns on some beats, so usually one mark changes at a time.
  function marksFor(seed, i, j, k, t) {
    const beat = 110 + hash(seed, i, j, 1) * 140;
    const n = Math.floor((t + hash(seed, i, j, 2) * beat) / beat);
    const out = [];
    for (let s = 0; s < k; s++) {
      const turn = Math.floor((n + s * 1.7) / (1 + (s % 3)));
      let m = Math.floor(
        hash(seed, i * 7 + s, j * 3 + turn, s + 4) * MARKS.length,
      );
      while (out.includes(m)) m = (m + 1) % MARKS.length;
      out.push(m);
    }
    return out;
  }

  // ---------- trace terminals: [kind, path data] ----------
  const TERMS = [
    (x, y, r) => ["fill", circle(x, y, r * 0.55)], // dot
    (x, y, r) => [
      "stroke",
      circle(x, y, r * 0.7) +
        line(x - r * 1.15, y, x + r * 1.15, y) +
        line(x, y - r * 1.15, x, y + r * 1.15),
    ], // ringed crosshair
    (x, y, r) => [
      "stroke",
      [0, 1, 2, 3]
        .map((q) => {
          const a = (q / 4) * Math.PI;
          return line(
            x - r * Math.cos(a),
            y - r * Math.sin(a),
            x + r * Math.cos(a),
            y + r * Math.sin(a),
          );
        })
        .join(""),
    ], // asterisk
    (x, y, r) => [
      "fill",
      `M${f(x)} ${f(y - r * 0.9)}L${f(x + r * 0.9)} ${f(y)}L${f(x)} ${f(y + r * 0.9)}L${f(x - r * 0.9)} ${f(y)}Z`,
    ], // diamond
  ];

  // ---------- measuring text into a cell grid ----------
  // Draws the element's own characters (same font, same positions) into an offscreen
  // canvas to find which cells are letter. Nothing raster is ever shown.
  function measure(el) {
    const cs = getComputedStyle(el);
    const fs = parseFloat(cs.fontSize) || 16;
    const C = Math.max(3, fs / 10);
    const at = el.getBoundingClientRect();
    const chars = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node; (node = walk.nextNode());) {
      for (let k = 0; k < node.data.length; k++) {
        if (!node.data[k].trim()) continue;
        range.setStart(node, k);
        range.setEnd(node, k + 1);
        const r = range.getClientRects()[0];
        if (r && r.width) chars.push({ ch: node.data[k], r });
      }
    }
    if (!chars.length) return null;
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (const { r } of chars) {
      x0 = Math.min(x0, r.left);
      y0 = Math.min(y0, r.top);
      x1 = Math.max(x1, r.right);
      y1 = Math.max(y1, r.bottom);
    }
    // The grid is anchored to the element box so the clip lines up exactly.
    const gx = Math.floor((x0 - at.left) / C) * C,
      gy = Math.floor((y0 - at.top) / C) * C;
    const cols = Math.ceil((x1 - at.left - gx) / C),
      rows = Math.ceil((y1 - at.top - gy) / C);
    const k = Math.max(2, 10 / C); // samples per CSS px
    const cv = document.createElement("canvas");
    cv.width = Math.ceil(cols * C * k);
    cv.height = Math.ceil(rows * C * k);
    const q = cv.getContext("2d", { willReadFrequently: true });
    q.scale(k, k);
    q.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    for (const { ch, r } of chars) {
      const asc = q.measureText(ch).fontBoundingBoxAscent ?? fs * 0.8;
      q.fillText(ch, r.left - at.left - gx, r.top - at.top - gy + asc);
    }
    const d = q.getImageData(0, 0, cv.width, cv.height).data;
    const cover = new Float32Array(cols * rows);
    const step = Math.max(1, Math.floor((C * k) / 6));
    for (let j = 0; j < rows; j++)
      for (let i = 0; i < cols; i++) {
        let s = 0,
          n = 0;
        for (
          let y = Math.floor(j * C * k);
          y < (j + 1) * C * k && y < cv.height;
          y += step
        )
          for (
            let x = Math.floor(i * C * k);
            x < (i + 1) * C * k && x < cv.width;
            x += step
          ) {
            s += d[(y * cv.width + x) * 4 + 3];
            n++;
          }
        cover[j * cols + i] = n ? s / (n * 255) : 0;
      }
    return { C, gx, gy, cols, rows, cover, color: cs.color };
  }

  // ---------- circuit traces: right-angle walks on the grid lines ----------
  function buildTraces(seed, m) {
    const { cols, rows, cover } = m;
    const lit = (i, j) =>
      i >= 0 && j >= 0 && i < cols && j < rows && cover[j * cols + i] > 0.3;
    const starts = [];
    for (let j = 1; j < rows; j++)
      for (let i = 1; i < cols; i++)
        if (lit(i, j) && lit(i - 1, j - 1)) starts.push([i, j]);
    if (!starts.length) return [];
    const count = Math.max(2, Math.min(7, Math.round(starts.length / 45)));
    let r = 0;
    const rnd = () => hash(seed, 900, r++);
    const out = [];
    for (let t = 0; t < count; t++) {
      const [i0, j0] = starts[Math.floor(rnd() * starts.length)];
      const pts = [[i0, j0]];
      let i = i0,
        j = j0,
        dir = Math.floor(rnd() * 4);
      const steps = 6 + Math.floor(rnd() * Math.min(28, 6 + cols * 0.4));
      for (let s = 0; s < steps; s++) {
        if (rnd() < 0.25) dir = (dir + (rnd() < 0.5 ? 1 : 3)) % 4;
        const [di, dj] = [
          [1, 0],
          [0, 1],
          [-1, 0],
          [0, -1],
        ][dir];
        // traces may wander a little past the text, never far
        if (
          i + di < -2 ||
          i + di > cols + 2 ||
          j + dj < -3 ||
          j + dj > rows + 3
        ) {
          dir = (dir + 2) % 4;
          continue;
        }
        i += di;
        j += dj;
        pts.push([i, j]);
      }
      out.push({
        pts,
        start: (i0 / cols) * 0.4 + rnd() * 0.08,
        speed: 0.9 + rnd() * 0.6,
        a: Math.floor(rnd() * TERMS.length),
        b: Math.floor(rnd() * TERMS.length),
      });
    }
    return out;
  }

  // ---------- a sweep ----------
  const running = new Map(); // element → stop()

  function sweep(el, text) {
    if (!el) return;
    running.get(el)?.();
    if (text != null && el.textContent !== text) el.textContent = text;
    if (still() || document.hidden || !el.offsetParent) return;
    const m = measure(el);
    if (!m) return;
    const seed = (Math.random() * 2 ** 31) | 0;
    const R = (k) => hash(seed, 77, k);
    const { C, gx, gy, cols, rows, cover } = m;
    const g = cellGeom(C);
    const traces = buildTraces(seed, m);
    // This sweep's own front and tone field.
    const spread = 0.24 + R(1) * 0.12,
      ramp = 0.1 + R(2) * 0.05,
      jitter = 0.05 + R(3) * 0.06,
      tilt = (R(4) - 0.5) * 0.5,
      hold = 0.93 - spread - ramp - jitter,
      scale = 0.16 + R(5) * 0.1,
      drift = [(R(6) - 0.5) * 3, (R(7) - 0.5) * 1.6];
    const span = cols + Math.abs(tilt) * rows || 1;
    // -1: still the letter. Entering, 1 → 0 (solid, shedding marks); leaving, 0 → 1.
    function phase(i, j, u) {
      const p = (i + tilt * (tilt > 0 ? j : j - rows)) / span;
      const jit = hash(seed, i, j, 5) * jitter;
      const a = (u - p * spread - jit) / ramp,
        b = (u - p * spread - hold - jit) / ramp;
      if (a <= 0 || b >= 1) return -1;
      if (a < 1) return 1 - a;
      return b > 0 ? b : 0;
    }

    // A fixed SVG over the element, with room for the traces.
    const at = el.getBoundingClientRect();
    const M = C * 5;
    const W = at.width + 2 * M,
      H = at.height + 2 * M;
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "glyph-layer");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("width", W);
    svg.setAttribute("height", H);
    svg.setAttribute("viewBox", `${-M} ${-M} ${W} ${H}`);
    svg.style.left = at.left - M + "px";
    svg.style.top = at.top - M + "px";
    const mk = (attrs) => {
      const p = document.createElementNS(NS, "path");
      for (const k in attrs) p.setAttribute(k, attrs[k]);
      svg.append(p);
      return p;
    };
    const sw = Math.max(0.6, C * 0.15);
    const round = { "stroke-linecap": "round", "stroke-linejoin": "round" };
    const ink = m.color;
    const P = {
      navyFill: mk({ style: `fill:${NAVY}` }),
      navyStroke: mk({
        fill: "none",
        style: `stroke:${NAVY}`,
        "stroke-width": sw,
        ...round,
      }),
      textFill: mk({ fill: ink }),
      textStroke: mk({
        fill: "none",
        stroke: ink,
        "stroke-width": sw,
        ...round,
      }),
    };
    const tw = Math.max(1, C * 0.26);
    const T = traces.map(() => ({
      line: mk({ fill: "none", stroke: ink, "stroke-width": tw, ...round }),
      fill: mk({ fill: ink }),
      stroke: mk({
        fill: "none",
        stroke: ink,
        "stroke-width": tw * 0.75,
        ...round,
      }),
    }));
    document.body.append(svg);
    const before = el.style.clipPath;
    const big = "M-9999 -9999H9999V9999H-9999Z";

    function frame(time) {
      const u = time / DUR,
        tt = time / 1000;
      // Follow the text: it may still be sliding in with its sheet or pane.
      const now = el.getBoundingClientRect();
      svg.style.left = now.left - M + "px";
      svg.style.top = now.top - M + "px";
      // cells along a live trace read darker
      const heat = new Float32Array(cols * rows);
      traces.forEach((tr, n) => {
        const t = u - tr.start;
        const grow =
          t > 0
            ? Math.min(
                tr.pts.length,
                Math.floor(t * tr.speed * tr.pts.length * 2.8),
              )
            : 0;
        const fade = Math.min(
          clamp(1 - (u - (tr.start + 0.4)) / 0.18),
          clamp((0.86 - u) / 0.12),
        );
        const el3 = T[n];
        if (grow < 2 || fade <= 0) {
          el3.line.setAttribute("d", "");
          el3.fill.setAttribute("d", "");
          el3.stroke.setAttribute("d", "");
          return;
        }
        for (let k = 0; k < grow; k++) {
          const [i, j] = tr.pts[k];
          for (const [di, dj] of [
            [0, 0],
            [-1, 0],
            [0, -1],
            [-1, -1],
          ]) {
            const ii = i + di,
              jj = j + dj;
            if (ii >= 0 && jj >= 0 && ii < cols && jj < rows)
              heat[jj * cols + ii] = Math.max(
                heat[jj * cols + ii],
                0.45 * fade,
              );
          }
        }
        const pts = tr.pts
          .slice(0, grow)
          .map(([i, j]) => [gx + i * C, gy + j * C]);
        el3.line.setAttribute(
          "d",
          "M" + pts.map((p) => p.map(f).join(" ")).join("L"),
        );
        const r = Math.max(2.5, C * 0.6);
        const ends = [
          TERMS[tr.a](...pts[0], r),
          TERMS[tr.b](...pts[pts.length - 1], r),
        ];
        el3.fill.setAttribute(
          "d",
          ends
            .filter((e) => e[0] === "fill")
            .map((e) => e[1])
            .join(""),
        );
        el3.stroke.setAttribute(
          "d",
          ends
            .filter((e) => e[0] === "stroke")
            .map((e) => e[1])
            .join(""),
        );
        for (const k in el3) el3[k].setAttribute("opacity", f(fade));
      });
      const buf = {
        navyFill: "",
        navyStroke: "",
        textFill: "",
        textStroke: "",
      };
      let cut = big;
      for (let j = 0; j < rows; j++)
        for (let i = 0; i < cols; i++) {
          const n = j * cols + i;
          if (cover[n] <= 0) continue;
          const ph = phase(i, j, u);
          if (ph < 0) continue;
          const x = gx + i * C,
            y = gy + j * C;
          cut += box(x, y, C, C);
          if (cover[n] <= 0.3) continue; // edge slivers go while the cell is a glyph
          const nz = noise(
            seed,
            i * scale + tt * drift[0],
            j * scale + tt * drift[1],
          );
          const tone = clamp(0.04 + nz * 0.8 + heat[n] * 0.7);
          const lvl = tone + (1 - tone) * ph;
          if (lvl > 0.97) {
            buf.textFill += solid(g, x, y);
            continue;
          }
          marksFor(seed, i, j, 1 + Math.floor(lvl * 2.99), time).forEach(
            (mi, s) => {
              const [kind, draw] = MARKS[mi];
              const which = s === 0 && lvl < 0.45 ? "navy" : "text";
              buf[which + (kind === "fill" ? "Fill" : "Stroke")] += draw(
                g,
                x,
                y,
              );
            },
          );
        }
      for (const k in P) P[k].setAttribute("d", buf[k]);
      el.style.clipPath = `path(evenodd, "${cut}")`;
    }

    let raf = 0,
      t0 = 0,
      done = false;
    const stop = () => {
      if (done) return;
      done = true;
      cancelAnimationFrame(raf);
      clearTimeout(safety);
      svg.remove();
      el.style.clipPath = before;
      running.delete(el);
    };
    const tick = (now) => {
      if (done) return;
      t0 ||= now;
      const t = now - t0;
      if (t >= DUR || !el.isConnected) return stop();
      frame(t);
      raf = requestAnimationFrame(tick);
    };
    // A covered or hidden window gets no frames; never leave the text cut up.
    const safety = setTimeout(stop, DUR + 600);
    running.set(el, stop);
    raf = requestAnimationFrame(tick);
  }

  function set(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  // One glyph cell beside a still label, changing a mark at a time while work runs.
  function spinner(el) {
    if (!el) return () => {};
    const C = 12,
      g = cellGeom(C);
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", `0 0 ${C} ${C}`);
    svg.setAttribute("class", "glyph-spin");
    svg.setAttribute("aria-hidden", "true");
    const mk = (attrs) => {
      const p = document.createElementNS(NS, "path");
      for (const k in attrs) p.setAttribute(k, attrs[k]);
      svg.append(p);
      return p;
    };
    const round = { "stroke-linecap": "round", "stroke-linejoin": "round" };
    const P = {
      navyFill: mk({ style: `fill:${NAVY}` }),
      navyStroke: mk({
        fill: "none",
        style: `stroke:${NAVY}`,
        "stroke-width": 1.5,
        ...round,
      }),
      textFill: mk({ fill: "currentColor" }),
      textStroke: mk({
        fill: "none",
        stroke: "currentColor",
        "stroke-width": 1.5,
        ...round,
      }),
    };
    el.replaceChildren(svg);
    const seed = (Math.random() * 2 ** 31) | 0;
    const draw = (t) => {
      const buf = {
        navyFill: "",
        navyStroke: "",
        textFill: "",
        textStroke: "",
      };
      const k = 2 + Math.floor(noise(seed, t / 900, 0.5) * 1.99);
      marksFor(seed, 0, 0, k, t).forEach((mi, s) => {
        const [kind, d] = MARKS[mi];
        buf[
          (s === 0 ? "navy" : "text") + (kind === "fill" ? "Fill" : "Stroke")
        ] += d(g, 0, 0);
      });
      for (const key in P) P[key].setAttribute("d", buf[key]);
    };
    draw(0);
    if (still()) return () => el.replaceChildren();
    let raf = 0,
      t0 = 0,
      last = -1;
    const tick = (now) => {
      t0 ||= now;
      const step = Math.floor((now - t0) / 60);
      if (step !== last) {
        last = step;
        draw(now - t0);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      el.replaceChildren();
    };
  }

  // ---------- model icons ----------
  // Each model is its own glyph stack: three marks overprinted in the model's colour
  // (currentColor, set by .s0–.s3). The bottom layer sits back at lower opacity so the
  // stack reads as layers. Hovering an icon's button refreshes the stack without end,
  // a mark at a time; leaving restores the model's own glyph.
  const SIGILS = [
    [8, 10, 1], // ring, asterisk, corner dots
    [7, 5, 9], // frame, cross, centre disc
    [0, 2, 3], // dots, rows, columns: a grid
    [4, 7, 11], // hatch, frame, inner block
  ];
  const ICON = 12,
    iconGeom = cellGeom(ICON);
  function stack(marks) {
    return marks
      .map((mi, s) => {
        const [kind, draw] = MARKS[mi];
        const d = draw(iconGeom, 0, 0);
        const op = s === 0 ? ' opacity=".5"' : "";
        return kind === "fill"
          ? `<path d="${d}" fill="currentColor"${op}/>`
          : `<path d="${d}" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"${op}/>`;
      })
      .join("");
  }
  function sigil(index) {
    const i = index % SIGILS.length;
    return `<svg class="sigil s${i}" data-sigil="${i}" aria-hidden="true" viewBox="-0.5 -0.5 ${ICON + 1} ${ICON + 1}">${stack(SIGILS[i])}</svg>`;
  }
  // Hover refresh: three marks, one swapped every beat, forever while hovered.
  function refresh(svg) {
    if (svg._refresh || still()) return;
    const own = SIGILS[+svg.dataset.sigil] || SIGILS[0];
    let marks = own.slice(),
      slot = 0;
    const id = setInterval(() => {
      let m;
      do m = Math.floor(Math.random() * MARKS.length);
      while (marks.includes(m));
      marks[slot] = m;
      slot = (slot + 1 + Math.floor(Math.random() * 2)) % marks.length;
      svg.innerHTML = stack(marks);
    }, 120);
    svg._refresh = () => {
      clearInterval(id);
      svg._refresh = null;
      svg.innerHTML = stack(own);
    };
  }
  const hovered = (e) =>
    e.target.closest?.("button")?.querySelector("svg.sigil[data-sigil]");
  document.addEventListener("pointerover", (e) => {
    const svg = hovered(e);
    if (!svg || svg._refresh) return;
    refresh(svg);
    const button = svg.closest("button");
    const end = () => svg._refresh?.();
    button.addEventListener("pointerleave", end, { once: true });
    // the list may re-render under the pointer; never leave one spinning
    setTimeout(function check() {
      if (!svg._refresh) return;
      if (!svg.isConnected || !button.matches(":hover")) return end();
      setTimeout(check, 400);
    }, 400);
  });

  // One still mark from MARKS, in the spinner's cell, so the two always match in size.
  function mark(mi) {
    const C = 12,
      [kind, d] = MARKS[mi];
    const paint =
      kind === "fill"
        ? 'fill="currentColor"'
        : 'fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"';
    return `<svg class="glyph-spin" viewBox="0 0 ${C} ${C}" aria-hidden="true"><path ${paint} d="${d(cellGeom(C), 0, 0)}"/></svg>`;
  }
  window.glyph = { sweep, set, spinner, sigil, mark };
})();
