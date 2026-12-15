// Usage trends panel built from window.dither charts.
//   usageDither.render(el, summary)  summary = trends.summarize(...) output
// Returns the HTML-filled element; charts are drawn after layout.
(function () {
  const esc = (x) =>
    String(x ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const short = (n) =>
    new Intl.NumberFormat("en", {
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(n || 0);
  const names = { claude: "Claude", codex: "Codex", gemini: "Gemini" };
  const date = (t) =>
    new Date(t).toLocaleDateString("en", { month: "short", day: "numeric" });
  const time = (t) =>
    new Date(t).toLocaleTimeString("en", {
      hour: "numeric",
      minute: "2-digit",
    });
  const day = (label) => new Date(label + "T12:00:00");
  const plot = (label) =>
    `<div class="dz-plot"><canvas tabindex="0" aria-label="${esc(label)}"></canvas><div hidden class="dz-cursor"><span></span></div></div>`;

  function tile(l) {
    const label = esc(names[l.provider] || l.provider) + " · " + esc(l.label);
    const reset = l.resets * 1000;
    return `<div class="dz-card dz-limit">
      <h3>${label}</h3>
      <div class="dz-stat"><strong>${esc(+l.left.toFixed(1))}%</strong>
      <span class="dz-badge ${l.left <= 20 ? "low" : ""}">${l.left <= 20 ? "▼ Low" : "Left"}</span></div>
      <div class="dz-small">${reset ? "Resets " + date(reset) + " · " + time(reset) : "Reset unavailable"}</div>
      ${l.series.length > 1 ? plot(label + " · percent remaining") : '<canvas class="dz-meter" aria-label="Remaining quota"></canvas>'}
      </div>`;
  }

  // Inspect the nearest sample with the pointer or arrow keys.
  function inspect(canvas, xs, describe) {
    const cursor = canvas.nextElementSibling;
    let index = xs.length - 1;
    function show(i) {
      index = Math.max(0, Math.min(i, xs.length - 1));
      cursor.hidden = false;
      cursor.style.left = xs[index] * 100 + "%";
      cursor.classList.toggle("flip", xs[index] > 0.5);
      cursor.firstElementChild.textContent = describe(index);
    }
    canvas.onpointermove = (e) => {
      const x = e.offsetX / canvas.clientWidth;
      show(
        xs.reduce(
          (best, t, i) => (Math.abs(t - x) < Math.abs(xs[best] - x) ? i : best),
          0,
        ),
      );
    };
    canvas.onfocus = () => show(index);
    canvas.onblur = canvas.onpointerleave = () => (cursor.hidden = true);
    canvas.onkeydown = (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        show(index + (e.key === "ArrowRight" ? 1 : -1));
      }
    };
  }

  function render(el, s) {
    el._dzObserver?.disconnect();
    const sum = (arr) => arr.reduce((a, b) => a + b, 0);
    const week = sum(s.daily.slice(-7)),
      previous = sum(s.daily.slice(-14, -7));
    const change = previous ? Math.round(100 * (week / previous - 1)) : null;
    const rows = s.heatmap.slice(-14),
      labels = s.labels.slice(-14);
    const peak = Math.max(0, ...rows.flat());
    const peakIndex = rows.flat().indexOf(peak);
    const hour = (n) => String(n).padStart(2, "0");
    const describe = (r, c) =>
      date(day(labels[r])) +
      " · " +
      hour(c) +
      ":00 · " +
      short(rows[r][c]) +
      " tokens";
    const base = peak
      ? "Peak " + describe(Math.floor(peakIndex / 24), peakIndex % 24)
      : "No activity yet";
    el.innerHTML = `<div class="dz">
      ${s.limits.length ? '<div class="dz-limit-grid">' + s.limits.map(tile).join("") + "</div>" : ""}
      <div class="dz-card dz-daily">
        <h3>Tokens per day</h3>
        <div class="dz-stat"><strong>${short(week)}</strong>
          ${change == null ? "" : `<span class="dz-badge ${change < 0 ? "low" : ""}" title="Compared with the previous 7 days">${change < 0 ? "▼ " : change > 0 ? "▲ +" : ""}${change}%</span>`}
          <span class="dz-small">Last 7 days</span>
        </div>
        ${plot("Tokens per day")}
        <div class="dz-axis"></div>
      </div>
      <div class="dz-card">
        <h3>Hourly activity</h3>
        <div class="dz-stat"><strong>${short(sum(s.daily.slice(-14)))}</strong><span class="dz-small">tokens · ${rows.length} days</span></div>
        <div class="dz-heat"><div class="dz-days"></div><div>
          <canvas tabindex="0" aria-label="Hourly tokens" class="dz-map"></canvas>
          <div class="dz-axis dz-hours"></div></div></div>
        <div class="dz-foot"><span class="dz-tip" aria-live="polite">${base}</span>
          <div class="dz-key">0<canvas></canvas>${short(peak)}</div></div>
      </div></div>`;
    const root = el.firstElementChild;
    const find = (selector) => root.querySelector(selector);
    const first = Math.max(
      0,
      Math.min(
        s.daily.findIndex((v) => v > 0),
        s.daily.length - 7,
      ),
    );
    const daily = s.daily.slice(first);
    let lastWidth = 0;
    function draw() {
      const w = root.clientWidth;
      if (!w || w === lastWidth) return;
      const animate = lastWidth ? 0 : 550;
      lastWidth = w;
      const styles = getComputedStyle(root);
      const color = (name) =>
        styles.getPropertyValue("--dither-" + name).trim();
      root.querySelectorAll(".dz-limit").forEach((card, i) => {
        const l = s.limits[i],
          c = card.querySelector("canvas");
        const ink =
          l.left <= 20
            ? "warn"
            : l.provider === "codex"
              ? "mint"
              : l.provider === "gemini"
                ? "plum"
                : "violet";
        const opts = {
          width: c.parentElement.clientWidth,
          animate,
          color: color(ink),
        };
        if (l.series.length < 2) {
          opts.width =
            card.clientWidth -
            2 * parseFloat(getComputedStyle(card).paddingLeft);
          dither.meter(c, l.left / 100, { ...opts, height: 12 });
          return;
        }
        const points = l.series.map(([t, v]) => [t, 100 - v]);
        if (s.at > points.at(-1)[0]) points.push([s.at, l.left]);
        const start = points[0][0],
          span = points.at(-1)[0] - start || 1;
        dither.line(c, points, {
          ...opts,
          height: 60,
          step: true,
          min: 0,
          max: 100,
          shader: true,
          stroke: 1.35,
          dot: 2,
        });
        inspect(
          c,
          points.map(([t]) => (t - start) / span),
          (j) =>
            time(points[j][0]) + " · " + points[j][1].toFixed(0) + "% left",
        );
      });
      const chart = find(".dz-daily canvas"),
        width = chart.parentElement.clientWidth;
      dither.line(chart, daily, {
        width,
        height: 132,
        animate,
        grid: true,
        color: color("violet"),
        shader: true,
        stroke: 1.6,
      });
      const label = (i) => date(day(s.labels[first + i]));
      if (daily.length)
        inspect(
          chart,
          daily.map((_, i) =>
            daily.length === 1 ? 1 : i / (daily.length - 1),
          ),
          (i) => label(i) + " · " + short(daily[i]),
        );
      const ticks = Math.min(daily.length, Math.max(2, Math.floor(width / 78)));
      find(".dz-axis").innerHTML = Array.from(
        { length: ticks },
        (_, i) =>
          "<span>" +
          (i === ticks - 1
            ? "Today"
            : label(Math.round((i * (daily.length - 1)) / (ticks - 1)))) +
          "</span>",
      ).join("");
      const map = find(".dz-map"),
        tip = find(".dz-tip");
      const gap = width < 330 ? 1 : 2,
        pitch = (map.parentElement.clientWidth + gap) / 24;
      const cell = pitch - gap;
      let r = rows.length - 1,
        c = 0;
      function hover(hit) {
        if (hit) {
          r = hit.row;
          c = hit.col;
        }
        tip.textContent = hit ? describe(r, c) : base;
      }
      dither.heatmap(map, rows, {
        cell,
        gap,
        animate,
        color: color("activity"),
        onHover: hover,
      });
      map.onfocus = () => {
        if (rows.length) hover({ row: r, col: c });
      };
      map.onblur = () => hover(null);
      map.onkeydown = (e) => {
        const dir = {
          ArrowLeft: [0, -1],
          ArrowRight: [0, 1],
          ArrowUp: [-1, 0],
          ArrowDown: [1, 0],
        }[e.key];
        if (!dir || !rows.length) return;
        e.preventDefault();
        hover({
          row: Math.max(0, Math.min(rows.length - 1, r + dir[0])),
          col: Math.max(0, Math.min(23, c + dir[1])),
        });
      };
      find(".dz-days").innerHTML = labels
        .map(
          (l, i) =>
            `<span style="height:${pitch}px;line-height:${cell}px">${(rows.length - i) % 2 || pitch >= 15 ? day(l).toLocaleDateString("en", { weekday: "short" }) : ""}</span>`,
        )
        .join("");
      const stride = pitch >= 18 ? 1 : pitch >= 12 ? 3 : 6;
      find(".dz-hours").innerHTML = Array.from({ length: 24 }, (_, i) =>
        i % stride === 0 || i === 23
          ? `<span style="position:absolute;left:${((i + 0.5) * 100) / 24}%;transform:translateX(-50%)">${hour(i)}</span>`
          : "",
      ).join("");
      dither.heatmap(find(".dz-key canvas"), [[0, 1, 4, 9, 16, 25]], {
        color: color("activity"),
        cell: 10,
        gap: 0,
        animate: 0,
      });
    }
    el._dzObserver = new ResizeObserver(draw);
    el._dzObserver.observe(root);
    draw();
    return el;
  }
  window.usageDither = { render };
})();
