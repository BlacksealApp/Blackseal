// Glyph shifts, after the "glyph ensemble" study (Brain: Notes/Glyph study).
// A glyph is a small square cell of simple shapes (bars, dot grids, rings, hashes,
// frames, rosettes, wedges) stacked one to four layers deep, each layer in its own
// ink and overprinted so the inks mix. More layers read heavier.
//
// A shift runs an edge through text in reading order. Ahead of it, old letters fade
// to a ghost while their glyph gains layers (1 → 4), then go. Behind it, new letters
// rise from a glyph that sheds layers (4 → 1). Two layers of text share one grid
// cell and every letter keeps its width, so nothing reflows.
//   glyph.sweep(el, text?)   shift el's text to `text` (default: the same text)
//   glyph.set(el, text)      set text without cutting off a shift to the same text
//   glyph.spinner(el)        three glyph cells shifting beside a still label
// Respects Reduce Motion, pauses while the window is hidden, and always settles
// back to plain text.
(function () {
  // ---------- Shapes, on a 24-unit grid ----------
  const S = 'fill="none" stroke="#fff" stroke-width="1.7"';
  const line = (x1, y1, x2, y2) => `<path d="M${x1} ${y1}L${x2} ${y2}" ${S}/>`;
  const circle = (cx, cy, r, filled) =>
    `<circle cx="${cx}" cy="${cy}" r="${r}" ${filled ? "" : S}/>`;
  const rect = (x, y, w, h, filled) =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" ${filled ? "" : S}/>`;
  const grid = (n, r) => {
    let s = "";
    const step = 18 / (n - 1);
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++)
        s += circle(3 + i * step, 3 + j * step, r, true);
    return s;
  };
  const SHAPES = [
    line(12, 2, 12, 22), // bar
    line(8, 2, 8, 22) + line(16, 2, 16, 22), // double bar
    line(2, 8, 22, 8) + line(2, 16, 22, 16), // equals
    line(12, 2, 12, 22) + line(2, 12, 22, 12), // plus
    line(3, 3, 21, 21) + line(21, 3, 3, 21), // cross
    line(8, 2, 8, 22) +
      line(16, 2, 16, 22) +
      line(2, 8, 22, 8) +
      line(2, 16, 22, 16), // hash
    [6, 12, 18].map((v) => line(v, 2, v, 22) + line(2, v, 22, v)).join(""), // fine hash
    grid(2, 2.4), // 2×2 dots
    grid(3, 1.9), // 3×3 dots
    grid(4, 1.5), // 4×4 dots
    circle(12, 12, 6, true), // disc
    circle(12, 12, 9), // ring
    circle(12, 12, 9) + circle(12, 12, 4.5), // target
    circle(12, 12, 9.5) + circle(12, 12, 6) + circle(12, 12, 2.5), // deep target
    [0, 60, 120, 180, 240, 300]
      .map((a) =>
        circle(
          12 + 6 * Math.cos((a * Math.PI) / 180),
          12 + 6 * Math.sin((a * Math.PI) / 180),
          3.4,
        ),
      )
      .join(""), // rosette
    rect(3, 3, 18, 18), // frame
    rect(3, 3, 18, 18) + rect(8, 8, 8, 8), // nested squares
    rect(3, 3, 18, 18) + line(3, 3, 21, 21) + line(21, 3, 3, 21), // window
    rect(3, 3, 18, 18) + line(12, 3, 12, 21) + line(3, 12, 21, 12), // panes
    `<path d="M12 12L12 5A7 7 0 1 1 5 12Z"/>`, // wedge
    `<path d="M4 3v17h17" ${S}/>`, // corner
  ];
  const svg = (inner) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#fff">${inner}</svg>`;
  const MASKS = SHAPES.map(
    (s) => `url("data:image/svg+xml,${encodeURIComponent(svg(s))}")`,
  );
  // Inks: Blackseal's shared navy accents and the base text colour.
  // Navy carries most layers; the base colour is the bright one, so it is used
  // for about one layer in three.
  const INKS = ["var(--seal-1)", "var(--text)", "var(--seal-1)"];
  const DUR = 2400; // ms per shift
  const SHUFFLE = 150; // ms between shape changes inside a cell
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const still = () =>
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const running = new WeakMap();

  // ---------- Glyph cells ----------
  // A cell holds up to four stacked layers. Layers are made once and reused.
  function cell() {
    const g = document.createElement("i");
    g.className = "gx";
    g.setAttribute("aria-hidden", "true");
    g._layers = [];
    g._at = 0;
    return g;
  }
  function roll(b, ink) {
    b.style.setProperty("--m", pick(MASKS));
    b.style.setProperty("--ink", ink);
    // Slight misregistration, like overprinted inks.
    const off = Math.random() < 0.35;
    b.style.setProperty("--dx", off ? (Math.random() - 0.5) * 8 + "%" : "0%");
    b.style.setProperty("--dy", off ? (Math.random() - 0.5) * 8 + "%" : "0%");
    b.style.setProperty(
      "--r",
      Math.random() < 0.25 ? (Math.random() - 0.5) * 12 + "deg" : "0deg",
    );
  }
  function stack(g, n, now) {
    const ls = g._layers;
    g._ink ??= (Math.random() * INKS.length) | 0;
    while (ls.length < n) {
      const b = document.createElement("b");
      // Each layer takes a different ink from the one below it.
      roll(b, INKS[(ls.length + g._ink) % INKS.length]);
      g.append(b);
      ls.push(b);
    }
    ls.forEach((b, k) => (b.hidden = k >= n));
    // Now and then one visible layer changes shape, so the cell keeps moving.
    if (now - g._at > SHUFFLE) {
      g._at = now;
      if (Math.random() < 0.45) {
        const b = ls[(Math.random() * n) | 0];
        roll(b, b.style.getPropertyValue("--ink"));
      }
    }
  }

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
  function paint(c, n, now) {
    c.classList.remove("off");
    c.classList.add("g");
    if (!c._g) c.append((c._g = cell()));
    stack(c._g, n, now);
  }
  function plain(c) {
    c.classList.remove("off", "g");
    c._g?.remove();
    c._g = null;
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
      // Each glyph cell fits inside its letter's own width, leaving a gap.
      c.style.setProperty("--gs", Math.max(6, cr.width * 0.82) + "px");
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
        if (d < HALF)
          paint(o.c, 1 + Math.min(3, Math.floor((d / HALF) * 4)), t);
        else if (!o.c.classList.contains("off")) {
          plain(o.c);
          o.c.classList.add("off");
        }
      }
      for (const n of news) {
        const d = f - n.p;
        if (d > BAND) {
          if (n.c.classList.contains("g")) plain(n.c);
        } else if (d > HALF)
          paint(n.c, 4 - Math.min(3, Math.floor(((d - HALF) / HALF) * 4)), t);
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
  // Three fixed-size glyph cells whose layer counts rise and fall in turn; the
  // label beside them never moves.
  function spinner(el) {
    if (!el) return () => {};
    el.classList.add("glyph-cells");
    el.setAttribute("aria-hidden", "true");
    const cs = [0, 1, 2].map(() => cell());
    el.replaceChildren(...cs);
    if (still()) {
      cs.forEach((g, k) => stack(g, k + 1, 0));
      return () => {};
    }
    let phase = 0,
      id = 0;
    const tick = () => {
      if (!document.hidden && el.offsetParent) {
        phase++;
        const t = performance.now();
        cs.forEach((g, k) => {
          const v = (Math.sin((phase - k * 2.2) / 2.8) + 1) / 2;
          stack(g, 1 + Math.round(v * 3), t);
        });
      }
      id = setTimeout(tick, 140);
    };
    tick();
    return () => clearTimeout(id);
  }

  window.glyph = { sweep, set, spinner };
})();
