// Ordered-dither (Bayer 8x8) charts on <canvas>. No dependencies, no I/O.
//   dither.heatmap(canvas, rows, opts)   rows: number[][] (e.g. days x 24 hours)
//   dither.line(canvas, values, opts)    values: number[] or [t, v][]
//   dither.meter(canvas, fraction, opts) fraction 0..1 (e.g. share of limit left)
// Dots are laid on whole device pixels and scaled without smoothing, so edges
// stay crisp at any zoom. Colours come from CSS custom properties.
(function () {
  const B = [
    0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36,
    14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41,
    51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55,
    23, 61, 29, 53, 21,
  ].map((v) => (v + 0.5) / 64);
  const on = (x, y, level) => level > B[(y & 7) * 8 + (x & 7)];
  const reduce = () =>
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  function token(name, fallback) {
    const v = getComputedStyle(document.documentElement)
      .getPropertyValue(name)
      .trim();
    return v || fallback;
  }
  // Any CSS colour -> [r, g, b, a(0-255)].
  const probe = document.createElement("canvas").getContext("2d", {
    willReadFrequently: true,
  });
  function rgba(css, alpha = 1) {
    probe.clearRect(0, 0, 1, 1);
    probe.fillStyle = "#000";
    probe.fillStyle = css;
    probe.fillRect(0, 0, 1, 1);
    const d = probe.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], Math.round(d[3] * alpha)];
  }
  function colors(o) {
    const ink = o.color || token("--dither-ink", "#93c5fd");
    return {
      ink: rgba(ink),
      empty: rgba(ink, o.emptyAlpha ?? 0.07),
      faint: rgba(
        o.faint || token("--dither-faint", token("--line", "#303034")),
      ),
      warn: rgba(o.warn || token("--dither-warn", "#fb518f")),
    };
  }

  // A dot grid at `dot` CSS px per dot, snapped to whole device pixels.
  function surface(canvas, o, w, h) {
    const dpr = window.devicePixelRatio || 1,
      W = Math.max(1, Math.round(w || canvas.clientWidth || 240)),
      H = Math.max(1, Math.round(h || canvas.clientHeight || 64)),
      unit = Math.max(1, Math.round((o.dot || 1) * dpr)); // device px per dot
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = W + "px";
    canvas.style.height = H + "px";
    const cols = Math.ceil(canvas.width / unit),
      rows = Math.ceil(canvas.height / unit),
      img = new ImageData(cols, rows);
    return {
      canvas,
      cols,
      rows,
      unit,
      dpr,
      W,
      H,
      img,
      put(x, y, c) {
        if (x < 0 || y < 0 || x >= cols || y >= rows) return;
        const i = (y * cols + x) * 4;
        img.data[i] = c[0];
        img.data[i + 1] = c[1];
        img.data[i + 2] = c[2];
        img.data[i + 3] = c[3];
      },
      // CSS px -> dot index
      d: (v) => Math.round((v * dpr) / unit),
      flush() {
        const off = document.createElement("canvas");
        off.width = cols;
        off.height = rows;
        off.getContext("2d").putImageData(img, 0, 0);
        const g = canvas.getContext("2d");
        g.imageSmoothingEnabled = false;
        g.clearRect(0, 0, canvas.width, canvas.height);
        g.drawImage(off, 0, 0, cols * unit, rows * unit);
      },
    };
  }
  // Runs draw(p) for p 0->1 over `ms`, or once at 1 under reduced motion.
  function animate(canvas, ms, draw) {
    cancelAnimationFrame(canvas._dz || 0);
    if (!ms || reduce()) return draw(1);
    const t0 = performance.now();
    const step = (t) => {
      const p = Math.max(0, Math.min(1, (t - t0) / ms));
      draw(1 - Math.pow(1 - p, 3));
      if (p < 1) canvas._dz = requestAnimationFrame(step);
    };
    canvas._dz = requestAnimationFrame(step);
  }

  // Each value is one square cell (cell x cell CSS px, `gap` apart) filled with
  // 1 px ink dots at density sqrt(value/max). Empty cells are a flat faint tint.
  function heatmap(canvas, rows, o = {}) {
    const nr = rows.length,
      nc = Math.max(0, ...rows.map((r) => r.length)),
      cell = o.cell || 14,
      gap = o.gap ?? 2,
      col = colors(o),
      max = o.max || Math.max(1, ...rows.flat());
    const W = nc * (cell + gap) - gap,
      H = nr * (cell + gap) - gap;
    animate(canvas, o.animate ?? 500, (p) => {
      const s = surface(canvas, o, W, H);
      rows.forEach((r, ri) =>
        r.forEach((v, ci) => {
          const x0 = s.d(ci * (cell + gap)),
            y0 = s.d(ri * (cell + gap)),
            x1 = s.d(ci * (cell + gap) + cell),
            y1 = s.d(ri * (cell + gap) + cell),
            level =
              v > 0 ? (0.1 + 0.9 * Math.sqrt(Math.min(1, v / max))) * p : 0;
          for (let y = y0; y < y1; y++)
            for (let x = x0; x < x1; x++)
              s.put(x, y, level && on(x, y, level) ? col.ink : col.empty);
        }),
      );
      s.flush();
    });
    const at = (e) => {
      const r = canvas.getBoundingClientRect(),
        x = ((e.clientX - r.left) * W) / r.width,
        y = ((e.clientY - r.top) * H) / r.height,
        ci = Math.floor(x / (cell + gap)),
        ri = Math.floor(y / (cell + gap));
      if (x % (cell + gap) >= cell || y % (cell + gap) >= cell) return null;
      return ri >= 0 && ri < nr && ci >= 0 && ci < (rows[ri]?.length || 0)
        ? { row: ri, col: ci, value: rows[ri][ci] }
        : null;
    };
    if (o.onHover) {
      canvas.onmousemove = (e) => o.onHover(at(e), e);
      canvas.onmouseleave = () => o.onHover(null);
    }
    return { at };
  }

  // Monotone cubic (Fritsch-Carlson) through points sorted by x: no overshoot.
  function monotone(P) {
    const n = P.length;
    if (n < 3)
      return (x) =>
        n < 2
          ? P[0].y
          : P[0].y +
            ((P[1].y - P[0].y) * (x - P[0].x)) / (P[1].x - P[0].x || 1);
    const dx = [],
      m = [],
      t = new Array(n);
    for (let i = 0; i < n - 1; i++) {
      dx.push(P[i + 1].x - P[i].x || 1e-9);
      m.push((P[i + 1].y - P[i].y) / dx[i]);
    }
    t[0] = m[0];
    t[n - 1] = m[n - 2];
    for (let i = 1; i < n - 1; i++)
      t[i] =
        m[i - 1] * m[i] <= 0
          ? 0
          : (3 * (dx[i - 1] + dx[i])) /
            ((2 * dx[i] + dx[i - 1]) / m[i - 1] +
              (dx[i] + 2 * dx[i - 1]) / m[i]);
    return (x) => {
      let i = 0;
      while (i < n - 2 && x > P[i + 1].x) i++;
      const h = dx[i],
        s = Math.min(1, Math.max(0, (x - P[i].x) / h)),
        s2 = s * s,
        s3 = s2 * s;
      return (
        (2 * s3 - 3 * s2 + 1) * P[i].y +
        (s3 - 2 * s2 + s) * h * t[i] +
        (-2 * s3 + 3 * s2) * P[i + 1].y +
        (s3 - s2) * h * t[i + 1]
      );
    };
  }

  // A smooth anti-aliased stroke over a dithered fill that fades to the
  // baseline, with optional procedural shading for compact tiles.
  // values: number[] (evenly spaced) or [t, v][] (placed by time).
  // opts: width, height, min, max, domain [t0, t1], threshold, warnAbove,
  // step (hold each value until the next), stroke (px, default 1.5).
  function line(canvas, values, o = {}) {
    const pts = values.map((v, i) => (Array.isArray(v) ? v : [i, v]));
    if (!pts.length) return;
    const col = colors(o),
      ts = pts.map((p) => p[0]),
      vs = pts.map((p) => p[1]);
    const [t0, t1] = o.domain || [Math.min(...ts), Math.max(...ts)],
      lo = o.min ?? 0,
      hi = o.max ?? Math.max(lo + 1, ...vs) * 1.12,
      ink =
        o.warnAbove != null && vs[vs.length - 1] >= o.warnAbove
          ? col.warn
          : col.ink,
      css = (c, a = c[3] / 255) =>
        "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + a + ")",
      lw = o.stroke || 1.5,
      pad = lw + 2; // keeps the stroke and end dot inside the canvas
    animate(canvas, o.animate ?? 600, (p) => {
      const s = surface(canvas, o, o.width, o.height),
        W = s.W,
        H = s.H,
        X = (t) =>
          t1 === t0 ? W - pad : pad + ((t - t0) / (t1 - t0)) * (W - 2 * pad),
        Y = (v) =>
          pad +
          (1 - (Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) *
            (H - 2 * pad);
      const P = pts.map(([t, v]) => ({ x: X(t), y: Y(v) }));
      const curve = o.step
        ? (x) => {
            let i = 0;
            while (i < P.length - 1 && P[i + 1].x <= x) i++;
            return P[i].y;
          }
        : monotone(P);
      const xEnd = P[P.length - 1].x,
        reach = P[0].x + (xEnd - P[0].x) * p;
      // Soft folded bands are quantized on the Bayer lattice. Only the
      // texture moves. The boundary is always sampled from the actual data.
      const phase = o.phase ?? 0;
      const pixel = [...ink];
      for (let dx = 0; dx < s.cols; dx++) {
        const x = ((dx + 0.5) * s.unit) / s.dpr;
        if (x < P[0].x || x > reach) continue;
        const top = s.d(curve(x)),
          bottom = s.d(H);
        const u = x / 9 + phase;
        for (let dy = top; dy < bottom; dy++) {
          const f = 1 - (dy - top) / (bottom - top);
          if (o.shader) {
            const v = (dy * s.unit) / (s.dpr * 8);
            const fold = Math.sin(u + 1.7 * Math.sin(u * 0.55 + v) + v * 0.9);
            const light =
              0.53 + 0.27 * fold + 0.2 * Math.cos(2.1 * u - v + fold);
            const dot = on(dx, dy, 0.12 + 0.64 * light * f);
            pixel[3] = 255 * f * (0.08 + light * 0.49 + (dot ? 0.36 : 0));
          } else {
            pixel[3] =
              255 *
              (0.075 + (on(dx, dy, 0.04 + 0.53 * f * f) ? 0.35 + 0.6 * f : 0));
          }
          s.put(dx, dy, pixel);
        }
      }
      s.flush();
      const g = canvas.getContext("2d");
      g.setTransform(s.dpr, 0, 0, s.dpr, 0, 0);
      if (o.grid) {
        g.strokeStyle = "rgba(255,255,255,.08)";
        g.lineWidth = 1;
        for (let i = 1; i < 5; i++) {
          const y = Math.round((H * i) / 4) - 0.5;
          g.beginPath();
          g.moveTo(0, y);
          g.lineTo(W, y);
          g.stroke();
        }
      }
      if (o.threshold != null) {
        const y = Math.round(Y(o.threshold)) + 0.5;
        g.strokeStyle = css(col.warn, 0.6);
        g.lineWidth = 1;
        g.setLineDash([2, 3]);
        g.beginPath();
        g.moveTo(0, y);
        g.lineTo(W, y);
        g.stroke();
        g.setLineDash([]);
      }
      g.strokeStyle = css(ink);
      if (o.shader) {
        const gleam = g.createLinearGradient(0, 0, W, 0);
        const tint = ink.map((c, i) =>
          i === 3 ? c : Math.round(160 + c * 0.37),
        );
        gleam.addColorStop(0, css(ink, 0.45));
        gleam.addColorStop(0.24, css(tint));
        gleam.addColorStop(0.78, css(tint));
        gleam.addColorStop(1, css(ink, 0.65));
        g.strokeStyle = gleam;
        g.shadowColor = css(ink, 0.8);
        g.shadowBlur = 5 * s.dpr;
      }
      g.lineWidth = lw;
      g.lineJoin = "round";
      g.lineCap = "round";
      g.beginPath();
      if (o.step) {
        g.moveTo(P[0].x, P[0].y);
        for (let i = 1; i < P.length && P[i].x <= reach; i++) {
          g.lineTo(P[i].x, P[i - 1].y);
          g.lineTo(P[i].x, P[i].y);
        }
        g.lineTo(reach, curve(reach));
      } else {
        g.moveTo(P[0].x, P[0].y);
        for (let x = P[0].x + 0.5; x <= reach; x += 0.5) g.lineTo(x, curve(x));
      }
      g.stroke();
      if (p === 1 && (o.endDot ?? P.length === 1)) {
        const e = P[P.length - 1];
        g.fillStyle = css(ink);
        g.beginPath();
        g.arc(e.x, e.y, lw + 1, 0, Math.PI * 2);
        g.fill();
      }
    });
  }

  // Horizontal gauge: the `fraction` part is a dense dither ramp ending in a
  // solid edge; the rest is a faint tint. Warning colour at/below warnBelow.
  function meter(canvas, fraction, o = {}) {
    const col = colors(o),
      f = Math.min(1, Math.max(0, Number(fraction) || 0)),
      ink = f <= (o.warnBelow ?? 0.2) ? col.warn : col.ink,
      rest = [...ink.slice(0, 3), Math.round(255 * 0.08)];
    animate(canvas, o.animate ?? 500, (p) => {
      const s = surface(canvas, o, o.width, o.height || 12),
        edge = Math.round(f * p * s.cols);
      for (let y = 0; y < s.rows; y++)
        for (let x = 0; x < s.cols; x++) {
          if (x < edge) {
            const t = x / Math.max(1, edge);
            s.put(x, y, on(x, y, 0.3 + 0.7 * t * t) ? ink : rest);
          } else s.put(x, y, rest);
        }
      const w = s.d(2);
      for (let y = 0; y < s.rows; y++)
        for (let x = Math.max(0, edge - w); x < edge; x++) s.put(x, y, ink);
      s.flush();
    });
  }

  window.dither = { heatmap, line, meter, bayer: B };
})();
