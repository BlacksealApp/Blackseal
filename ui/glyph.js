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

  window.glyph = { sweep, set, spinner };
})();
