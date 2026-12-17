// Chat desk in the Orgtree style, behaving like the CLI underneath: streamed replies,
// thinking lines, tool rows with output and diffs, Enter mid-turn steers the running
// turn, Esc or ■ interrupts, permission prompts inline. The composer keeps pasted text,
// files, quotes and dragged chats as chips you can select and delete as a unit.
(() => {
  const paths = {
    up: "M12 20V4M5 11 12 4 19 11",
    stop: "M7 7H17V17H7Z",
    more: "M5 12h.1M12 12h.1M19 12h.1",
    attach:
      "M20 11 11 20A5.65 5.65 0 0 1 3 12L13 2A4 4 0 0 1 19 8L9 18A2.1 2.1 0 0 1 6 15L15 6",
    mic: "M12 3A3 3 0 0 0 9 6V12A3 3 0 0 0 15 12V6A3 3 0 0 0 12 3ZM5 11A7 7 0 0 0 19 11M12 18V21",
    copy: "M9 9H20V21H9ZM5 15H3V3H14V5",
    grip: "M9 6h.1M15 6h.1M9 12h.1M15 12h.1M9 18h.1M15 18h.1",
    close: "M6 6 18 18M18 6 6 18",
    down: "M6 9 12 15 18 9",
    check: "M5 12 10 17 19 7",
    plus: "M12 5V19M5 12H19",
  };
  const svg = (k) =>
    '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="' +
    (k === "more" || k === "grip" ? 3.6 : 1.8) +
    '"><path d="' +
    paths[k] +
    '"/></svg>';
  const esc = (t) =>
    String(t ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  const btn = (k, label, cls = "") =>
    `<button type="button" class="${cls}" data-c="${k}" aria-label="${label}" title="${label}">${svg(k)}</button>`;
  const lines = (t) =>
    t ? String(t).replace(/\n$/, "").split("\n").length : 0;
  // "3:42 PM" today, "Dec 11, 3:42 PM" otherwise, like a terminal scrollback stamp.
  function clock(at) {
    if (!at) return "";
    const d = new Date(at),
      today = new Date().toDateString() === d.toDateString();
    const time = d.toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    return today
      ? time
      : d.toLocaleDateString([], { month: "short", day: "numeric" }) +
          ", " +
          time;
  }
  const secs = (ms) =>
    ms >= 60000
      ? Math.floor(ms / 60000) + "m " + Math.round((ms % 60000) / 1000) + "s"
      : Math.max(1, Math.round(ms / 1000)) + "s";

  // Thinking and finished turns show a still ring, one of the glyph marks (glyph.js).
  const STILL = () => glyph.mark(8);

  // Small, safe markdown: everything is escaped first, then a few forms are restored.
  function inline(t) {
    return t
      .replace(/\x60([^\x60\n]+)\x60/g, "<code>$1</code>")
      .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
      .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, "$1<i>$2</i>")
      .replace(
        /\[([^\]\n]+)\]\(([^)\s]+)\)/g,
        '<span class="ch-link" title="$2">$1</span>',
      );
  }
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l || "");
  const isRule = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l || "");
  // Split a pipe row into cells; a backslash-escaped pipe stays in the cell.
  const cells = (l) =>
    l
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split(/(?<!\\)\|/)
      .map((c) => c.trim().replace(/\\\|/g, "|"));
  function markdown(src) {
    const out = [];
    const parts = String(src ?? "").split(/^\x60\x60\x60[^\n]*\n?/m);
    parts.forEach((part, n) => {
      if (n % 2) {
        out.push(
          '<pre class="ch-code">' + esc(part.replace(/\n$/, "")) + "</pre>",
        );
        return;
      }
      let list = null;
      const close = () => {
        if (list) out.push("</" + list + ">");
        list = null;
      };
      let para = [];
      const flush = () => {
        if (para.length)
          out.push(
            "<p>" + para.map((l) => inline(esc(l))).join("<br>") + "</p>",
          );
        para = [];
      };
      const lines = part.split("\n");
      for (let k = 0; k < lines.length; k++) {
        const line = lines[k];
        // Codex app directives such as ::browser-complete{…} aren't for reading.
        if (/^::[\w-]+\{.*\}\s*$/.test(line)) continue;
        // GitHub-style table: a pipe row followed by a |---|:--:| separator.
        if (isRow(line) && isRule(lines[k + 1])) {
          flush();
          close();
          const align = cells(lines[k + 1]).map((c) =>
            /^:-+:$/.test(c) ? "center" : /-:$/.test(c) ? "right" : "",
          );
          const row = (l, tag) =>
            "<tr>" +
            cells(l)
              .map(
                (c, x) =>
                  "<" +
                  tag +
                  (align[x] ? ' style="text-align:' + align[x] + '"' : "") +
                  ">" +
                  inline(esc(c)) +
                  "</" +
                  tag +
                  ">",
              )
              .join("") +
            "</tr>";
          let body = "";
          for (k += 2; k < lines.length && isRow(lines[k]); k++)
            body += row(lines[k], "td");
          k--;
          out.push(
            '<div class="ch-table"><table><thead>' +
              row(line, "th") +
              "</thead><tbody>" +
              body +
              "</tbody></table></div>",
          );
          continue;
        }
        const h = /^(#{1,4})\s+(.*)/.exec(line),
          ul = /^\s*[-*•]\s+(.*)/.exec(line),
          ol = /^\s*\d+[.)]\s+(.*)/.exec(line),
          q = /^>\s?(.*)/.exec(line);
        if (h) {
          flush();
          close();
          out.push('<p class="ch-h">' + inline(esc(h[2])) + "</p>");
        } else if (ul || ol) {
          flush();
          const kind = ul ? "ul" : "ol";
          if (list !== kind) {
            close();
            out.push("<" + kind + ">");
            list = kind;
          }
          out.push("<li>" + inline(esc((ul || ol)[1])) + "</li>");
        } else if (q) {
          flush();
          close();
          out.push("<blockquote>" + inline(esc(q[1])) + "</blockquote>");
        } else if (!line.trim()) {
          flush();
          close();
        } else {
          close();
          para.push(line);
        }
      }
      flush();
      close();
    });
    return out.join("");
  }

  let seen = {};
  try {
    seen = JSON.parse(localStorage.getItem("bs-models") || "{}");
  } catch {}
  const modelKey = (p) => p.provider + ":" + (p.model || "");
  // The model line in the chat bar: what the agent actually runs, as the CLI names it.
  function modelName(p, fallback) {
    let m = String(
      seen[modelKey(p)] || p.model || fallback?.model || "",
    ).trim();
    // "gemini-4-hydrogen-low" reads as "hydrogen 4 · low".
    const g = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)(?:-([a-z]+))?$/.exec(m);
    if (g) return g[2] + " " + g[1] + (g[3] ? " · " + g[3] : "");
    if (p.provider !== "claude") return m.replace(/^gpt-/, "") || p.provider;
    const wide = /\[1m\]$/.test(m);
    m = m
      .replace(/\[1m\]$/, "")
      .toLowerCase()
      .replace(/^claude-/, "");
    const r = m.match(
      /^(opus|sonnet|haiku|fable)(?:-(\d{1,2})(?:[-.](\d{1,2})(?!\d))?)?/,
    );
    if (!r) return m || "claude";
    const v = r[2] ? r[2] + (r[3] ? "." + r[3] : "") : "";
    return r[1] + (v ? " " + v : "") + (wide ? " · 1M" : "");
  }

  const CHAT = "application/x-blackseal-chat";

  function mount(el, i, host) {
    const root = document.createElement("div");
    root.className = "ch";
    el.append(root);
    root.innerHTML = `<div class="ch-head"><button type="button" class="ch-title" data-c="chats" aria-haspopup="true" title="All chats · ⌘J"><span class="ch-title-text"></span><span class="ch-count"></span>${svg("down")}</button><span class="ch-space"></span><button type="button" class="ch-new" data-c="new" title="New chat · ⌘N">${svg("plus")}<span>New chat</span></button></div>
 <div class="ch-chats" hidden></div>
 <div class="ch-log" role="log" aria-live="polite"></div>
 <button type="button" class="ch-jump" data-c="jump" hidden aria-label="Jump to latest">${svg("down")}</button>
 <div class="ch-todos" hidden></div><div class="ch-asks"></div>
 <div class="ch-box">
  <div class="ch-input blank" contenteditable="plaintext-only" role="textbox" aria-multiline="true" spellcheck="true"></div>
  <div class="ch-bar">${btn("more", "Chat options")}<button type="button" class="ch-model" data-c="model"></button><span class="ch-mode" hidden title="Plan mode · type /plan to leave">Plan</span><span class="ch-ctx"></span><span class="ch-space"></span>${btn("attach", "Attach files")}${btn("mic", "Dictate · ⌘⇧D", "ch-mic")}${btn("up", "Send", "ch-send")}</div>
  <div class="ch-menu" hidden></div>
 </div>
 <div class="ch-pick" hidden><button type="button" data-c="selCopy">Copy</button><button type="button" data-c="selQuote">Quote</button></div>`;
    const q = (s) => root.querySelector(s),
      log = q(".ch-log"),
      input = q(".ch-input"),
      menu = q(".ch-menu"),
      panel = q(".ch-chats"),
      send = q(".ch-send"),
      jump = q(".ch-jump"),
      pick = q(".ch-pick"),
      mic = q(".ch-mic");
    const conversations = new Map();
    const chips = new Map();
    let p,
      thread,
      active = null,
      ctx,
      levels = [],
      openMenu = "",
      unread = 0,
      chipSeq = 0,
      dictating = null,
      ticker = 0;

    // ------------------------------------------------------------- transcript
    const atBottom = () =>
      log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    const bottom = () => {
      log.scrollTop = log.scrollHeight;
      jump.hidden = true;
    };
    let follow = true;
    log.addEventListener("scroll", () => {
      follow = atBottom();
      jump.hidden = follow;
    });
    const stick = () => {
      if (follow) requestAnimationFrame(bottom);
    };
    const blank = () => ({
      items: [],
      byId: new Map(),
      draft: [],
      fresh: true,
      fast: false,
      todos: [],
      asks: [],
      usage: {},
      status: "",
      started: 0,
      skip: new Set(),
    });
    let quiet = false;
    function item(t, entry) {
      t.items.push(entry);
      if (entry.id) t.byId.set(entry.type + ":" + entry.id, entry);
      entry.at ??= Date.now();
      if (t === thread && !quiet) {
        q(".ch-empty")?.remove();
        draw(entry);
        log.append(entry.el);
        stick();
      }
      return entry;
    }
    function draw(e) {
      const fresh = !e.el;
      if (fresh) {
        e.el = document.createElement("div");
        e.el.className = "ch-row " + e.type;
      }
      const el = e.el;
      if (e.at) el.title = new Date(e.at).toLocaleString();
      if (e.type === "user") {
        el.classList.toggle("pending", !!e.pending);
        el.innerHTML = `<div class="ch-user">${markdown(e.text)}</div><div class="ch-meta">${e.pending ? (e.steer ? "sending into this turn…" : "sending…") : clock(e.at)}</div>${tools()}`;
      } else if (e.type === "assistant") {
        el.innerHTML = `<div class="ch-md">${markdown(e.text)}</div>${tools()}`;
      } else if (e.type === "think") {
        const live = !e.done;
        const label = live
          ? "thinking… " + secs(Date.now() - e.at)
          : "thought for " + (e.ms ? secs(e.ms) : "a moment");
        el.classList.toggle("live", live);
        el.classList.toggle("sealed", !e.text);
        el.innerHTML =
          `<button type="button" class="ch-thought" data-c="toggle" ${e.text ? "" : "disabled"} title="${e.text ? "Show reasoning" : "The model's reasoning isn't shared, only its duration"}">${STILL()}${label}${e.text ? (e.open ? " ▾" : " ▸") : ""}</button>` +
          (e.open && e.text
            ? `<div class="ch-thought-body">${esc(e.text)}</div>`
            : "");
      } else if (e.type === "tool") {
        const body = e.diff?.text || e.output || "";
        const meta = e.diff
          ? `<span class="ch-plus">+${e.diff.plus}</span> <span class="ch-minus">−${e.diff.minus}</span>`
          : e.status === "error"
            ? `<span class="ch-err">⊘ ${esc(e.error || "failed")}</span>`
            : e.lines
              ? `<span class="ch-dim">· ${e.lines} line${e.lines === 1 ? "" : "s"}</span>`
              : "";
        el.classList.toggle("running", e.status === "running");
        el.classList.toggle("failed", e.status === "error");
        el.innerHTML =
          `<button type="button" class="ch-tool" data-c="toggle" ${body ? "" : "disabled"}><span class="ch-dot">●</span> <b>${esc(e.name)}</b> <span class="ch-arg">${esc(e.label || "")}</span> ${meta}</button>` +
          (e.open && body
            ? `<pre class="ch-out${e.diff ? " diff" : ""}">${e.diff ? diffHtml(e.diff.text) : esc(body)}</pre>`
            : "");
      } else if (e.type === "turn") {
        el.innerHTML = `<span class="ch-mark">${STILL()}</span> Worked for ${e.ms ? secs(e.ms) : "a moment"} <span class="ch-dim">· ${clock(e.at)}</span>`;
      } else if (e.type === "todos") {
        el.innerHTML =
          `<div class="ch-tool" aria-hidden="true"><span class="ch-dot">●</span> <b>Update Todos</b></div>` +
          `<div class="ch-list">${checklist(e.list)}</div>`;
      } else if (e.type === "note" || e.type === "error") {
        el.innerHTML = `<span>${esc(e.text)}</span>`;
      }
      function tools() {
        return `<div class="ch-tools">${btn("copy", "Copy")}<span class="ch-grip" draggable="true" title="Drag into another agent's chat">${svg("grip")}</span></div>`;
      }
    }
    const diffHtml = (t) =>
      t
        .split("\n")
        .map(
          (l) =>
            '<span class="' +
            (l.startsWith("@@")
              ? "h"
              : l.startsWith("+")
                ? "a"
                : l.startsWith("-")
                  ? "d"
                  : "") +
            '">' +
            esc(l) +
            "</span>",
        )
        .join("\n");
    function show() {
      log.replaceChildren();
      if (!thread.items.length)
        log.innerHTML = `<div class="ch-empty" aria-hidden="true">${sigil(i)}</div>`;
      for (const e of thread.items) {
        e.el = null;
        draw(e);
        log.append(e.el);
      }
      restoreDraft(thread.draft);
      todos();
      asks();
      bottom();
    }
    // A live line at the end, like the CLI's spinner row.
    // The label stays still; only the glyph strip beside it moves.
    const liveRow = document.createElement("div");
    liveRow.className = "ch-row ch-live";
    liveRow.innerHTML =
      '<span class="ch-spin"></span> <span class="ch-what"></span> <span class="ch-dim"></span>';
    let stopSpin = null;
    function live() {
      const t = thread;
      const busy = active === t;
      if (!busy) {
        liveRow.remove();
        stopSpin?.();
        stopSpin = null;
        clearInterval(ticker);
        ticker = 0;
        return;
      }
      stopSpin ??= glyph.spinner(liveRow.querySelector(".ch-spin"));
      const running = [...t.byId.values()]
        .reverse()
        .find((e) => e.type === "tool" && e.status === "running");
      const what =
        t.status ||
        (running ? running.name + "…" : t.writing ? "Writing…" : "Working…");
      liveRow.querySelector(".ch-what").textContent = what;
      liveRow.querySelector(".ch-dim").textContent =
        "(" + secs(Date.now() - t.started) + " · esc to interrupt)";
      if (liveRow.parentNode !== log || log.lastChild !== liveRow)
        log.append(liveRow);
      if (!ticker)
        ticker = setInterval(() => {
          live();
          for (const e of thread.items)
            if (e.type === "think" && !e.done) draw(e);
        }, 1000);
    }

    // ------------------------------------------------------------ chat bar
    function refresh() {
      const busy = active === thread;
      root.classList.toggle("busy", busy);
      const empty = !text().trim() && !chipsIn().length;
      send.innerHTML = svg(busy && empty ? "stop" : "up");
      send.classList.toggle("stop", busy && empty);
      send.title = busy
        ? empty
          ? "Stop · Esc"
          : "Send into this turn · Enter"
        : "Send · Enter";
      send.setAttribute("aria-label", send.title);
      send.disabled = !busy && empty;
      if (host.keybind) {
        const kbTitle = (base, id) => {
          const c = host.keybind.of(id);
          return c ? base + " · " + host.keybind.fmt(c) : base;
        };
        q(".ch-title").title = kbTitle("All chats", "chats");
        q(".ch-new").title = kbTitle("New chat", "newChat");
        mic.title = kbTitle("Dictate", "dictate");
        mic.setAttribute("aria-label", mic.title);
      }
      input.dataset.placeholder = busy
        ? "Add to this turn…"
        : "Message " + p.name + "…";
      input.classList.toggle(
        "blank",
        !input.textContent && !input.querySelector(".chip"),
      );
      const model = q(".ch-model");
      model.textContent =
        modelName(p, fallback) +
        " · " +
        (p.effort || fallback.effort || "default effort") +
        (thread.fast ? " · fast" : "");
      model.title = "Model and thinking level";
      const u = thread.usage;
      const ctxEl = q(".ch-ctx");
      ctxEl.textContent =
        u.used && u.window
          ? Math.min(100, Math.round((u.used / u.window) * 100)) + "% context"
          : "";
      ctxEl.title = u.used
        ? u.used.toLocaleString() +
          " tokens in context" +
          (u.cost ? " · $" + u.cost.toFixed(2) + " this session" : "")
        : "";
      mic.classList.toggle("on", !!dictating);
      head();
      live();
    }
    // ------------------------------------------------------------ chat list
    const titleOf = (t) =>
      (t.items.find((e) => e.type === "user")?.text || "New chat")
        .replace(/\s+/g, " ")
        .trim();
    // Last real activity; the "Resumed" note added on restore doesn't count.
    const lastAt = (t) =>
      Math.max(
        t.updated || 0,
        t.items.findLast((e) => e.type !== "note")?.at || 0,
      );
    let shownRows = "";
    function head() {
      if (!ctx) return;
      const group = conversations.get(ctx.key);
      q(".ch-title-text").textContent = titleOf(thread);
      const n = group.list.length;
      q(".ch-count").textContent = n > 1 ? n + " chats" : "";
      q(".ch-title").classList.toggle("open", !panel.hidden);
      if (!panel.hidden) chatList();
    }
    // Every chat for this agent, newest first, with when it was last active.
    function chatList() {
      const group = conversations.get(ctx.key);
      const rows = group.list
        .map((t, n) => ({ t, n, at: lastAt(t) }))
        .sort((a, b) => (b.t === active) - (a.t === active) || b.at - a.at)
        .map(({ t, n, at }) => {
          const said = t.items.filter((e) => e.type === "user").length;
          const meta =
            t === active
              ? '<span class="ch-live-dot"></span>Replying…'
              : said
                ? esc(clock(at)) +
                  " · " +
                  said +
                  (said === 1 ? " message" : " messages")
                : "Empty";
          return `<button type="button" class="ch-chat${n === group.current ? " cur" : ""}" data-c="switch:${n}" draggable="true" data-thread="${n}" title="${esc(titleOf(t))}"><span class="ch-chat-name">${esc(titleOf(t))}</span><span class="ch-chat-meta">${meta}</span></button>`;
        })
        .join("");
      // Replies refresh many times a second; rebuild only when the list changes.
      if (rows === shownRows) return;
      shownRows = rows;
      panel.innerHTML = `<div class="ch-chats-top"><b>Chats</b><span class="ch-space"></span><button type="button" data-c="newBrief">From saved brief</button><button type="button" class="ch-new" data-c="new">${svg("plus")}<span>New chat</span></button></div><div class="ch-chats-list">${rows}</div><div class="ch-chats-hint">Drag a chat onto another agent to hand it over.</div>`;
    }
    function toggleChats(open = panel.hidden) {
      panel.hidden = !open;
      shownRows = "";
      menu.hidden = true;
      head();
      if (open) panel.querySelector(".ch-chat.cur")?.focus();
    }
    const checklist = (list) =>
      (list || [])
        .map(
          (t) =>
            `<div class="${esc(t.status)}"><span>${t.status === "completed" ? "☒" : t.status === "in_progress" ? "◼" : "☐"}</span>${esc(t.text)}</div>`,
        )
        .join("");
    // The current checklist stays pinned above the composer while a turn runs.
    function todos() {
      const box = q(".ch-todos");
      const list = thread.todos || [];
      box.hidden =
        active !== thread ||
        !list.length ||
        list.every((t) => t.status === "completed");
      box.innerHTML = checklist(list);
    }
    function asks() {
      q(".ch-asks").innerHTML = thread.asks
        .map(
          (a) =>
            `<div class="ch-ask"><div><b>${esc(a.tool)}</b> <span class="ch-arg">${esc(a.label || "")}</span>${a.detail ? '<div class="ch-dim">' + esc(a.detail) + "</div>" : ""}</div><div class="ch-ask-acts"><button type="button" data-allow="${esc(a.id)}">Allow</button><button type="button" data-deny="${esc(a.id)}">Deny</button></div></div>`,
        )
        .join("");
    }

    // --------------------------------------------------------------- events
    function event({ kind, value, at }, t = active) {
      const when = at ?? Date.now();
      if (kind === "model") {
        seen[modelKey(p)] = value;
        try {
          localStorage.setItem("bs-models", JSON.stringify(seen));
        } catch {}
        return refresh();
      }
      if (!t) return;
      const find = (type, id) => t.byId.get(type + ":" + id);
      if (kind === "user")
        item(t, { type: "user", text: value.text, sent: value.text, at: when });
      else if (kind === "turn")
        item(t, { type: "turn", ms: value.ms, at: when });
      else if (kind === "text") {
        let e = find("assistant", value.id);
        if (!e)
          e = item(t, { type: "assistant", id: value.id, text: "", at: when });
        e.text = value.delta != null ? e.text + value.delta : value.text;
        t.writing = true;
        repaint(t, e);
      } else if (kind === "think") {
        let e = find("think", value.id);
        if (!e)
          e = item(t, {
            type: "think",
            id: value.id,
            text: "",
            at: when,
          });
        if (value.delta != null) e.text += value.delta;
        if (value.done) {
          if (value.text) e.text = value.text;
          e.done = true;
          e.ms = value.ms ?? Date.now() - e.at;
        }
        t.writing = false;
        repaint(t, e);
      } else if (kind === "tool") {
        // Checklist updates show as the checklist itself, as in the CLI.
        if (/^(TodoWrite|update_plan)$/.test(value.name || ""))
          t.skip.add(value.id);
        if (t.skip.has(value.id)) return;
        let e = find("tool", value.id);
        if (!e)
          e = item(t, {
            type: "tool",
            id: value.id,
            name: value.name || "tool",
            status: "running",
            output: "",
            at: when,
          });
        if (value.append != null)
          e.output = (e.output + value.append).slice(-20000);
        else
          for (const k of [
            "name",
            "label",
            "status",
            "output",
            "lines",
            "diff",
            "error",
          ])
            if (value[k] != null && value[k] !== "") e[k] = value[k];
        t.writing = false;
        repaint(t, e);
      } else if (kind === "todos") {
        t.todos = value;
        item(t, { type: "todos", list: value, at: when });
        if (t === thread) todos();
      } else if (kind === "landed") {
        const e = t.items.find(
          (x) => x.type === "user" && x.pending && same(x.sent, value.text),
        );
        if (e) {
          e.pending = false;
          repaint(t, e);
        }
      } else if (kind === "ask") {
        t.asks.push(value);
        if (t === thread) asks();
        if (el.hidden) host.unread(i, ++unread);
      } else if (kind === "asked") {
        t.asks = t.asks.filter((a) => String(a.id) !== String(value.id));
        if (t === thread) asks();
      } else if (kind === "usage") {
        t.usage = {
          ...t.usage,
          ...Object.fromEntries(
            Object.entries(value).filter(([, v]) => v != null),
          ),
        };
      } else if (kind === "status") t.status = value;
      else if (kind === "note")
        item(t, { type: "note", text: value, at: when });
      else if (kind === "error") {
        t.failed = true;
        item(t, { type: "error", text: value });
      } else if (kind === "done") {
        const v = value || {};
        if (v.error) item(t, { type: "error", text: v.error });
        if (v.stopped) item(t, { type: "note", text: "Interrupted" });
        for (const e of t.items)
          if (e.type === "think" && !e.done) {
            e.done = true;
            e.ms = Date.now() - e.at;
            repaint(t, e);
          }
        for (const e of t.items)
          if (e.type === "tool" && e.status === "running") {
            e.status = v.stopped ? "error" : "done";
            if (v.stopped) e.error = "interrupted";
            repaint(t, e);
          }
        // Messages that never reached the model go back into the composer, as in the CLI.
        // Team messages are re-sent by Blackseal itself, so only the user's own text returns.
        const dropped = t.items.filter((e) => e.type === "user" && e.pending && e.wake);
        if (dropped.length) {
          t.items = t.items.filter((e) => !dropped.includes(e));
          for (const e of dropped) e.el?.remove();
        }
        const lost = t.items.filter((e) => e.type === "user" && e.pending);
        if (lost.length) {
          t.items = t.items.filter((e) => !lost.includes(e));
          for (const e of lost) e.el?.remove();
          const back = lost.map((e) => e.sent).join("\n\n");
          t.draft = [
            { t: "text", v: back },
            ...(t.draft.length ? [{ t: "text", v: "\n" }, ...t.draft] : []),
          ];
          if (t === thread) restoreDraft(t.draft);
        }
        if (t.started) item(t, { type: "turn", ms: Date.now() - t.started });
        t.asks = [];
        t.status = "";
        t.writing = false;
        if (t === thread) asks();
        active = null;
        if (t === thread) todos();
        if (el.hidden || !document.hasFocus()) host.unread(i, ++unread);
      }
      if (t === thread) refresh();
    }
    const same = (a, b) =>
      String(a || "").trim() === String(b || "").trim() ||
      String(b || "")
        .trim()
        .endsWith(String(a || "").trim());
    let painting = new Set(),
      frame = 0;
    function repaint(t, e) {
      if (t !== thread) return;
      painting.add(e);
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        for (const x of painting) if (x.el) draw(x);
        painting = new Set();
        if (liveRow.parentNode === log) log.append(liveRow);
        stick();
      });
    }

    // -------------------------------------------------------------- composer
    function chip(kind, label, value, title) {
      const id = ++chipSeq;
      chips.set(id, { kind, label, value });
      const s = document.createElement("span");
      s.className = "chip " + kind;
      s.contentEditable = "false";
      s.dataset.chip = id;
      s.title =
        title || (kind === "paste" ? "Double-click to edit as text" : label);
      s.innerHTML = `${esc(label)}<button type="button" tabindex="-1" data-x="${id}" aria-label="Remove">${svg("close")}</button>`;
      return s;
    }
    function place(node) {
      input.focus();
      const sel = getSelection();
      let r = sel.rangeCount ? sel.getRangeAt(0) : null;
      if (!r || !input.contains(r.commonAncestorContainer)) {
        r = document.createRange();
        r.selectNodeContents(input);
        r.collapse(false);
      }
      r.deleteContents();
      r.insertNode(node);
      const space = document.createTextNode(" ");
      node.after(space);
      r.setStartAfter(space);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
      changed();
    }
    function insertText(t) {
      input.focus();
      if (!document.execCommand("insertText", false, t))
        place(document.createTextNode(t));
      changed();
    }
    // Parts in document order: text runs and chips.
    function parts() {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 3) out.push({ t: "text", v: c.nodeValue });
          else if (c.dataset?.chip) {
            const x = chips.get(+c.dataset.chip);
            if (x) out.push({ t: "chip", ...x });
          } else if (c.classList?.contains("ch-dictation")) continue;
          else if (c.nodeName === "BR") out.push({ t: "text", v: "\n" });
          else {
            if (c.nodeName === "DIV" && out.length)
              out.push({ t: "text", v: "\n" });
            walk(c);
          }
        }
      };
      walk(input);
      return out;
    }
    const text = () =>
      parts()
        .filter((x) => x.t === "text")
        .map((x) => x.v)
        .join("");
    const chipsIn = () => parts().filter((x) => x.t === "chip");
    function restoreDraft(draft) {
      input.replaceChildren();
      for (const x of draft || [])
        input.append(
          x.t === "text"
            ? document.createTextNode(x.v)
            : chip(x.kind, x.label, x.value),
        );
      changed(false);
    }
    function changed(save = true) {
      if (save && thread) thread.draft = parts();
      refresh();
    }
    // The message the model receives: chips expand in place.
    function compose(list) {
      const images = [];
      const body = list
        .map((x) => {
          if (x.t === "text") return x.v;
          if (x.kind === "paste") return x.value;
          if (x.kind === "quote")
            return (
              "\n" +
              x.value
                .split("\n")
                .map((l) => "> " + l)
                .join("\n") +
              "\n"
            );
          if (x.kind === "chat")
            return (
              "\n[Shared from " +
              x.value.from +
              "]\n" +
              x.value.text +
              "\n[End of shared " +
              x.value.what +
              "]\n"
            );
          if (x.kind === "file") {
            if (/\.(png|jpe?g|gif|webp)$/i.test(x.value)) images.push(x.value);
            return x.value;
          }
          return "";
        })
        .join("")
        .replace(/[ \t]+\n/g, "\n")
        .trim();
      // What the transcript shows: chips stay short.
      const shown = list
        .map((x) => (x.t === "text" ? x.v : "\x60" + x.label + "\x60"))
        .join("")
        .trim();
      return { body, shown, images };
    }
    // given: a message Blackseal sends on the agent's behalf (a team wake), not the draft.
    // /plan toggles plan mode for this agent (Claude and Codex); "/plan <text>" turns it
    // on and sends the text. No button: the label beside the context meter shows it.
    let planOn = false;
    async function setPlan(on) {
      try {
        const r = await host.plan?.(i, on);
        planOn = !!r?.plan;
      } catch (e) {
        host.note(String(e.message || e));
      }
      q(".ch-mode").hidden = !planOn;
      host.note(planOn ? "Plan mode on" : "Plan mode off");
    }
    async function submit(given) {
      const list = given ? null : parts();
      let { body, shown, images } = given || compose(list);
      if (!body) return false;
      const slash = !given && /^\/plan(?:\s+([\s\S]*))?$/.exec(body);
      if (slash) {
        if (!slash[1]?.trim()) {
          input.replaceChildren();
          thread.draft = [];
          await setPlan(!planOn);
          return true;
        }
        if (!planOn) await setPlan(true);
        body = slash[1].trim();
        shown = shown.replace(/^\/plan\s+/, "");
      }
      const t = thread;
      const steer = active === t;
      if (active && active !== t) {
        if (!given) host.note("Another chat in this agent is replying.");
        return false;
      }
      const entry = item(t, {
        type: "user",
        text: shown,
        sent: body,
        pending: true,
        steer,
        ...(given?.wake ? { wake: given.wake } : {}),
      });
      if (!given) {
        input.replaceChildren();
        t.draft = [];
      }
      follow = true;
      bottom();
      if (!steer) {
        active = t;
        t.started = Date.now();
        t.failed = false;
      }
      refresh();
      try {
        const sent = await host.send({
          i,
          text: body,
          cwd: ctx.cwd,
          provider: p.provider,
          model: p.model,
          thread: conversations.get(ctx.key).current,
          fresh: t.fresh,
          resume: t.resume,
          fast: t.fast,
          images,
          ...(given?.wake ? { wake: given.wake } : {}),
        });
        // sent.following: the conversation is finishing a turn in the background; its
        // progress streams into this chat and the message goes once that turn ends.
        if (sent?.following && !steer) t.started = Date.now();
        t.fresh = false;
        return true;
      } catch (e) {
        entry.pending = false;
        t.items = t.items.filter((x) => x !== entry);
        entry.el?.remove();
        if (!given) {
          t.draft = list;
          if (t === thread) restoreDraft(list);
        }
        host.note(String(e.message || e).replace(/^.*?Error: /, ""));
        if (!steer) active = null;
        refresh();
        return false;
      }
    }
    // A team message for this agent: it goes into the open conversation, after that
    // conversation's earlier session has been restored, so the agent keeps its context.
    async function wake({ id, text, shown }) {
      if (!p || !["claude", "codex", "antigravity"].includes(p.provider)) return false;
      await conversations.get(ctx.key)?.ready;
      return submit({ body: text, shown, images: [], wake: id });
    }

    // ---------------------------------------------------------- conversations
    // A chat whose session is mid-turn in the background shows that turn live, right
    // here; the reply streams in and the chat stays usable.
    async function followIfBackground(t) {
      if (!t?.resume || p.provider !== "claude" || active) return;
      let r = null;
      try {
        r = await host.follow?.(i, t.resume);
      } catch {}
      if (!r || active) return;
      if (r.history) {
        t.items = [];
        t.byId = new Map();
        fill(t, r.history, false);
      }
      if (!r.following) {
        if (t === thread) show();
        return refresh();
      }
      active = t;
      t.started = Date.now();
      t.failed = false;
      if (t === thread) show();
      refresh();
    }
    function chooseThread(n, brief = "") {
      const group = conversations.get(ctx.key);
      if (n !== -1 && group.list[n]) followIfBackground(group.list[n]);
      if (n === -1) {
        n = group.list.length;
        const next = blank();
        if (brief)
          next.draft = [
            { t: "text", v: "Continue from this saved brief:\n\n" },
            {
              t: "chip",
              kind: "paste",
              label: "Saved brief · " + lines(brief) + " lines",
              value: brief,
            },
          ];
        group.list.push(next);
      }
      group.current = n;
      thread = group.list[n];
      menu.hidden = true;
      panel.hidden = true;
      show();
      refresh();
      input.focus();
    }
    let fallback = {};
    function update(next, cwd, options, expanded, defaults) {
      fallback = defaults || {};
      const key = JSON.stringify([cwd, next.provider, next.model]);
      const changedKey = key !== ctx?.key;
      p = next;
      ctx = { key, cwd };
      levels = options.find((o) => o.id === p.model)?.levels || [];
      if (!levels.length)
        levels =
          p.provider === "claude"
            ? ["low", "medium", "high", "xhigh", "max"]
            : ["low", "medium", "high"];
      if (!conversations.has(key)) {
        const fresh = { list: [blank()], current: 0 };
        conversations.set(key, fresh);
        // Bring back the agent's earlier session, from chat or the terminal.
        fresh.ready = host
          .history?.(i)
          .then((h) => h && restore(fresh, h))
          .catch(() => {});
      }
      const group = conversations.get(key);
      thread = group.list[group.current];
      input.setAttribute("aria-label", "Message " + p.name);
      if (changedKey) {
        menu.hidden = true;
        show();
      }
      refresh();
    }
    function fill(t, h, note = true) {
      quiet = true;
      try {
        for (const ev of h.events || []) event(ev, t);
      } finally {
        quiet = false;
      }
      if (h.usage) t.usage = { ...h.usage };
      t.todos = [];
      t.fresh = false;
      t.resume = h.id;
      t.updated = h.updated;
      if (note)
        item(t, {
          type: "note",
          text: "Resumed · last active " + clock(h.updated),
        });
    }
    function restore(group, h) {
      const t = group.list[0];
      if (t.items.length || t.resume || active === t || group.list.length > 1)
        return;
      if (h.model) event({ kind: "model", value: h.model });
      // Saved chats come back in their places, so each keeps its session; the newest opens.
      if (h.threads?.length) {
        const list = h.threads.map((x) => {
          const n = blank();
          fill(n, x);
          return n;
        });
        let newest = 0;
        h.threads.forEach((x, n) => {
          if (x.updated > h.threads[newest].updated) newest = n;
        });
        list[newest].draft = t.draft;
        group.list = list;
        group.current = newest;
        if (thread === t) thread = list[newest];
      } else if (h.id) fill(t, h);
      else return;
      if (group === conversations.get(ctx.key)) {
        show();
        refresh();
        // Opened before its chats loaded: check now whether one is running in the background.
        if (!root.hidden && root.offsetParent) followIfBackground(thread);
      }
    }
    const transcript = (t) =>
      t.items
        .filter((e) => e.type === "user" || e.type === "assistant")
        .map((e) =>
          e.type === "user"
            ? "User: " + (e.sent || e.text)
            : p.name + ": " + e.text,
        )
        .join("\n\n");
    function popup(k) {
      if (openMenu === k && !menu.hidden) {
        menu.hidden = true;
        return;
      }
      openMenu = k;
      const group = conversations.get(ctx.key);
      const busy = !!active;
      panel.hidden = true;
      head();
      const items =
        k === "model"
          ? [
              ...levels.map((l) => [
                "level:" + l,
                (p.effort === l ? "✓ " : "") + l,
              ]),
              ["level:", (!p.effort ? "✓ " : "") + "CLI default"],
              [
                "bolt",
                (thread.fast ? "✓ " : "") +
                  "Fast mode" +
                  (host.keybind?.of("fastMode")
                    ? " · " + host.keybind.fmt(host.keybind.of("fastMode"))
                    : host.keybind
                      ? ""
                      : " · ⌥F"),
              ],
              ["config", "Model and folder…"],
            ]
          : [
              ["attach", "Attach files…"],
              ["terminal", "Interactive terminal"],
              ...(busy ? [["stop", "Interrupt · Esc"]] : []),
            ];
      menu.dataset.menu = k;
      menu.innerHTML = items
        .map(
          ([id, label]) =>
            `<button type="button" data-c="${esc(id)}" ${busy && !["attach", "stop", "config", "terminal"].includes(id) ? "disabled" : ""}>${esc(label)}</button>`,
        )
        .join("");
      menu.hidden = false;
    }

    // --------------------------------------------------------------- clicks
    root.addEventListener("click", async (e) => {
      const x = e.target.closest("[data-x]");
      if (x) {
        e.preventDefault();
        chips.delete(+x.dataset.x);
        x.parentElement.remove();
        return changed();
      }
      const c = e.target.closest(".chip");
      if (c && input.contains(c)) {
        const r = document.createRange();
        r.selectNode(c);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        return;
      }
      const allow = e.target.closest("[data-allow],[data-deny]");
      if (allow) {
        const id = allow.dataset.allow ?? allow.dataset.deny;
        const a = thread.asks.find((x) => String(x.id) === id);
        if (a) host.answer?.(i, a.id, allow.dataset.allow != null);
        return;
      }
      const b = e.target.closest("button[data-c]");
      if (!b) return;
      const k = b.dataset.c;
      if (k === "toggle") {
        const row = b.closest(".ch-row");
        const entry = thread.items.find((x) => x.el === row);
        if (entry) {
          entry.open = !entry.open;
          draw(entry);
        }
        return;
      }
      if (k === "copy") {
        const row = b.closest(".ch-row");
        const entry = thread.items.find((x) => x.el === row);
        try {
          await navigator.clipboard.writeText(entry?.sent || entry?.text || "");
          b.innerHTML = svg("check");
          setTimeout(() => (b.innerHTML = svg("copy")), 1200);
        } catch {
          host.note("Copy unavailable");
        }
        return;
      }
      if (k === "selCopy" || k === "selQuote") {
        const s = String(getSelection());
        pick.hidden = true;
        if (k === "selCopy") {
          try {
            await navigator.clipboard.writeText(s);
            host.note("Copied");
          } catch {}
        } else if (s.trim())
          place(
            chip(
              "quote",
              "Quote · " +
                lines(s.trim()) +
                " line" +
                (lines(s.trim()) === 1 ? "" : "s"),
              s.trim(),
            ),
          );
        return;
      }
      if (k === "more" || k === "model") return popup(k);
      if (k === "chats") return toggleChats();
      menu.hidden = true;
      if (k === "jump") return bottom();
      // Replies stream to the chat that sent them, so reading another chat meanwhile is safe.
      if (k?.startsWith("switch:")) chooseThread(Number(k.split(":")[1]));
      if (k === "config") host.settings(i);
      if (k === "terminal") host.terminal(i);
      if (k === "stop") host.stop(i);
      if (k === "mic") return toggleVoice();
      if (k === "up") {
        if (active === thread && !text().trim() && !chipsIn().length)
          host.stop(i);
        else submit();
      }
      if (k === "attach") {
        let selected;
        try {
          selected = await host.files(i);
        } catch {
          return;
        }
        for (const f of selected || []) place(fileChip(f));
      }
      if (k === "bolt" && !active) {
        thread.fast = !thread.fast;
        host.note(
          thread.fast ? "Fast mode on · uses more quota" : "Fast mode off",
        );
        refresh();
      }
      if (k?.startsWith("level:") && !active) host.effort(i, k.slice(6));
      // A new chat can be opened while another replies; it sends once that reply ends.
      if (k === "new" || k === "newBrief") {
        let saved = "";
        if (k === "newBrief") {
          try {
            saved = (await host.brief(i)).text;
          } catch (error) {
            host.note(error.message);
            return;
          }
        }
        chooseThread(-1, saved);
      }
    });
    input.addEventListener("dblclick", (e) => {
      const c = e.target.closest(".chip.paste,.chip.quote");
      if (!c) return;
      const x = chips.get(+c.dataset.chip);
      if (!x) return;
      chips.delete(+c.dataset.chip);
      c.replaceWith(document.createTextNode(x.value));
      changed();
    });
    document.addEventListener("pointerdown", (e) => {
      if (!e.target.closest?.(".ch-menu,[data-c=more],[data-c=model]"))
        menu.hidden = true;
      if (!panel.hidden && !e.target.closest?.(".ch-chats,[data-c=chats]"))
        toggleChats(false);
      if (!e.target.closest?.(".ch-pick")) pick.hidden = true;
    });

    // ----------------------------------------------------- typing and paste
    input.addEventListener("input", () => changed());
    input.addEventListener("keydown", (e) => {
      if (
        host.keybind
          ? host.keybind.match(e, "fastMode")
          : e.altKey && e.code === "KeyF"
      ) {
        e.preventDefault();
        if (!active) {
          thread.fast = !thread.fast;
          host.note(
            thread.fast ? "Fast mode on · uses more quota" : "Fast mode off",
          );
          refresh();
        }
        return;
      }
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        if (e.shiftKey) insertText("\n");
        else submit();
      }
    });
    const big = (t) => lines(t) > 8 || t.length > 800;
    input.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files || [])];
      e.preventDefault();
      if (files.length) return take(files);
      const t = (e.clipboardData?.getData("text/plain") || "").replace(
        /\r\n?/g,
        "\n",
      );
      if (!t) return;
      if (big(t)) place(chip("paste", "Pasted · " + lines(t) + " lines", t));
      else insertText(t);
    });

    // ------------------------------------------------ files and dragged chats
    const fileChip = (f) => chip("file", f.split("/").pop(), f, f);
    const stamp = (type) =>
      "screenshot-" +
      new Date(Date.now() - new Date().getTimezoneOffset() * 6e4)
        .toISOString()
        .slice(0, 19)
        .replace(/[T:]/g, "-") +
      "." +
      ((type || "").split("/")[1] || "png").replace("jpeg", "jpg");
    async function take(list) {
      const paths = [],
        blobs = [];
      for (const f of list) {
        const where = host.pathFor?.(f) || "";
        if (where) paths.push(where);
        else
          blobs.push({
            name: f.name && f.name !== "image.png" ? f.name : stamp(f.type),
            data: new Uint8Array(await f.arrayBuffer()),
          });
      }
      let got;
      try {
        got = host.drop
          ? await host.drop(i, { paths, blobs })
          : [...paths, ...blobs.map((b) => b.name)];
      } catch {
        return;
      }
      for (const f of got || []) place(fileChip(f));
    }
    root.addEventListener("dragstart", (e) => {
      const grip = e.target.closest?.(".ch-grip");
      const row = e.target.closest?.("[data-thread]");
      let payload;
      if (grip) {
        const entry = thread.items.find(
          (x) => x.el === grip.closest(".ch-row"),
        );
        if (!entry) return;
        payload = {
          from: p.name,
          what: entry.type === "user" ? "message" : "reply",
          text: entry.sent || entry.text,
        };
        e.dataTransfer.setDragImage(entry.el, 12, 12);
      } else if (row) {
        const t = conversations.get(ctx.key).list[+row.dataset.thread];
        if (!t) return;
        payload = { from: p.name, what: "chat", text: transcript(t) };
      } else return;
      e.dataTransfer.effectAllowed = "copy";
      e.dataTransfer.setData(CHAT, JSON.stringify(payload));
      e.dataTransfer.setData("text/plain", payload.text);
    });
    let over = 0;
    const accepts = (e) => {
      const types = [...(e.dataTransfer?.types || [])];
      return (
        !root.hidden &&
        (types.includes("Files") ||
          types.includes(CHAT) ||
          types.includes("text/plain"))
      );
    };
    el.addEventListener("dragenter", (e) => {
      if (!accepts(e)) return;
      e.preventDefault();
      if (!over++) root.classList.add("drop");
    });
    el.addEventListener("dragover", (e) => {
      if (!accepts(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    });
    const leave = () => {
      over = 0;
      root.classList.remove("drop");
    };
    el.addEventListener("dragleave", (e) => {
      if (accepts(e) && --over <= 0) leave();
    });
    el.addEventListener("drop", (e) => {
      if (!accepts(e)) return;
      e.preventDefault();
      leave();
      const chat = e.dataTransfer.getData(CHAT);
      if (chat) {
        try {
          const v = JSON.parse(chat);
          const n = lines(v.text);
          return place(
            chip(
              "chat",
              v.from +
                " · " +
                v.what +
                " · " +
                n +
                " line" +
                (n === 1 ? "" : "s"),
              v,
              v.text.slice(0, 400),
            ),
          );
        } catch {
          return;
        }
      }
      if (e.dataTransfer.files.length) return take([...e.dataTransfer.files]);
      const t = e.dataTransfer.getData("text/plain");
      if (t)
        big(t)
          ? place(chip("paste", "Dropped · " + lines(t) + " lines", t))
          : insertText(t);
    });

    // ----------------------------------------------------- selection pill
    log.addEventListener("mouseup", () =>
      setTimeout(() => {
        const s = getSelection();
        if (
          s.isCollapsed ||
          !s.rangeCount ||
          !log.contains(s.anchorNode) ||
          !String(s).trim()
        )
          return (pick.hidden = true);
        const r = s.getRangeAt(0).getBoundingClientRect(),
          box = root.getBoundingClientRect();
        pick.hidden = false;
        pick.style.left =
          Math.max(
            8,
            Math.min(
              box.width - pick.offsetWidth - 8,
              r.right - box.left - pick.offsetWidth / 2,
            ),
          ) + "px";
        pick.style.top =
          Math.max(4, r.top - box.top - pick.offsetHeight - 6) + "px";
      }),
    );
    log.addEventListener("scroll", () => (pick.hidden = true));

    // ---------------------------------------------------------- dictation
    function toggleVoice() {
      if (dictating) {
        dictating.done = true;
        host.voice?.("voiceStop").catch(() => cancelVoice());
        return;
      }
      const span = document.createElement("span");
      span.className = "ch-dictation";
      span.contentEditable = "false";
      span.textContent = "listening…";
      place(span);
      dictating = { span };
      refresh();
      host.voice?.("voiceStart").catch(() => cancelVoice());
    }
    function cancelVoice() {
      if (!dictating) return;
      if (!dictating.done) host.voice?.("voiceCancel").catch(() => {});
      dictating.span.remove();
      dictating = null;
      refresh();
    }
    function voice(v) {
      if (!dictating) return false;
      const clean = (s) =>
        String(s || "").replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ");
      if (v.kind === "partial")
        dictating.span.textContent = clean(v.text) || "listening…";
      if (v.kind === "final") {
        const t = clean(v.text).trim();
        const span = dictating.span;
        dictating = null;
        if (t) span.replaceWith(document.createTextNode(t + " "));
        else span.remove();
        changed();
        input.focus();
      }
      if (v.kind === "cancel" || v.kind === "error") {
        if (v.kind === "error" && v.text) host.note(v.text);
        dictating.done = true;
        cancelVoice();
      }
      return true;
    }

    return {
      root,
      newChat: () => chooseThread(-1),
      opened: () => followIfBackground(thread),
      chats: () => toggleChats(),
      insert: (t) => insertText(t),
      dismiss: () => {
        if (!pick.hidden) {
          pick.hidden = true;
          return true;
        }
        if (!panel.hidden) {
          toggleChats(false);
          return true;
        }
        if (menu.hidden) return false;
        menu.hidden = true;
        return true;
      },
      // Esc: close a menu, cancel dictation, then interrupt the turn (as in the CLI).
      escape() {
        if (!panel.hidden) toggleChats(false);
        else if (!menu.hidden) menu.hidden = true;
        else if (!pick.hidden) pick.hidden = true;
        else if (dictating) cancelVoice();
        // Stopping the reply on Esc is opt-in (Settings); by default Esc only closes things.
        else if (active && active === thread && host.escStops?.()) host.stop(i);
        else return false;
        return true;
      },
      event,
      update,
      submit,
      voice,
      toggleVoice,
      dictating: () => !!dictating,
      cancelVoice,
      focus: () => input.focus(),
      seen: () => {
        if (unread) {
          host.unread(i, 0);
          unread = 0;
        }
      },
      busy: () => !!active,
      wake,
    };
  }
  window.chatPane = { mount, markdown };
})();
