const $ = (s) => document.querySelector(s),
  grid = $("#grid"),
  drawer = $("aside"),
  api = window.desk;
const esc = (x) =>
  String(x ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const icon = (n) => '<i data-lucide="' + n + '"></i>',
  paint = () => lucide.createIcons();
const btn = (id, label, symbol, cls = "") =>
  '<button class="' +
  cls +
  '" data-act="' +
  esc(id) +
  '" title="' +
  esc(label) +
  '" aria-label="' +
  esc(label) +
  '">' +
  icon(symbol) +
  "</button>";
const label = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  openrouter: "OpenRouter (any hosted model)",
  local: "Local model: llama.cpp, Strata, Basalt, Ollama",
  command: "Command (any terminal agent)",
  shell: "Shell",
};
// Local model servers, how each usually starts, and how well it serves Codex's Responses
// API (all of them serve the Anthropic Messages API Claude Code uses).
const LOCAL = {
  llamacpp: { name: "llama.cpp (llama-server)", url: "http://127.0.0.1:8080", serve: "llama-server -m ~/models/model.gguf --port 8080 --jinja", codex: "partial" },
  strata: { name: "Strata", url: "http://127.0.0.1:8080", serve: "strata serve", codex: "yes" },
  basalt: { name: "Basalt", url: "http://127.0.0.1:8080", serve: "basalt serve --rest", codex: "yes" },
  ollama: { name: "Ollama", url: "http://127.0.0.1:11434", serve: "ollama serve", codex: "yes" },
  other: { name: "Other", url: "http://127.0.0.1:8080", serve: "", codex: "unknown" },
};
const HARNESS_NOTE =
  "The harness is the agent program that gives your model tools, file access and chat. Your model does all the thinking; only model requests go to your server, and the harness's telemetry and error reports are off.";
// Removed agents stay hidden in place until Blackseal compacts the grid (core/main.cjs).
const liveCount = () => state.panes.filter((p) => !p.removed).length;
// Chat, team mail and wakes need Claude Code or Codex; the rest run in a terminal.
const chatty = (p) => ["claude", "codex"].includes(p?.provider);
// The picker's choice for an agent: OpenRouter and Ollama are Claude Code endpoints.
const kindOf = (p) => p.endpoint?.kind || p.provider;
// The team hierarchy, by tier number: 3 top, 2 mid, 1 bottom.
const LEVEL = { 3: "Top", 2: "Mid", 1: "Bottom" };
const units = (n) => Number(n || 0).toLocaleString();
const slots = [];
// The agent being set up from + → New agent; it exists only in this form until Create.
let draft = null;
let state,
  page = "",
  focus = -1,
  toastTimer,
  selected = 0;
function toast(t) {
  clearTimeout(toastTimer);
  $("#toast").textContent = t;
  $("#toast").hidden = false;
  toastTimer = setTimeout(() => ($("#toast").hidden = true), 4600);
}
async function act(o, x) {
  try {
    return await api.action(o, x);
  } catch (e) {
    toast(e.message.replace(/^.*?Error: /, ""));
    throw e;
  }
}
function fit(i) {
  const s = slots[i];
  if (!s?.term || s.el.hidden || s.host.hidden || !s.host.clientWidth) return;
  s.fit.fit();
  api.resize(i, s.term.cols, s.term.rows);
}
function shellQuote(path) {
  return (
    "'" + path.replaceAll("'", "'\\''").replace(/[\x00-\x1f\x7f]/g, "") + "'"
  );
}
function agentList() {
  $("#agents").innerHTML = state.panes
    .map(
      (_, i) =>
        '<button data-act="enter:' +
        i +
        '"' +
        (_.removed ? " hidden" : "") +
        ">" +
        sigil(i) +
        '<span></span><small class="run"></small>' +
        icon("arrow-up-right") +
        "</button>",
    )
    .join("") +
    (liveCount() < 12
      ? '<button class="add" data-act="addAgent">' + icon("plus") + "<span>Open agent</span></button>"
      : "");
  $("#agents").oncontextmenu = (e) => {
    const row = e.target.closest("button");
    if (!row?.dataset.act.startsWith("enter:")) return;
    e.preventDefault();
    openPage("pane:" + row.dataset.act.split(":")[1]);
  };
  $("#agents").onkeydown = (e) => {
    if (!["ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    (e.key === "ArrowUp"
      ? e.target.previousElementSibling || e.currentTarget.lastElementChild
      : e.target.nextElementSibling || e.currentTarget.firstElementChild
    ).focus();
  };
}
// The desk lays itself out: one agent fills it, two or three sit side by side, more
// form a near-square grid. Exactly four keep the resizable 2×2 split.
// Best fit for n panes in a W×H desk: try every row count, spread panes across rows
// (fuller rows on top), and keep the layout whose smallest pane is largest, measuring a
// pane by min(width, height × 1.3) so panes stay comfortably wide for text.
function bestFit(n, W, H) {
  let best = null;
  for (let r = 1; r <= n; r++) {
    const base = Math.floor(n / r),
      extra = n % r;
    if (!base) break;
    const rows = Array.from({ length: r }, (_, k) => base + (k < extra ? 1 : 0));
    const size = Math.min(...rows.map((c) => Math.min(W / c, (H / r) * 1.3)));
    if (!best || size > best.size + 1) best = { rows, size };
  }
  return best.rows;
}
const gcd = (a, b) => (b ? gcd(b, a % b) : a);
function layout() {
  const n = liveCount(),
    W = grid.clientWidth || innerWidth,
    H = grid.clientHeight || innerHeight - 56;
  const rows = bestFit(Math.max(1, n), W, H);
  // Rows with different counts share one column grid: each pane spans its share of it.
  const cols = rows.reduce((a, c) => (a * c) / gcd(a, c), 1);
  const split = n === 4 && n === state.panes.length && rows.length === 2;
  grid.classList.toggle("many", !split);
  grid.style.setProperty("--cols", cols);
  grid.style.setProperty("--rows", rows.length);
  let k = 0;
  const spans = rows.flatMap((c) => Array(c).fill(cols / c));
  slots.forEach((s, i) => {
    s.el.style.setProperty("--span", state.panes[i]?.removed ? 1 : spans[k++] || 1);
  });
}
function addSlot(i) {
  {
    const el = document.createElement("section");
    el.innerHTML =
      '<div class="paneHead"></div><div class="empty"></div><div class="term" hidden></div>';
    grid.append(el);
    el.addEventListener("focusin", () => {
      selected = i;
    });
    const host = el.querySelector(".term");
    const slot = {
      id: state.panes[i].id,
      removed: !!state.panes[i].removed,
      el,
      host,
      empty: el.querySelector(".empty"),
      head: el.querySelector(".paneHead"),
    };
    slots.push(slot);
    slot.head.innerHTML =
      '<button class="identity" data-act="pane:' +
      i +
      '">' +
      sigil(i) +
      '<span></span><small class="run"></small>' +
      icon("chevron-down") +
      "</button>" +
      btn("questions", "Questions", "circle-help", "ask") +
      '<div class="space"></div><button class="status" hidden></button>' +
      btn("mic:" + i, "Dictate · ⌘⇧D", "mic", "mic") +
      btn("zoom:" + i, "Focus · ⌘" + (i + 1), "maximize-2", "expand");
    slot.head.querySelector(".status").onclick = () => slot.term?.focus();
    slot.empty.oncontextmenu = (e) => {
      e.preventDefault();
      openPage("pane:" + i);
    };
    slot.empty.innerHTML =
      '<button data-act="open:' +
      i +
      '">' +
      sigil(i) +
      "<span></span>" +
      icon("arrow-up-right") +
      "</button>";
    slot.voice = voiceInput(el, i, {
      action: act,
      toast,
      focus: () => focusInput(i),
      insert(text) {
        if (!slot.chat.root.hidden) return slot.chat.insert(text);
        if (!slot.host.hidden && slot.term) {
          slot.term.paste(text);
          slot.term.focus();
        }
      },
    });
    slot.host.addEventListener("dragover", (e) => e.preventDefault());
    slot.host.addEventListener("drop", async (e) => {
      e.preventDefault();
      const term = slot.term;
      const paths = [...e.dataTransfer.files]
        .map((f) => api.pathFor(f))
        .filter(Boolean);
      if (paths.length && term && !slot.host.hidden) {
        term.paste(paths.map(shellQuote).join(" ") + " ");
        term.focus();
      }
    });
    slot.chat = chatPane.mount(el, i, {
      send: (x) => api.action("chat", x),
      escStops: () => state.escStops === true,
      plan: (i, on) => api.action("chatPlan", { i, on }),
      history: (i) => api.action("chatHistory", { i }),
      follow: (i, id) => api.action("chatFollow", { i, id }),
      answer: (i, id, allow) => act("chatAnswer", { i, id, allow }),
      voice: (op) => act(op, { i }),
      stop: (i) => act("stop", { i }),
      files: (i) => act("chatFiles", { i }),
      brief: (i) => act("brief", { i }),
      drop: (i, x) => act("chatDrop", { i, ...x }),
      pathFor: (f) => api.pathFor?.(f) || "",
      note: toast,
      expand: zoom,
      terminal: launch,
      settings: (i) => openPage("edit:" + i),
      effort: (i, effort) => act("configure", { ...state.panes[i], i, effort }),
      unread: (i, n) => {
        slot.unread = n;
        const count = slots.reduce((a, s) => a + (s.unread || 0), 0);
        document.title = count ? "(" + count + ") Blackseal" : "Blackseal";
        if (n) toast(state.panes[i].name + " replied · ⌘" + (i + 1));
      },
    });
    slot.resize = new ResizeObserver(() => fit(i));
    slot.resize.observe(host);
    el.addEventListener("pointerdown", () => (selected = i));
    slot.head.addEventListener("dblclick", (e) => {
      if (!e.target.closest("button")) zoom(i);
    });
  }
}
// Agents are added and removed in place. A removed agent hides at once; when the grid is
// compacted, panes from the first changed id on are rebuilt (chats reload from disk).
function reshape() {
  const n = state.panes.length;
  let from = 0;
  while (from < Math.min(n, slots.length) && slots[from].id === state.panes[from].id) from++;
  const hide = state.panes.some((p, k) => p.removed && slots[k] && !slots[k].removed);
  if (from === slots.length && n === slots.length) {
    if (!hide) return false;
    state.panes.forEach((p, k) => p.removed && slots[k] && (slots[k].removed = true));
    agentList();
    layout();
    display(grid.hidden ? null : state.panes[focus]?.removed ? -1 : focus);
    return true;
  }
  for (const s of slots.splice(from)) {
    s.resize.disconnect();
    s.term?.dispose();
    s.voice.cancel();
    s.head.remove();
    s.el.remove();
  }
  for (let i = slots.length; i < n; i++) addSlot(i);
  agentList();
  layout();
  selected = Math.min(selected, n - 1);
  display(grid.hidden ? null : focus >= from || state.panes[focus]?.removed ? -1 : focus);
  return true;
}
// After an agent joins the workspace: show every panel, the new one autofit among them.
async function showNewPanel() {
  for (let t = 0; t < 100 && slots.length < state.panes.length; t++)
    await new Promise((r) => setTimeout(r, 20));
  close();
  display(-1);
  focusInput(state.panes.length - 1);
}
function build() {
  agentList();
  state.panes.forEach((_, i) => addSlot(i));
  layout();
  // The best fit depends on the window's shape, so it's redone as the window changes.
  let pending = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(layout);
  }).observe(grid);
  for (const axis of ["X", "Y"]) {
    const handle = $("#split" + axis);
    handle.onpointerdown = (e) => handle.setPointerCapture(e.pointerId);
    handle.onpointermove = (e) => {
      if (!handle.hasPointerCapture(e.pointerId)) return;
      const r = grid.getBoundingClientRect(),
        v =
          axis === "X"
            ? (e.clientX - r.left) / r.width
            : (e.clientY - r.top) / r.height;
      grid.style.setProperty(
        "--" + axis.toLowerCase(),
        Math.max(28, Math.min(72, v * 100)) + "%",
      );
    };
    handle.ondblclick = () =>
      grid.style.removeProperty("--" + axis.toLowerCase());
  }
}
function terminal(i) {
  const s = slots[i];
  s.term?.dispose();
  s.host.innerHTML = "";
  s.empty.hidden = true;
  s.host.hidden = false;
  const t = (s.term = new Terminal({
    fontFamily: "Plex, monospace",
    fontSize: focus === i ? 14 : 12.5,
    lineHeight: 1.32,
    scrollback: 8000,
    cursorBlink: true,
    cursorStyle: "bar",
    allowProposedApi: false,
    theme: {
      background: "#101010",
      foreground: "#e8e6e1",
      cursor: "#f3f1eb",
      selectionBackground: "#414141",
      green: "#98c8a4",
      yellow: "#e6bd83",
      blue: "#95b6ea",
      magenta: "#bfade3",
      red: "#e99483",
      cyan: "#8cc7c5",
      black: "#37373d",
      brightBlack: "#929297",
    },
  }));
  s.fit = new FitAddon.FitAddon();
  t.loadAddon(s.fit);
  t.open(s.host);
  s.ask = false;
  s.lastQuestion = "";
  t.onWriteParsed(() => {
    clearTimeout(s.promptTimer);
    s.promptTimer = setTimeout(() => {
      if (s.term !== t || !state.running.includes(i)) return;
      const b = t.buffer.active;
      const tail = Array.from(
        { length: Math.min(t.rows, 14) },
        (_, n) =>
          b
            .getLine(Math.max(0, b.baseY + b.cursorY - n))
            ?.translateToString(true)
            .trim() || "",
      );
      const line = tail.find(
        (l) =>
          l.length > 4 &&
          /([?？]$|\[y\/n\]|would you like to|do you want to|allow once|enter to confirm|choose an option|approve this)/i.test(
            l,
          ) &&
          !/^[$>›❯]/.test(l),
      );
      if (!line) s.lastQuestion = "";
      const ask = !!line && line !== s.lastQuestion;
      if (ask !== s.ask) {
        s.ask = ask;
        s.question = line;
        render();
      }
    }, 350);
  });
  t.onData((d) => {
    if (s.ask && /[\r\x1b]/.test(d)) {
      s.lastQuestion = s.question;
      s.ask = false;
      render();
    }
  });

  s.fit.fit();
  t.onData((data) => api.write(i, data));
  t.attachCustomKeyEventHandler(
    (e) =>
      !(e.metaKey && /^[0-9kig]$/.test(e.key)),
  );
  t.focus();
  return t;
}
async function launch(i) {
  const s = slots[i];
  if (!s || s.starting || state.running.includes(i) || s.chat.busy()) return;
  if (page && !close()) return;
  if (grid.hidden || s.el.hidden) display(i);
  selected = i;
  s.starting = true;
  s.writing = false;
  s.ended = false;
  s.chat.root.hidden = true;
  s.head.hidden = false;
  s.voice.cancel();
  render();
  try {
    const t = terminal(i);
    await act("start", { i, cols: t.cols, rows: t.rows });
  } catch {
    suspend(i);
  } finally {
    s.starting = false;
    render();
  }
}
function suspend(i) {
  const s = slots[i];
  s.host.hidden = true;
  s.empty.hidden = false;
  s.ask = false;
  s.voice.cancel();
}
function focusInput(i) {
  const s = slots[i];
  if (!s || page || s.el.hidden) return;
  if (grid.hidden) return $("#agents").children[i]?.focus();
  if (!s.voice.hidden()) return s.voice.focus();
  if (!s.host.hidden) s.term?.focus();
  else if (!s.chat.root.hidden) s.chat.focus();
  else s.empty.querySelector("button").focus();
}
function display(index) {
  const home = index === null;
  focus = index ?? -1;
  if (focus >= 0) selected = focus;
  document.body.classList.toggle("launching", home);
  $("#start").hidden = !home;
  grid.hidden = home;
  grid.classList.toggle("focus", focus >= 0);
  slots.forEach((s, n) => {
    s.el.hidden = (!home && focus >= 0 && n !== focus) || !!state.panes[n]?.removed;
    if (home || s.el.hidden) s.voice.cancel();
    if (s.term) s.term.options.fontSize = n === focus ? 14 : 12.5;
  });
  render();
  slots.forEach((s, n) => fit(n));
  focusInput(selected);
  // Switching agents sweeps the agent's name in. The header wordmark sweeps the
  // first time it appears (it's hidden on the launch screen).
  if (focus >= 0 && focus !== shownFocus)
    glyph.sweep(slots[focus].head.querySelector(".identity span"));
  if (!home && !wordmarkShown) glyph.sweep($(".wordmark"));
  wordmarkShown ||= !home;
  shownFocus = home ? null : focus;
}
let shownFocus = null,
  wordmarkShown = false;
function zoom(i) {
  display(focus === i ? -1 : i);
}
// Agents open in chat; shells, and agents whose terminal is running, open the terminal.
async function enter(i) {
  display(i);
  const s = slots[i];
  if (s.writing || state.running.includes(i)) return;
  if (!chatty(state.panes[i])) return launch(i);
  s.writing = true;
  render();
  focusInput(i);
  // A chat whose conversation is mid-turn in the background shows that turn live.
  s.chat.opened?.();
}
let shownPlace = null;
// "now", "12m", "3h", then a date. The full time is in the title.
function ago(at) {
  const sec = (Date.now() - at) / 1000;
  if (sec < 60) return "now";
  if (sec < 3600) return Math.floor(sec / 60) + "m";
  if (sec < 86400) return Math.floor(sec / 3600) + "h";
  return new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
}
// Quick Look thumbnails for delivered files, fetched once per file and size.
const thumbCache = new Map();
function fillThumbs() {
  for (const el of drawer.querySelectorAll("[data-thumb]")) {
    const k = el.dataset.thumb,
      [id, n, size] = k.split(":");
    if (!thumbCache.has(k))
      thumbCache.set(
        k,
        api
          .action("thumb", { id, n: Number(n), size: Number(size) })
          .catch(() => null),
      );
    thumbCache.get(k).then((r) => {
      if (!el.isConnected) return;
      if (r?.missing) {
        el.classList.add("missing");
        el.title = "File moved or deleted";
      } else if (r?.url) el.innerHTML = '<img alt="" src="' + r.url + '">';
    });
  }
}
// Agents sharing a repo each work on their own branch and folder; merging rebases,
// runs the project's check, and fast-forwards the base (core/worktree.cjs).
// The last merge that stopped on conflicts, per agent, until a merge succeeds.
const conflicts = {};
async function worktreeCard(i) {
  const p = state.panes[i],
    w = p.worktree,
    running = state.running.includes(i);
  let st = null;
  if (w) st = await api.action("worktreeStatus", { i }).catch(() => null);
  const card = $("#wtCard");
  if (!card) return;
  card.innerHTML = w
    ? "<strong>Own worktree</strong><p class=\"micro\">" +
      esc(w.branch) +
      " off " +
      esc(w.base) +
      (st && !st.error
        ? " · " + st.ahead + " ahead · " + st.behind + " behind" + (st.dirty ? " · " + st.dirty + " uncommitted" : "")
        : "") +
      "</p>" +
      (conflicts[i]
        ? '<div class="conflict"><strong>Merge stopped: ' +
          conflicts[i].files.length +
          " conflicting file" +
          (conflicts[i].files.length === 1 ? "" : "s") +
          "</strong><p class=\"micro\">Nothing changed; the branch is as it was.</p><ul>" +
          conflicts[i].files.map((f) => "<li>" + esc(f) + "</li>").join("") +
          '</ul><button class="primary" data-act="resolve:' +
          i +
          '">Ask ' +
          esc(p.name) +
          " to resolve</button></div>"
        : st?.overlap?.length
          ? '<p class="micro warn">Also changed on ' +
            esc(w.base) +
            ": " +
            st.overlap.slice(0, 6).map(esc).join(", ") +
            (st.overlap.length > 6 ? " +" + (st.overlap.length - 6) : "") +
            ". Merging may conflict.</p>"
          : "") +
      '<label for="wtCheck">Check before merging</label><input id="wtCheck" placeholder="npm test" value="' +
      esc(state.checks?.[w.repo] || "") +
      '"><button class="primary" data-act="worktreeMerge:' +
      i +
      '">Merge into ' +
      esc(w.base) +
      '</button><button data-act="worktreeOff:' +
      i +
      '"' +
      (running ? " disabled" : "") +
      ">Leave worktree</button>"
    : '<strong>Own worktree</strong><p class="micro">Work on a separate branch in its own folder, so agents sharing a git repo never edit the same files at once.</p><button data-act="worktreeOn:' +
      i +
      '"' +
      (running ? " disabled" : "") +
      ">Use own worktree</button>";
  const check = $("#wtCheck");
  if (check)
    check.onchange = () => act("worktreeCheck", { i, command: check.value });
}
function showRouted(r) {
  const name = state.panes[r.to]?.name || "the agent";
  $("#routed").innerHTML =
    '<div class="card"><p>Sent to <b>' +
    esc(name) +
    "</b>" +
    (r.reason ? " · " + esc(r.reason) : "") +
    (r.delivery ? '</p><p class="micro">' + esc(r.delivery) : '</p><p class="micro">Not woken: open its chat or check Settings → Team wakes') +
    '</p><div class="tabs">' +
    state.panes
      .map((q, k) =>
        k !== r.to && !q.removed && ["claude", "codex"].includes(q.provider)
          ? '<button class="outline" data-act="reassign:' +
            r.id +
            ":" +
            k +
            '">Move to ' +
            esc(q.name) +
            "</button>"
          : "",
      )
      .join("") +
    "</div></div>";
}
let previewItems = [];
function showPreviews(v) {
  previewItems = v.items;
  $("#previewWhere").textContent = v.cwd;
  $("#previews").innerHTML = v.items.length
    ? v.items
        .map(
          (it, n) =>
            '<button class="preview" data-act="previewOpen:' +
            v.i +
            ":" +
            n +
            '" title="' +
            esc(it.path) +
            '"><span class="thumb">' +
            (it.url ? '<img alt="" src="' + it.url + '">' : icon("file")) +
            '</span><span class="micro">' +
            esc(it.name) +
            " · " +
            ago(it.at) +
            "</span></button>",
        )
        .join("")
    : "<p>Nothing to preview yet. Images, PDFs and HTML pages the agent writes appear here as it works.</p>";
  paint();
}
function stopPreview() {
  if (!page.startsWith("preview:")) return;
  api.action("preview", { i: Number(page.split(":")[1]), on: false }).catch(() => {});
}
const openQuestions = () =>
  state.mail.filter((m) => m.kind === "question" && !m.answer);
// "12.4k" style token counts.
const kTokens = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 1e4 ? 0 : 1) + "k" : String(n || 0));
// What automatic turns actually spent this week, per kind, against their budgets.
function wakeStats() {
  const log = state.wakeLog || [];
  if (!log.length) return "No automatic turns yet this week.";
  const kinds = ["message", "result", "task"]
    .map((k) => {
      const e = log.filter((x) => x.kind === k);
      if (!e.length) return "";
      const avg = Math.round(e.reduce((a, x) => a + x.fresh, 0) / e.length),
        top = Math.max(...e.map((x) => x.fresh)),
        cut = e.filter((x) => x.stopped).length;
      return (
        "<tr><td>" + k + "s</td><td>" + e.length + "</td><td>" + kTokens(avg) +
        "</td><td>" + kTokens(top) + "</td><td>" + kTokens(e[0].budget) +
        "</td><td>" + cut + "</td></tr>"
      );
    })
    .join("");
  return (
    '<table class="stats"><tr><th>This week</th><th>Turns</th><th>Avg</th><th>Most</th><th>Budget</th><th>Stopped</th></tr>' +
    kinds +
    "</table>"
  );
}
function teamStatus(m) {
  if (m.to === "removed") return "Agent removed";
  if (m.needsTurn) return "Needs a full turn";
  if (m.kind === "task")
    return m.reassigned
      ? "Task · reassigned"
      : m.answered
        ? "Task · done"
        : m.agentRead
          ? "Task · working"
          : m.held
            ? "Task · waiting · " + m.held
            : "Task · queued";
  if (m.kind === "result") return "Result" + (m.agentRead ? " · read" : "");
  if (m.agentRead) return m.auto ? "Read · automatic reply" : "Read by agent";
  return m.held ? "Waiting · " + m.held : "Awaiting agent";
}
function render() {
  const place =
    !state.focusProject || state.cwd === state.organization
      ? "Organization"
      : state.cwd.split("/").pop() || "/";
  if (shownPlace !== null && shownPlace !== place)
    glyph.sweep($("#folder span"), place);
  else glyph.set($("#folder span"), place);
  shownPlace = place;
  $("#folder").title =
    (state.focusProject ? state.cwd : state.brainRoot) + " · Choose folder";
  const unread =
    state.mail.filter((m) => !m.read && m.to == null).length +
    openQuestions().length;
  $("#inbox").classList.toggle("unread", !!unread);
  $("#inbox").title = "Inbox · ⌘I" + (unread ? " · " + unread + " unread" : "");
  $("#inbox").setAttribute(
    "aria-label",
    "Inbox" + (unread ? ", " + unread + " unread" : ""),
  );
  $("#add").hidden = liveCount() >= 12;
  $("#activeControl").hidden = !state.access;
  if (state.access)
    $("#activeControl").textContent =
      "Stop control · " +
      (state.access.scope === "organization"
        ? "All agents"
        : state.panes[state.access.index].name);
  const waiting = slots.filter((q, i) => q.ask && state.running.includes(i));
  $("#attention").hidden = !waiting.length;
  $("#attention").textContent = waiting.length + " awaiting input";
  $("#attention").onclick = () => {
    if (page && !close()) return;
    const n = slots.indexOf(waiting[0]);
    if (n >= 0) {
      if (focus !== n) display(n);
      slots[n].term.focus();
    }
  };
  state.panes.forEach((p, i) => {
    const s = slots[i],
      live = state.running.includes(i);
    if (!s) return;
    if (p.removed) {
      s.el.hidden = true;
      if (s.head.parentNode !== s.el) s.el.prepend(s.head);
      return;
    }
    const project = state.agentProjects?.[i] || state.cwd;
    const terminalOpen = s.starting || (live && !state.chatting?.includes(i));
    if (!chatty(p) && s.writing) {
      s.voice.cancel();
      s.writing = false;
    }
    const writing = !terminalOpen && (s.writing || state.chatting?.includes(i));
    if (s.writing && s.project && s.project !== project) s.voice.cancel();
    s.project = project;
    s.chat.root.hidden = !writing;
    s.empty.hidden = !!writing || terminalOpen;
    s.head.hidden = !s.empty.hidden;
    const dock = focus === i && !grid.hidden && !s.head.hidden;
    if (dock && s.head.parentNode !== $("header"))
      $("header").insertBefore(s.head, $("header > .space"));
    if (!dock && s.head.parentNode !== s.el) s.el.prepend(s.head);
    if (writing) {
      s.chat.update(
        p,
        project,
        state.models[p.provider] || [],
        focus === i,
        state.effective?.[i],
      );
      if (!grid.hidden && !s.el.hidden) s.chat.seen();
    }
    const row = $("#agents").children[i];
    const detail = [p.name, p.model || label[p.provider], project].join(" · ");
    row.querySelector("span").textContent = p.name;
    row.querySelector(".run").textContent = state.labels?.[i] || "";
    row.title = detail + " · ⌘" + (i + 1);
    row.classList.toggle("live", live);
    row.classList.toggle("unread", !!s.unread || !!s.ask);
    const id = s.head.querySelector(".identity");
    glyph.set(id.querySelector("span"), p.name);
    id.querySelector(".run").textContent = state.labels?.[i] || "";
    id.title = detail + " · Options";
    const status = s.head.querySelector(".status");
    status.hidden = !live || !s.ask;
    status.textContent = "QUESTION";
    status.title = "Focus prompt";
    s.el.classList.toggle("asking", live && !!s.ask);
    s.empty.querySelector("span").textContent = p.name;
    s.empty.querySelector("button").title =
      (chatty(p) ? "Chat with " : "Start ") + detail;
    // The ? beside each agent's name: lit while any question waits, ringed when it's this agent's.
    const ask = s.head.querySelector(".ask"),
      open = openQuestions(),
      mine = open.filter((m) => m.fromAgent === i).length;
    ask.classList.toggle("unread", !!open.length);
    ask.classList.toggle("mine", !!mine);
    ask.title = ask.ariaLabel = open.length
      ? "Questions · " + open.length + " open" + (mine ? ", " + mine + " from " + p.name : "")
      : "Questions";
    s.head.querySelector(".expand").hidden = focus === i;
    s.head.querySelector(".mic").hidden = writing;
  });
  paint();
}
function close() {
  if (dirtyNote && !confirm("Discard unsaved note edits?")) return false;
  dirtyNote = false;
  stopPreview();
  page = "";
  drawer.hidden = true;
  $("#backdrop").hidden = true;
  $("header").inert = false;
  $("main").inert = false;
  render();
  focusInput(selected);
  return true;
}
// Live pages (usage, control, brain) re-render on every update; keep the
// reader's scroll position unless a different page is being opened.
let sheetKey = "";
function sheet(title, symbol, content) {
  const same = !drawer.hidden && sheetKey === page;
  const keep = same ? drawer.scrollTop : 0;
  sheetKey = page;
  $("main").inert = true;
  $("header").inert = true;
  slots.forEach((s) => {
    s.voice.cancel();
    s.chat.dismiss();
  });
  drawer.hidden = false;
  $("#backdrop").hidden = false;
  drawer.innerHTML =
    '<div class="drawerHead">' +
    icon(symbol) +
    '<h2 id="sheetTitle">' +
    esc(title) +
    '</h2><div class="space"></div>' +
    btn("close", "Close", "x") +
    '</div><div class="content">' +
    content +
    "</div>";
  drawer.querySelector(".drawerHead button").focus({ preventScroll: true });
  drawer.scrollTop = keep;
  if (!same) glyph.sweep($("#sheetTitle"));
  render();
}
function choose(o, values) {
  return values
    .map(
      ([k, v]) =>
        '<option value="' +
        esc(k) +
        '" ' +
        (o === k ? "selected" : "") +
        ">" +
        esc(v) +
        "</option>",
    )
    .join("");
}
function openPage(key) {
  if (page !== key) stopPreview();
  if (key === "projects") {
    page = key;
    return projectPanel();
  }
  if (key === "brain" || key.startsWith("note:")) {
    page = "brain";
    return brainPanel(key.slice(5) || undefined);
  }
  page = key;
  const [name, id] = key.split(":"),
    isNew = name === "edit" && id === "new",
    i = isNew ? "new" : Number(id),
    p = isNew ? draft : state.panes[i];
  if (isNew && !draft) return close();
  if (name === "open") {
    const shelf = state.shelf || [];
    return sheet(
      "Open agent",
      "plus",
      '<button class="command" data-act="newAgent">' +
        icon("plus") +
        "New agent" +
        '<span class="space"></span>' +
        icon("chevron-right") +
        "</button>" +
        (shelf.length
          ? '<div class="section"><h3>Recent</h3></div>' +
            shelf
              .map(
                (q) =>
                  '<div class="row recent"><button class="command" data-act="reopen:' +
                  q.id +
                  '"><span>' +
                  esc(q.name) +
                  '</span><small class="run">' +
                  esc(
                    [q.model || label[kindOf(q)] || q.provider, ...(q.roles || [])].join(" · "),
                  ) +
                  '</small><span class="space"></span><span class="micro">' +
                  ago(q.closedAt || 0) +
                  "</span></button>" +
                  btn("forget:" + q.id, "Forget " + q.name, "trash-2") +
                  "</div>",
              )
              .join("")
          : '<p class="micro">Agents you close wait here with their chats and mail, ready to reopen.</p>'),
    );
  }
  if (name === "edit") {
    sheet(
      isNew ? "New agent" : p.name + " · Settings",
      "sliders-horizontal",
      '<div class="card"><strong>Name</strong><p class="micro">' +
        (isNew
          ? "Teammates will address it by this name. Nothing is created until you press Create agent."
          : "Teammates address it by this name. Runs " + esc(state.labels?.[i] || label[p.provider] || "") + ".") +
        '</p><div class="row nameRow"><input id="agentName" maxlength="24" value="' +
        esc(p.name) +
        '" aria-label="Agent name"><button class="outline" data-act="shuffleName:' +
        i +
        '" title="Suggest a name" aria-label="Suggest a name">' +
        icon("shuffle") +
        "</button></div></div>" +
        '<div class="card"><strong>Roles</strong><p class="micro">Tag what this agent does. Each tag adds its file from Brain/Roles (a few lines) to the agent\'s instructions, and teammates can send work to the tag.</p><div class="chips">' +
        (state.roleTags || [])
          .map(
            (r) =>
              '<button class="chip' +
              (p.roles?.includes(r) ? " on" : "") +
              '" data-act="role:' +
              i +
              ":" +
              r +
              '" aria-pressed="' +
              !!p.roles?.includes(r) +
              '">' +
              esc(r) +
              "</button>",
          )
          .join("") +
        '<button class="chip add" data-act="newRole:' +
        i +
        '">' +
        icon("plus") +
        "New</button></div>" +
        (p.roles?.length && !isNew
          ? '<p class="micro">Edit: ' +
            p.roles
              .map((r) => '<a href="#" data-act="roleFile:' + r + '">' + esc(r) + "</a>")
              .join(" · ") +
            "</p>"
          : "") +
        "</div>" +
        (isNew
          ? ""
          : '<div class="card"><strong>Working folder</strong><p>' +
            esc(state.agentProjects?.[i] || state.cwd) +
            '</p><button data-act="agentProject:' +
            i +
            '">Choose folder…</button><button data-act="agentShared:' +
            i +
            '">Use shared folder</button></div>') +
        '<label>Provider</label><select id="provider">' +
        choose(kindOf(p), Object.entries(label)) +
        '</select><div id="extra"></div><div id="inference"><label for="model">Model</label><select id="model"></select><input id="customModel" aria-label="Custom model ID" placeholder="Model ID" hidden><button id="refreshModels" class="outline full">Refresh model list</button><div class="section"><strong>Reasoning effort</strong><span id="level" class="badge"></span></div><input id="effort" type="range" min="0" step="1" aria-label="Reasoning effort"></div><p id="hint"></p>' +
        (isNew ? "" : '<div class="card" id="wtCard"><strong>Own worktree</strong><p class="micro">Checking…</p></div>') +
        '<div class="card"><strong>Level</strong><p class="micro">Where it sits in the team. It may always hand work to a level below; to its own level or above only if allowed in Settings → Delegation.</p><select id="tier"><option value="">Auto (' +
        (isNew ? "from model" : LEVEL[state.tiers?.[i]] ?? "?") +
        ")</option>" +
        [3, 2, 1]
          .map(
            (t) =>
              '<option value="' +
              t +
              '"' +
              (p.tier === t ? " selected" : "") +
              ">" +
              LEVEL[t] +
              "</option>",
          )
          .join("") +
        '</select></div>' +
        '<button class="primary full" data-act="save:' +
        i +
        '" ' +
        (state.running.includes(i) ? "disabled" : "") +
        ">" +
        (isNew ? "Create agent" : "Save agent") +
        "</button>" +
        (isNew ? "" : '<button class="outline full" data-act="servers">Manage MCP servers</button>'),
    );
    $("#tier").onchange = () =>
      isNew
        ? (draft.tier = Number($("#tier").value) || undefined)
        : act("tier", { i, tier: Number($("#tier").value) || null });
    // Renames apply on Enter or leaving the field; a refused name snaps back.
    const nameBox = $("#agentName");
    nameBox.onkeydown = (e) => e.key === "Enter" && nameBox.blur();
    nameBox.onchange = async () => {
      if (isNew) return (draft.name = nameBox.value.trim());
      try {
        await act("rename", { i, name: nameBox.value });
        $(".sheetTitle span, #drawer h2 span")?.replaceChildren?.(state.panes[i].name + " · Settings");
      } catch {
        nameBox.value = state.panes[i].name;
      }
    };
    if (!isNew) worktreeCard(i);
    const provider = $("#provider"),
      model = $("#model"),
      effort = $("#effort");
    function updateLevels() {
      const choice = (state.models[provider.value] || []).find(
        (m) => m.id === model.value,
      );
      $("#customModel").hidden = model.value !== "__custom__";
      const levels = ["", ...(choice?.levels || [])];
      effort.max = levels.length - 1;
      effort.disabled = levels.length === 1;
      effort.value =
        model.value === p.model ? Math.max(0, levels.indexOf(p.effort)) : 0;
      effort.oninput = () => {
        effort.dataset.level = levels[Number(effort.value)] || "";
        $("#level").textContent = effort.dataset.level || "Default";
        effort.setAttribute("aria-valuetext", $("#level").textContent);
      };
      effort.oninput();
    }
    function populate() {
      const key = provider.value,
        saved = key === kindOf(p) ? p.model : "";
      const options = (state.models[key] || []).map((m) => [m.id, m.label]);
      const harness =
        ["openrouter", "local"].includes(key)
          ? '<label for="harness">Harness</label><select id="harness">' +
            choose(
              p.endpoint && kindOf(p) === key ? p.provider : state.installed.claude ? "claude" : "codex",
              [
                ["claude", "Claude Code" + (state.installed.claude ? "" : " (not installed)")],
                ["codex", "Codex" + (state.installed.codex ? "" : " (not installed)")],
              ],
            ) +
            '</select><p class="micro" id="harnessNote"></p>'
          : "";
      $("#extra").innerHTML =
        harness +
        (key === "openrouter"
          ? '<label for="orKey">OpenRouter API key</label><input id="orKey" type="password" placeholder="' +
            (state.keys?.openrouter ? "Saved in Keychain · paste to replace" : "sk-or-…") +
            '"><p class="micro">Stored encrypted with macOS Keychain. Pick any OpenRouter model ID below with Other model…, for example moonshotai/kimi-k2.</p>'
          : key === "local"
            ? '<label for="olPreset">Server</label><select id="olPreset">' +
              choose(p.endpoint?.preset || "llamacpp", Object.entries(LOCAL).map(([k, v]) => [k, v.name])) +
              '</select><label for="olUrl">Address</label><input id="olUrl" value="' +
              esc(p.endpoint?.url || LOCAL.llamacpp.url) +
              '"><label for="olServe">Start command (optional)</label><input id="olServe" value="' +
              esc(p.endpoint?.serve || "") +
              '" placeholder="' +
              esc(LOCAL[p.endpoint?.preset || "llamacpp"].serve) +
              '"><p class="micro">If nothing answers at the address, Blackseal runs the start command and waits. Pick a model that supports tool calling, and enter the name the server serves with Other model….</p>'
            : key === "command"
              ? '<label for="cmdLine">Command</label><input id="cmdLine" placeholder="aider --model ollama/qwen3-coder" value="' +
                esc(p.command || "") +
                '"><p class="micro">Runs in this agent\'s folder in a terminal, through your login shell. No chat or team tools.</p>'
              : key === "gemini"
                ? '<p class="micro">Runs in a terminal with Blackseal\'s tools. Install with npm i -g @google/gemini-cli and sign in once.</p>'
                : "");
      if (saved && !options.some((o) => o[0] === saved))
        options.push([saved, saved + " (saved)"]);
      model.innerHTML = choose(saved, [
        ["", "Provider default"],
        ...options,
        ["__custom__", "Other model…"],
      ]);
      $("#inference").hidden = key === "shell" || key === "command";
      // What the chosen harness and server mean together.
      const note = () => {
        if (!$("#harnessNote")) return;
        const h = $("#harness").value,
          server = LOCAL[$("#olPreset")?.value];
        $("#harnessNote").textContent =
          HARNESS_NOTE +
          (h === "codex" && server?.codex === "partial"
            ? " " + server.name + "'s Responses API, which Codex needs, is still partial; Claude Code is the safer harness here."
            : h === "codex" && server?.codex === "unknown"
              ? " Codex needs the server's /v1/responses endpoint."
              : h === "codex" && key === "openrouter"
                ? " Codex uses OpenRouter's Responses API (beta)."
                : "");
      };
      if ($("#harness")) $("#harness").onchange = note;
      if ($("#olPreset"))
        $("#olPreset").onchange = () => {
          const v = LOCAL[$("#olPreset").value];
          $("#olUrl").value = v.url;
          $("#olServe").placeholder = v.serve;
          note();
        };
      note();
      $("#hint").textContent = state.running.includes(i)
        ? "End this session to change settings."
        : !state.installed[key]
          ? "CLI missing. Install and sign in first."
          : key === "claude"
            ? "Fable may require usage credits."
            : key === "codex"
              ? "Access depends on your Codex plan."
              : "";
      updateLevels();
    }
    $("#refreshModels").onclick = async () => {
      const selected = model.value;
      const fresh = await act("read");
      state.models = fresh.models;
      populate();
      if ([...model.options].some((o) => o.value === selected))
        model.value = selected;
      updateLevels();
      toast("Model list reloaded from local provider settings.");
    };
    provider.onchange = populate;
    model.onchange = updateLevels;
    populate();
  } else if (name === "servers") {
    const add = state.available.filter(
      (d) =>
        !state.servers.some(
          (s) => (s.original || s.name) === d.name && s.source === d.source,
        ),
    );
    sheet(
      "MCP servers",
      "blocks",
      '<p>Connect tools to individual panes. Selections apply on the next launch. Your provider settings stay intact.</p><button class="primary full" data-act="add">' +
        icon("plus") +
        'Add server</button><div class="card"><div class="row"><h3>Blackseal</h3><span class="badge">Built in</span></div><p>Mailroom delivery and permissioned Mac control on Claude and Codex.</p></div>' +
        state.servers
          .map(
            (s, n) =>
              '<div class="card"><div class="row"><h3>' +
              esc(s.name) +
              '</h3><span class="micro">' +
              esc(s.source || "Local") +
              " · " +
              s.kind +
              '</span><div class="space"></div>' +
              btn("remove:" + n, "Remove from Blackseal", "trash-2") +
              '</div><div class="row" style="margin-top:10px">' +
              state.panes
                .map(
                  (q, k) =>
                    q.removed ? "" : '<button data-act="toggle:' +
                    n +
                    ":" +
                    k +
                    '" ' +
                    (q.provider === "shell" ? "disabled" : "") +
                    ' class="' +
                    (q.enabled.includes(s.name) ? "on" : "") +
                    '">' +
                    (q.enabled.includes(s.name) ? "✓ " : "") +
                    esc(q.name) +
                    "</button>",
                )
                .join("") +
              "</div></div>",
          )
          .join("") +
        (add.length
          ? '<div class="section"><h3>Found on this Mac</h3></div>' +
            add
              .map(
                (s) =>
                  '<div class="card row"><strong>' +
                  esc(s.name) +
                  '</strong><span class="micro">' +
                  esc(s.source) +
                  " · " +
                  s.kind +
                  '</span><div class="space"></div><button data-act="import:' +
                  state.available.indexOf(s) +
                  '">Connect</button></div>',
              )
              .join("")
          : "") +
        "<p>Only enable servers you trust. Local commands run as your Mac user. Native plugins and organization policies may also supply tools.</p>",
    );
  } else if (name === "add") {
    sheet(
      "Add MCP server",
      "plug",
      '<label>Connection</label><select id="kind"><option value="command">Local command</option><option value="url">HTTP endpoint</option><option value="json">Paste JSON</option></select><label>Server name</label><input id="serverName" placeholder="blender"><div id="fields"></div><button class="primary full" data-act="create">Save server</button><p>Saved locally with macOS Keychain-backed encryption. Choose panes after saving.</p>',
    );
    const fields = () => {
      $("#fields").innerHTML =
        $("#kind").value === "command"
          ? '<label>Executable</label><input id="cmd" placeholder="uvx"><label>Arguments · one per line</label><textarea id="args" placeholder="mcp-for-blender"></textarea>'
          : $("#kind").value === "url"
            ? '<label>Server URL</label><input type="password" id="url" placeholder="https://example.org/mcp">'
            : '<label>One server definition or mcpServers block</label><textarea id="json" placeholder=\'{"command":"uvx","args":["mcp-for-blender"]}\'></textarea>';
    };
    $("#kind").onchange = fields;
    fields();
  } else if (name === "mail" || name === "team") {
    const teamInbox = name === "team";
    // Deliveries have no recipient; team mail goes to an agent; questions to the user.
    const list = state.mail.filter((m) =>
      teamInbox ? Number.isInteger(m.to) || m.to === "removed" : m.to == null,
    );
    const open = openQuestions().length;
    const route = (m) =>
      m.from +
      (Number.isInteger(m.to)
        ? " → " + (state.panes[m.to]?.name || m.toName)
        : m.to === "removed"
          ? " → " + (m.toName || "removed agent") + " (removed)"
          : "");
    sheet(
      teamInbox ? "Team Inbox" : "Mailroom",
      teamInbox ? "messages-square" : "inbox",
      (list.length > 6
        ? '<input id="query" placeholder="Search ' +
          (teamInbox ? "messages" : "deliveries") +
          '">'
        : "") +
        (open && !teamInbox
          ? '<button class="banner" data-act="questions">' +
            icon("circle-help") +
            open +
            (open === 1 ? " question" : " questions") +
            " waiting for you</button>"
          : "") +
        '<div id="letters"></div>',
    );
    const letters = () => {
      const q = ($("#query")?.value || "").toLowerCase();
      $("#letters").innerHTML =
        list
          .filter((m) =>
            [m.title, m.body, route(m)].join(" ").toLowerCase().includes(q),
          )
          .map(
            (m) =>
              '<button class="letter' +
              (!m.read ? " unread" : "") +
              '" aria-label="' +
              esc(m.title + (!m.read ? " · Unread" : "")) +
              '" data-act="letter:' +
              m.id +
              '">' +
              (teamInbox
                ? ""
                : '<span class="letterThumb"' +
                  (m.files.length ? ' data-thumb="' + m.id + ':0:96"' : "") +
                  ">" +
                  icon(m.files.length ? "file" : "mail") +
                  "</span>") +
              '<span class="letterText"><span class="letterTop"><b>' +
              esc(m.title) +
              '</b><span class="micro" title="' +
              esc(new Date(m.at).toLocaleString()) +
              '">' +
              ago(m.at) +
              '</span></span><span class="micro">' +
              esc(route(m)) +
              (m.files.length > 1 ? " · " + m.files.length + " files" : "") +
              (teamInbox ? " · " + esc(teamStatus(m)) : "") +
              (teamInbox && m.spent ? " · " + kTokens(m.spent.fresh) + "/" + kTokens(m.spent.of) + " tokens" : "") +
              "</span></span></button>",
          )
          .join("") ||
        '<div class="emptyMail">' +
          icon(teamInbox ? "messages-square" : "inbox") +
          (teamInbox
            ? "<h2>No team messages</h2><p>Messages between agents land here.</p></div>"
            : "<h2>No deliveries yet</h2><p>Ask an agent to use Blackseal deliver. Deliveries stay until you remove them.</p></div>");
      paint();
      fillThumbs();
    };
    if ($("#query")) $("#query").oninput = letters;
    letters();
  } else if (name === "letter") {
    const m = state.mail.find((m) => m.id === id);
    if (!m) return openPage("mail");
    const teamMessage = Number.isInteger(m.to) || m.to === "removed";
    sheet(
      teamMessage ? "Team Message" : "Delivery",
      "mail-open",
      '<button class="back" data-act="' +
        (teamMessage ? "team" : "mail") +
        '">← ' +
        (teamMessage ? "Team Inbox" : "Mailroom") +
        '</button><div class="section"><span class="micro" title="' +
        esc(m.cwd + " · " + new Date(m.at).toLocaleString()) +
        '">' +
        esc(m.from) +
        (teamMessage
          ? " → " +
            esc(state.panes[m.to]?.name || (m.toName || "removed agent") + " (removed)") +
            " · " +
            esc(teamStatus(m))
          : "") +
        " · " +
        ago(m.at) +
        " · " +
        esc(String(m.cwd || "").split("/").pop()) +
        "</span>" +
        btn("copy:" + id, "Copy message", "copy") +
        "</div><h3>" +
        esc(m.title) +
        '</h3><div class="message">' +
        esc(m.body) +
        "</div>" +
        (m.files.length
          ? '<div class="deliverables">' +
            m.files
              .map(
                (f, n) =>
                  '<div class="deliverable"><button class="thumbOpen" title="Open" data-act="openFile:' +
                  id +
                  ":" +
                  n +
                  '"><span class="thumb" data-thumb="' +
                  id +
                  ":" +
                  n +
                  ':320">' +
                  icon("file") +
                  '</span></button><div class="row"><span class="fileName" title="' +
                  esc(f) +
                  '">' +
                  esc(f.split("/").pop().replace(/^\d+-/, "")) +
                  "</span>" +
                  btn("file:" + id + ":" + n, "Show in Finder", "folder-open") +
                  "</div></div>",
              )
              .join("") +
            "</div>"
          : "") +
        '<button class="quiet danger" data-act="archive:' +
        id +
        '">Remove</button>',
    );
    fillThumbs();
    if (!m.read) act("seen", { id });
  } else if (name === "questions") {
    const qs = state.mail.filter((m) => m.kind === "question");
    sheet(
      "Questions",
      "circle-help",
      qs
        .sort((a, b) => !!a.answer - !!b.answer || b.blocking - a.blocking || b.at - a.at)
        .map(
          (q) =>
            '<div class="question' +
            (q.answer ? " answered" : "") +
            '"><div class="row"><span class="micro">' +
            esc(q.from) +
            " · " +
            ago(q.at) +
            "</span>" +
            (q.blocking && !q.answer ? '<span class="badge">Blocking</span>' : "") +
            '</div><div class="message">' +
            esc(q.body) +
            "</div>" +
            (q.answer
              ? '<p class="micro">Answered: ' + esc(q.answer) + "</p>"
              : '<div class="options">' +
                q.options
                  .map(
                    (o, n) =>
                      '<button class="outline" data-act="answer:' +
                      q.id +
                      ":" +
                      n +
                      '">' +
                      esc(o) +
                      "</button>",
                  )
                  .join("") +
                '</div><div class="row"><input id="a-' +
                q.id +
                '" placeholder="Answer ' +
                esc(q.from) +
                '"><button class="primary" data-act="answer:' +
                q.id +
                '">Send</button></div>') +
            "</div>",
        )
        .join("") ||
        '<div class="emptyMail">' +
          icon("circle-help") +
          "<h2>No questions</h2><p>When an agent needs you, its question appears here.</p></div>",
    );
  } else if (name === "task") {
    sheet(
      "New task",
      "send",
      '<textarea id="taskText" rows="6" placeholder="Describe the work. Blackseal picks the agent."></textarea><div class="row"><select id="taskTo"><option value="">Pick for me</option>' +
        state.panes
          .map((q, k) =>
            !q.removed && ["claude", "codex"].includes(q.provider)
              ? '<option value="' + k + '">' + esc(q.name) + "</option>"
              : "",
          )
          .join("") +
        '</select><button class="primary" data-act="route">Send</button></div><div id="routed"></div>',
    );
    $("#taskText").focus();
  } else if (name === "preview") {
    sheet(
      "Live preview",
      "eye",
      '<div class="tabs">' +
        state.panes
          .map(
            (q, k) =>
              q.removed ? "" : '<button class="' +
              (k === i ? "primary" : "outline") +
              '" data-act="preview:' +
              k +
              '">' +
              esc(q.name) +
              "</button>",
          )
          .join("") +
        '</div><p class="micro" id="previewWhere"></p><div id="previews" class="previews"><p>Looking for images, PDFs and pages…</p></div>',
    );
    previewItems = [];
    api.action("preview", { i, on: true }).catch(() => {});
  } else if (name === "usage") {
    const t = state.stats;
    if (!t)
      return sheet(
        "Usage",
        "chart-no-axes-combined",
        "<p>Preparing local usage history…</p>",
      );
    sheet(
      "Usage",
      "chart-no-axes-combined",
      '<div id="trends"></div><p>Local activity since ' +
        new Date(t.since).toLocaleTimeString() +
        ". Includes sessions outside Blackseal. Cached reads count toward input; they are reused context, not newly generated text. This meter makes no model calls.</p>" +
        ["codex", "claude"]
          .map((k) => {
            const v = t[k],
              pct = v.input ? Math.round((v.cached / v.input) * 100) : 0;
            return (
              '<div class="card"><div class="row"><h3>' +
              label[k] +
              '</h3><div class="space"></div><span class="micro">' +
              units(v.calls) +
              ' records</span></div><div class="big">' +
              units(v.input + v.output) +
              '</div><div class="micro">Total tokens</div><div class="track"><div style="width:' +
              pct +
              '%"></div></div><p>' +
              pct +
              "% of input cached</p>" +
              [
                ["Input", v.input],
                ["Cached reads", v.cached],
                ["Uncached input (including cache writes)", v.input - v.cached],
                ["Output", v.output],
              ]
                .map(
                  ([n, x]) =>
                    '<div class="section" style="margin:7px 0"><span>' +
                    n +
                    '</span><span class="micro">' +
                    units(x) +
                    "</span></div>",
                )
                .join("") +
              "</div>"
            );
          })
          .join("") +
        "<p>Limits reflect the last report from each provider and may lag.</p>",
    );
    const target = $("#trends");
    api
      .action("trends")
      .then((data) => {
        if (target.isConnected && data) usageDither.render(target, data);
      })
      .catch(() => {
        target.textContent = "Trend history unavailable.";
      });
  } else if (name === "control") {
    sheet(
      "Mac control",
      "mouse-pointer-2",
      '<p>Grant one agent or the whole organization access to app controls. No screenshots. Apps with custom interfaces may expose limited controls.</p><div class="card"><h3>macOS Accessibility</h3><p>' +
        (state.trusted
          ? "Permission granted on this Mac."
          : "Allow Blackseal in Privacy & Security, then return here.") +
        '</p><button data-act="permissions">Open System Settings</button></div><h3>Grant for 10 minutes</h3><p>Your CLI can send app text to its cloud provider. Blackseal asks before returning inspected content. Approved actions can change other apps. Grant only to a trusted session. Press ⌘⇧Esc to revoke.</p>' +
        '<button class="outline full" data-act="grantAll" ' +
        (!state.trusted ? "disabled" : "") +
        ">Allow all agents for 10 minutes</button><p>Applies across replies and fresh chats until it expires. Inspected content still requires Share once.</p>" +
        state.panes
          .map(
            (q, k) =>
              q.removed ? "" : '<div class="card row"><strong>' +
              esc(q.name) +
              '</strong><div class="space"></div>' +
              (state.access?.scope === "organization" ||
              state.access?.index === k
                ? '<button class="danger" data-act="revoke">Revoke now</button>'
                : '<button data-act="grant:' +
                  k +
                  '" ' +
                  (!state.trusted || q.provider === "shell" ? "disabled" : "") +
                  ">Allow control</button>") +
              "</div>",
          )
          .join("") +
        "<p>You can grant access before starting a chat.</p>",
    );
  } else if (name === "settings") {
    sheet(
      "Workspace settings",
      "settings-2",
      `<div class="card"><h3>Updates</h3><p>${state.build?.commit ? "Installed build " + esc(state.build.commit.slice(0, 7)) + (state.build.builtAt ? " · " + esc(new Date(state.build.builtAt).toLocaleDateString()) : "") + ". " : ""}Pulls the Blackseal checkout from GitHub, builds and tests it in temporary storage, then replaces this app and reopens it. Brain and settings are kept. A failed build changes nothing.</p><button data-act="update" ${state.update ? "disabled" : ""}>${state.update ? esc(state.update.step) : "Check for updates"}</button></div>` +
        `<div class="card"><h3>Delegation</h3><p>Agents may always hand work to a level below them. Allow handing work to the same level or above here. Levels: ${state.panes.map((q, k) => q.removed ? "" : esc(q.name) + " " + (LEVEL[state.tiers?.[k]] ?? "?")).filter(Boolean).join(" · ")}. Change an agent's level in its settings.</p><button data-act="delegateSame">${state.delegateSame ? "Stop same-level delegation" : "Allow same-level delegation"}</button><button data-act="delegateUp">${state.delegateUp ? "Stop delegating upward" : "Allow delegating upward"}</button></div>` +
        `<div class="card"><h3>Esc key</h3><p>Esc closes menus, sheets and expanded panes. It can also stop the agent's reply, as in the CLI.</p><button data-act="escStops">${state.escStops ? "Esc closes only" : "Esc also stops replies"}</button></div>` +
        `<div class="card"><h3>Team wakes</h3><p>A team message wakes an idle Claude or Codex agent for one short turn in its open chat: about 20k new tokens, 8 model calls, 3 minutes. Skipped above 70% of the five-hour plan window. Replies from those turns never wake anyone. New tokens exclude cached context.</p>${wakeStats()}<button data-act="autoWake">${state.autoWake === false ? "Enable team wakes" : "Disable team wakes"}</button></div>` +
        `<div class="card"><h3>Consultations</h3><p>Agent 1 can ask agents 2 and 3 for one short opinion each per turn. Each call uses provider quota. Only the question is passed along.</p><button data-act="consults">${state.consults === false ? "Enable consultations" : "Disable consultations"}</button></div>` +
        '<div class="card"><h3>Local workspace · No Blackseal telemetry</h3><p>New mail stays in memory. Preferences and encrypted MCP settings stay on this Mac. Connected CLIs and servers may send and retain your prompts, files, and approved app data.</p></div><h3>Project folder</h3><p>' +
        esc(state.cwd) +
        '</p><button class="outline full" data-act="folder">Change folder</button><div class="section"><h3>Local providers</h3></div>' +
        ["codex", "claude"]
          .map(
            (k) =>
              '<div class="card row">' +
              label[k] +
              '<div class="space"></div><span class="micro">' +
              (state.installed[k] ? "CLI found" : "Missing") +
              "</span></div>",
          )
          .join("") +
        '<p>Sign in with your provider inside the terminal. Closing the window keeps sessions running. Quitting ends all sessions.</p><div class="section"><h3>Agents</h3></div>' +
        state.panes
          .map(
            (q, k) =>
              q.removed ? "" : '<button class="command" data-act="edit:' +
              k +
              '">' +
              icon("terminal") +
              esc(q.name) +
              " · " +
              label[q.provider] +
              "</button>",
          )
          .join(""),
    );
  } else if (name === "commands" || name === "pane" || name === "agents") {
    const slot = slots[i];
    const live = state.running.includes(i);
    const entries = slot
      ? [
          ...(live || slot.writing
            ? [["show:" + i, "Return to " + p.name]]
            : []),
          ...(!live ? [["start:" + i, "Open terminal"]] : []),
          ...(!live && chatty(p) && !slot.writing
            ? [["chat:" + i, "Open chat"]]
            : []),
          ...(live && !slot.host.hidden
            ? [["attach:" + i, "Insert file path…"]]
            : []),
          ["edit:" + i, "Model and folder"],
          ...(slot.ended ? [["history:" + i, "Last output"]] : []),
          ...(live
            ? [["stop:" + i, slot.writing ? "Stop reply" : "End session"]]
            : []),
          ...(liveCount() > 1 ? [["removeAgent:" + i, "Close panel"]] : []),
        ]
      : name === "agents"
        ? state.panes.flatMap((q, k) => (q.removed ? [] : [["pane:" + k, q.name, sigil(k)]]))
        : [
            ...(!grid.hidden ? [["home", "Switch agent", "⌘0"]] : []),
            ["grid", "All panes", "⌘G"],
            ["agents", "Agents"],
            ["projects", "Projects"],
            ["brain", "Brain"],
            [
              "team",
              "Team Inbox",
              state.mail.filter((m) => Number.isInteger(m.to) && !m.read)
                .length + " unread",
            ],
            ["task", "New task", "auto-delegate"],
            ["addAgent", "Add agent"],
            [
              "questions",
              "Questions",
              openQuestions().length + " open",
            ],
            ["preview:" + (selected ?? 0), "Live preview"],
            ["usage", "Usage"],
            ["servers", "MCP servers"],
            ["control", "Mac control"],
            ["settings", "Settings"],
          ];
    sheet(
      slot ? p.name : name === "agents" ? "Agents" : "Menu",
      slot ? "sliders-horizontal" : "menu",
      entries
        .map(
          ([id, text, end]) =>
            '<button class="command" data-act="' +
            id +
            '">' +
            esc(text) +
            '<span class="space"></span>' +
            (end || icon("chevron-right")) +
            "</button>",
        )
        .join(""),
    );
  }
}
async function dispatch(key) {
  if (key === "grantAll") return act("grant", { all: true });
  const [o, id, k] = key.split(":"),
    i = Number(id),
    s = state.servers[i];
  switch (o) {
    // + opens a picker: reopen a recent agent, or start a draft. Nothing changes until a
    // choice is completed.
    case "addAgent":
      return openPage("open");
    case "newAgent":
      draft = {
        name: await act("suggestNew"),
        provider: state.installed.claude ? "claude" : state.installed.codex ? "codex" : "shell",
        model: "",
        roles: [],
        enabled: [],
      };
      return openPage("edit:new");
    case "reopen":
      await act("reopenAgent", { id });
      return showNewPanel();
    case "forget": {
      const q = (state.shelf || []).find((x) => x.id === id);
      if (q && confirm("Forget " + q.name + "? Its brief is archived; its chats stay on disk."))
        await act("forgetAgent", { id });
      return openPage("open");
    }
    case "removeAgent": {
      const n = state.panes[i]?.name;
      if (
        !confirm(
          "Close " + n + "?" +
            (state.running.includes(i) ? " It's working; closing stops it." : "") +
            " It moves to Recent under +, with its chats and mail.",
        )
      )
        return;
      try {
        await api.action(o, { i });
      } catch (e) {
        return toast(String(e.message || e).replace(/^.*?Error: /, ""));
      }
      return toast("Closed " + n + ". Reopen it from +.");
    }
    case "openFile":
      return act("openFile", { id, n: Number(k) });
    case "answer": {
      const q = state.mail.find((m) => m.id === id);
      const text = k !== undefined ? q?.options[Number(k)] : $("#a-" + id)?.value;
      if (!text?.trim()) return toast("Write an answer first.");
      await act("answer", { id, text });
      return openPage("questions");
    }
    case "route": {
      const text = $("#taskText").value;
      if (!text.trim()) return toast("Describe the task first.");
      const to = $("#taskTo").value;
      $("#routed").innerHTML = '<p class="micro">Picking an agent…</p>';
      try {
        const r = await api.action("route", {
          text,
          ...(to !== "" ? { to: Number(to) } : {}),
        });
        showRouted(r);
        $("#taskText").value = "";
      } catch (e) {
        $("#routed").innerHTML = "";
        toast(String(e.message || e).replace(/^.*?Error: /, ""));
      }
      return;
    }
    case "reassign": {
      try {
        showRouted(await api.action("reassign", { id, to: Number(k) }));
      } catch (e) {
        toast(String(e.message || e).replace(/^.*?Error: /, ""));
      }
      return;
    }
    case "delegateSame":
      await act("delegation", { same: !state.delegateSame });
      return openPage("settings");
    case "delegateUp":
      await act("delegation", { up: !state.delegateUp });
      return openPage("settings");
    case "shuffleName": {
      const box = $("#agentName");
      if (!box) return;
      box.value = await act(id === "new" ? "suggestNew" : "suggestName", { i });
      return box.onchange();
    }
    case "role": {
      if (id === "new") {
        // A draft's tags change in place, so the rest of the form keeps what was typed.
        draft.roles = draft.roles.includes(k) ? draft.roles.filter((r) => r !== k) : [...draft.roles, k];
        const chip = document.querySelector('[data-act="role:new:' + k + '"]');
        chip?.classList.toggle("on", draft.roles.includes(k));
        chip?.setAttribute("aria-pressed", draft.roles.includes(k));
        return;
      }
      const now = state.panes[i].roles || [];
      await act("roles", { i, roles: now.includes(k) ? now.filter((r) => r !== k) : [...now, k] });
      return openPage("edit:" + i);
    }
    case "newRole": {
      // Electron has no prompt(); the chip turns into a field. Enter creates the tag,
      // gives it to this agent and opens its file; Esc or leaving cancels.
      const chip = document.querySelector('[data-act="newRole:' + i + '"]');
      if (!chip) return;
      const box = document.createElement("input");
      box.className = "chip roleInput";
      box.placeholder = "designer";
      box.maxLength = 24;
      box.setAttribute("aria-label", "New role tag");
      chip.replaceWith(box);
      box.focus();
      let busy = false;
      box.onkeydown = async (e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          return id === "new" ? box.replaceWith(chip) : openPage("edit:" + i);
        }
        if (e.key !== "Enter" || busy || !box.value.trim()) return;
        busy = true;
        try {
          const r = await act("createRole", { role: box.value });
          if (id === "new") {
            draft.roles = [...new Set([...draft.roles, r])];
            const chip = document.createElement("button");
            chip.className = "chip on";
            chip.dataset.act = "role:new:" + r;
            chip.textContent = r;
            box.replaceWith(chip);
            return toast("Created " + r + ". Describe it later in Brain → Roles/" + r + ".");
          }
          await act("roles", { i, roles: [...new Set([...(state.panes[i].roles || []), r])] });
          openPage("note:Roles/" + r);
        } catch {
          busy = false;
          box.focus();
        }
      };
      box.onblur = () =>
        !busy &&
        setTimeout(() => {
          if (page !== "edit:" + id || !box.isConnected) return;
          if (id === "new") box.replaceWith(chip);
          else openPage("edit:" + i);
        }, 150);
      return;
    }
    case "roleFile":
      return openPage("note:Roles/" + id);
    case "resolve": {
      const c = conflicts[i];
      if (!c) return;
      await act("route", {
        to: i,
        text:
          "Rebase your branch " + c.branch + " onto " + c.base +
          " and resolve the conflicts in: " + c.files.join(", ") +
          ". Keep both sides' intent, run the project's checks, commit, then tell me it's ready to merge.",
      });
      delete conflicts[i];
      toast("Sent to " + state.panes[i].name);
      return openPage("edit:" + i);
    }
    case "worktreeOn":
    case "worktreeOff":
    case "worktreeMerge": {
      try {
        const r = await api.action(o, { i });
        if (o === "worktreeMerge" && r?.conflict) conflicts[i] = r;
        else if (o === "worktreeMerge") {
          delete conflicts[i];
          toast("Merged into " + r.base + " at " + r.commit);
        }
      } catch (e) {
        toast(String(e.message || e).replace(/^.*?Error: /, ""));
      }
      return openPage("edit:" + i);
    }
    case "previewOpen":
      return act("previewOpen", { i, path: previewItems[Number(k)]?.path });
    case "escStops":
      await act("escStops", { enabled: !state.escStops });
      return openPage("settings");
    case "autoWake":
      await act("autoWake", { enabled: state.autoWake === false });
      return openPage("settings");
    case "consults":
      await act("consults", { enabled: state.consults === false });
      return openPage("settings");
    case "update":
      return act("update");
    case "close":
      return close();
    case "home":
      if (close()) display(null);
      return;
    case "grid":
      if (close()) display(-1);
      return;
    case "show":
      if (close()) display(i);
      return;
    case "enter":
      if (!page || close()) return enter(i);
      return;
    case "chat":
      if (state.running.includes(i) || !close()) return;
      slots[i].writing = true;
      return display(i);
    case "mic":
      return slots[i].chat.root.hidden
        ? slots[i].voice.toggle()
        : slots[i].chat.toggleVoice();
    case "attach": {
      if (!close()) return;
      const term = slots[i].term;
      const paths = await act("chatFiles", { i });
      if (paths.length && term === slots[i].term && !slots[i].host.hidden) {
        term.paste(paths.map(shellQuote).join(" ") + " ");
        term.focus();
      }
      return;
    }
    case "open":
      if (!chatty(state.panes[i])) return launch(i);
      slots[i].writing = true;
      render();
      return focusInput(i);
    case "start":
      return launch(i);
    case "history": {
      const t = slots[i].term.buffer.active;
      const lines = Array.from({ length: t.length }, (_, n) =>
        t.getLine(n).translateToString(true),
      ).join("\n");
      page = "history:" + i;
      return sheet(
        "Last output",
        "history",
        '<div class="message">' + esc(lines) + "</div>",
      );
    }
    case "stop":
      if (
        slots[i].writing ||
        confirm("End this session and its running command?")
      ) {
        close();
        await act("stop", { i });
      }
      return;
    case "zoom":
      if (page && !close()) return;
      if (grid.hidden) return enter(i);
      return zoom(i);
    case "agentProject":
      await act("agentProject", { i });
      return openPage("edit:" + i);
    case "agentShared":
      await act("agentProject", { i, shared: true });
      return openPage("edit:" + i);
    case "organization":
      await act("organization");
      return close();
    case "folder":
      await act("folder");
      close();
      return;
    case "save":
      if (
        $("#model").value === "__custom__" &&
        !$("#customModel").value.trim()
      ) {
        toast("Enter a model ID before saving.");
        return;
      }
      if (id === "new") {
        // The draft becomes an agent only here, in one step; a refusal keeps the form open.
        if ($("#orKey")?.value.trim())
          await act("setKey", { name: "openrouter", key: $("#orKey").value });
        await act("addAgent", {
          name: $("#agentName").value.trim(),
          roles: draft.roles,
          tier: draft.tier,
          model:
            $("#model").value === "__custom__" ? $("#customModel").value.trim() : $("#model").value,
          effort: $("#effort").dataset.level,
          provider: $("#provider").value,
          url: $("#olUrl")?.value.trim(),
          preset: $("#olPreset")?.value,
          harness: $("#harness")?.value,
          serve: $("#olServe")?.value,
          command: $("#cmdLine")?.value,
        });
        draft = null;
        return showNewPanel();
      }
      await act("configure", {
        i,
        model:
          $("#model").value === "__custom__"
            ? $("#customModel").value.trim()
            : $("#model").value,
        effort: $("#effort").dataset.level,
        provider: $("#provider").value,
        url: $("#olUrl")?.value.trim(),
        preset: $("#olPreset")?.value,
        harness: $("#harness")?.value,
        serve: $("#olServe")?.value,
        command: $("#cmdLine")?.value,
      });
      if ($("#orKey")?.value.trim())
        await act("setKey", { name: "openrouter", key: $("#orKey").value });
      return close();
    case "create": {
      let name = $("#serverName").value.trim(),
        c;
      if ($("#kind").value === "command")
        c = {
          command: $("#cmd").value.trim(),
          args: $("#args").value.split("\n").filter(Boolean),
        };
      else if ($("#kind").value === "url") c = { url: $("#url").value.trim() };
      else {
        try {
          c = JSON.parse($("#json").value);
          if (c.mcpServers) {
            name = name || Object.keys(c.mcpServers)[0];
            c = c.mcpServers[name];
          }
        } catch {
          return toast("Check the JSON format.");
        }
      }
      await act("server", { name, config: c });
      return openPage("servers");
    }
    case "import":
      await act("server", state.available[i]);
      return openPage("servers");
    case "toggle":
      await act("toggle", { name: s.name, i: Number(k) });
      return openPage("servers");
    case "remove":
      if (confirm("Remove " + s.name + " from Blackseal?"))
        await act("removeServer", { name: s.name });
      return openPage("servers");
    case "permissions":
      return act("permissions");
    case "grant":
      await act("grant", { i });
      return close();
    case "revoke":
      await act("revoke");
      return close();
    case "file":
      return act("reveal", { id, n: Number(k) });
    case "copy":
      await navigator.clipboard.writeText(
        state.mail.find((m) => m.id === id).body,
      );
      return toast("Copied");
    case "archive":
      const inbox = Number.isInteger(state.mail.find((m) => m.id === id)?.to)
        ? "team"
        : "mail";
      await act("clear", { id });
      return openPage(inbox);
    default:
      openPage(key);
  }
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (b && state) {
    if (page && b.closest("header") && b.id !== "activeControl" && !close())
      return;
    dispatch(b.dataset.act).catch(() => {});
  }
});
for (const k of ["dragover", "drop"])
  document.addEventListener(k, (e) => e.preventDefault());
document.addEventListener(
  "keydown",
  (e) => {
    if (!state || e.isComposing) return;
    if (e.key === "Escape") {
      if (!page && e.target.closest?.(".term")) return;
      const owner = !page && slots.find((s) => s.chat.root.contains(e.target));
      if (owner?.chat.escape()) {
      } else if (page) close();
      else if (slots.some((s) => s.chat.dismiss())) {
      } else if (slots[selected]?.voice.dismiss()) {
      } else if (focus !== -1) zoom(-1);
      else return;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (
      e.metaKey &&
      !e.shiftKey &&
      (e.key === "n" || e.key === "j") &&
      !page &&
      !grid.hidden &&
      !slots[focus < 0 ? selected : focus]?.chat.root.hidden
    ) {
      e.preventDefault();
      const chat = slots[focus < 0 ? selected : focus]?.chat;
      // ⌘N starts a chat, ⌘J opens the list of this agent's chats.
      if (e.key === "n") chat?.newChat();
      else chat?.chats();
      return;
    }
    if (!e.metaKey || dirtyNote) return;
    if (!page && !grid.hidden && e.shiftKey && e.code === "KeyD") {
      const s = slots[selected];
      if (!s.chat.root.hidden) {
        e.preventDefault();
        s.chat.toggleVoice();
      } else if (!s.head.hidden) {
        e.preventDefault();
        s.voice.toggle();
      }
      return;
    }
    const cmd = {
      0: "home",
      g: "grid",
      k: "commands",
      i: "mail",
      ...Object.fromEntries(
        state.panes
          .map((q, k) => [q, k])
          .filter(([q]) => !q.removed)
          .slice(0, 9)
          .map(([, k], n) => [n + 1, "zoom:" + k]),
      ),
    }[e.key];
    if (cmd) {
      e.preventDefault();
      dispatch(cmd).catch(() => {});
    }
  },
  true,
);
api.listen((kind, v) => {
  if (kind === "voice" && !slots[v.i]?.chat.voice(v))
    slots[v.i]?.voice.event(v);
  if (kind === "chat") slots[v.i]?.chat.event(v);
  // A team wake goes to the agent's chat, opening it if it hasn't been opened since
  // launch. A running terminal is never typed into; the message stays unread.
  if (kind === "wake" && slots[v.i]) {
    const s = slots[v.i];
    const terminal =
      s.starting ||
      (state.running.includes(v.i) && !state.chatting?.includes(v.i));
    if (!terminal && chatty(state.panes[v.i])) {
      if (!s.writing) {
        s.writing = true;
        render();
      }
      s.chat.wake(v);
    }
  }
  if (kind === "preview" && page === "preview:" + v.i) showPreviews(v);
  if (kind === "output") slots[v.i]?.term?.write(v.chunk);
  if (kind === "exit") {
    slots[v.i].ended = true;
    suspend(v.i);
    if (v.exitCode)
      toast(state.panes[v.i].name + " exited (" + v.exitCode + ")");
  }
  if (kind === "update" && state) {
    state.update = v;
    if (v) toast(v.step);
    if (page === "settings") openPage(page);
  }
  if (kind === "usage" && state) {
    if (page === "usage" && !state.stats) {
      state.stats = v;
      openPage(page);
    }
    state.stats = v;
  }
  if (kind === "state" && slots.length) {
    const known = new Set(state.mail.filter((m) => m.kind === "question").map((m) => m.id));
    state = v;
    const fresh = openQuestions().filter((q) => !known.has(q.id));
    if (fresh.length)
      toast(fresh[0].from + " has a question · ⌘K → Questions");
    if (fresh.length && page === "questions" && !document.activeElement?.matches?.("input,textarea"))
      openPage("questions");
    if (!reshape()) render();
    if (page === "team" || page === "mail") $("#query")?.oninput?.();
    if (page === "control") openPage(page);
  }
});
// Clicking the name Blackseal, in the header or on the launcher, runs a sweep
// through it.
document.addEventListener("click", (e) => {
  if (!e.target.closest?.(".wordmark, #directory h1")) return;
  setTimeout(() => {
    const name = $("#directory h1").offsetParent
      ? $("#directory h1")
      : $(".wordmark");
    glyph.sweep(name);
  });
});
act("read").then((v) => {
  state = v;
  build();
  // Blackseal opens straight into the workspace; ⌘0 still shows the agent list.
  display(-1);
  document.fonts.ready.then(() => {
    slots.forEach((_, i) => fit(i));
    // Launch: the wordmark sweeps in once the display font is ready.
    setTimeout(() => {
      glyph.sweep($("#directory h1"));
      if ($(".wordmark").offsetParent) {
        wordmarkShown = true;
        glyph.sweep($(".wordmark"));
      }
    }, 350);
  });
});
