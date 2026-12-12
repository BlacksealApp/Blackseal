(() => {
  const paths = {
    new: "M12 4V20 M4 12H20",
    threads: "M3 6H21 M3 12H17 M3 18H13",
    attach:
      "M20 11 11 20A5.65 5.65 0 0 1 3 12L13 2A4 4 0 0 1 19 8L9 18A2.1 2.1 0 0 1 6 15L15 6",
    up: "M12 20V4M5 11 12 4 19 11",
    stop: "M6 6H18V18H6Z",
    more: "M5 12h.1M12 12h.1M19 12h.1",
    expand: "M4 10V4H10M14 4H20V10M20 14V20H14M10 20H4V14",
    shrink: "M10 4V10H4M20 10H14V4M14 20V14H20M4 14H10V20",
    down: "M6 9 12 15 18 9",
    notice: "M5 16V10A7 7 0 0 1 19 10V16L21 18H3ZM10 21H14",
    bolt: "M14 2 4 14H11L10 22 20 10H13Z",
    copy: "M9 9H20V21H9ZM5 15H3V3H14V5",
    close: "M6 6 18 18M18 6 6 18",
  };
  const svg = (k) =>
    '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="' +
    (k === "more" ? 4 : 1.8) +
    '"><path d="' +
    paths[k] +
    '"/></svg>';
  const esc = (t) =>
    String(t ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  const btn = (k, label) =>
    `<button type="button" data-c="${k}" aria-label="${label}" title="${label}">${svg(k)}</button>`;
  const format = (t) =>
    esc(t).replace(
      /\x60\x60\x60([^]*?)\x60\x60\x60|\x60([^\n\x60]+)\x60|\*\*([^*\n]+)\*\*/g,
      (_, block, code, bold) =>
        block != null
          ? "<pre>" + block + "</pre>"
          : code
            ? "<code>" + code + "</code>"
            : "<b>" + bold + "</b>",
    );

  let seen = {};
  try {
    seen = JSON.parse(localStorage.getItem("bs-models") || "{}");
  } catch {}
  const modelKey = (p) => p.provider + ":" + (p.model || "");
  function modelName(p) {
    let m = String(seen[modelKey(p)] || p.model || "").trim();
    if (p.provider !== "claude") return m || p.provider;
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
    return r[1] + (v ? "-" + v : "") + (wide ? " 1m" : "");
  }
  function mount(el, i, host) {
    const root = document.createElement("div");
    root.className = "ch";
    el.append(root);
    root.innerHTML = `<div class="ch-log" role="log" aria-live="polite"></div>
 <div class="ch-status" role="status" hidden></div>
 <div class="ch-queue" hidden></div><div class="ch-files" hidden></div>
 <div class="ch-box">${btn("more", "Chat options")}<textarea rows="1" spellcheck="true"></textarea>${btn("up", "Send message")}
 <div class="ch-menu" hidden></div></div>`;
    const q = (s) => root.querySelector(s),
      control = (k) => q('[data-c="' + k + '"]'),
      log = q(".ch-log"),
      input = q("textarea"),
      menu = q(".ch-menu"),
      status = q(".ch-status"),
      send = control("up");
    const conversations = new Map();
    let p,
      thread,
      active = null,
      ctx,
      levels = [],
      openMenu = "",
      flashText = "",
      flashTimer = 0,
      unread = 0;
    const flash = (text, ms = 1400) => {
      clearTimeout(flashTimer);
      flashText = text;
      refresh();
      if (ms) flashTimer = setTimeout(() => ((flashText = ""), refresh()), ms);
    };
    const bottom = () => {
      log.scrollTop = log.scrollHeight;
    };
    const fit = () => {
      input.style.height = "auto";
      input.style.height =
        Math.min(118, Math.max(33, input.scrollHeight)) + "px";
    };
    function add(t, role, text) {
      t.messages.push({ role, text });
      if (t !== thread) return;
      const near = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
      q(".ch-empty")?.remove();
      const m = document.createElement("div");
      m.className = "ch-msg " + role;
      m.innerHTML = `<div class="ch-speaker">${role === "user" ? "You" : role === "error" ? "Status" : esc(p.name)}</div><div class="ch-text">${format(text)}</div>${btn("copy", "Copy message")}`;
      m.querySelector("button").onclick = async (e) => {
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          host.note("Copy unavailable");
          return;
        }
        const b = m.querySelector("button");
        b.textContent = "✓";
        setTimeout(() => (b.innerHTML = svg("copy")), 1200);
      };
      log.append(m);
      if (near || role === "user") {
        bottom();
        requestAnimationFrame(bottom);
      }
    }
    function show() {
      log.replaceChildren();
      const prev = thread.messages;
      thread.messages = [];
      if (!prev.length)
        log.innerHTML = `<div class="ch-empty" aria-hidden="true">${sigil(i)}</div>`;
      for (const m of prev) add(thread, m.role, m.text);
      input.value = thread.draft;
      fit();
      bottom();
      files();
    }
    function files() {
      const f = q(".ch-files");
      f.hidden = !thread.files.length;
      f.innerHTML = thread.files
        .map(
          (name, n) =>
            `<button title="${esc(name)}" data-remove="${n}">${esc(name.split("/").pop())}${svg("close")}</button>`,
        )
        .join("");
    }
    function refresh() {
      const busy = !!active;
      const hasDraft = !!input.value.trim() || thread.files.length > 0;
      const queue = q(".ch-queue");
      queue.hidden = !thread.queue.length;
      queue.innerHTML =
        thread.queue
          .map(
            ({ text, refs }, n) =>
              "<div><span>Queued · " +
              esc(text || refs.join(", ")) +
              '</span><button data-remove-next="' +
              n +
              '" title="Remove follow-up" aria-label="Remove follow-up">' +
              svg("close") +
              "</button></div>",
          )
          .join("") +
        (!busy && thread.queue.length
          ? '<button data-c="resume">Send queued messages</button>'
          : "");
      root.classList.toggle("busy", busy);
      send.innerHTML = svg(busy && !thread.notice && !hasDraft ? "stop" : "up");
      send.title = thread.notice
        ? "Save passive notice"
        : busy
          ? hasDraft
            ? "Queue after this reply"
            : "Stop response"
          : "Send message";
      send.setAttribute("aria-label", send.title);
      send.disabled = !hasDraft && (!busy || thread.notice);
      root.classList.toggle("noticing", thread.notice);
      input.placeholder = thread.notice
        ? "Leave a passive notice…"
        : busy
          ? "Queue a follow-up…"
          : "Message " + p.name + "…";
      status.hidden =
        !flashText && !busy && !thread.notice && !thread.notices.length;
      status.textContent =
        flashText ||
        (busy
          ? active.activity || "Working…"
          : thread.notice
            ? "Notice · saved for the next turn"
            : thread.notices.length +
              " pending · included with your next message");
    }
    const blank = () => ({
      messages: [],
      queue: [],
      files: [],
      draft: "",
      fresh: true,
      notice: false,
      notices: [],
      fast: false,
    });
    function chooseThread(n, brief = "") {
      const group = conversations.get(ctx.key);
      if (n === -1) {
        n = group.list.length;
        const next = blank();
        if (brief) next.draft = "Continue from this saved brief:\n\n" + brief;
        group.list.push(next);
      }
      group.current = n;
      thread = group.list[n];
      flashText = "";
      menu.hidden = true;
      show();
      refresh();
      input.focus();
    }
    function update(next, cwd, options, expanded) {
      const key = JSON.stringify([cwd, next.provider, next.model]);
      const changed = key !== ctx?.key;
      p = next;
      ctx = { key, cwd };
      levels = options.find((o) => o.id === p.model)?.levels || [];
      if (!levels.length && p.effort)
        levels = Array.from(new Set(["low", "medium", "high", p.effort]));
      if (!conversations.has(key))
        conversations.set(key, { list: [blank()], current: 0 });
      const group = conversations.get(key);
      thread = group.list[group.current];
      input.setAttribute("aria-label", "Message " + p.name);
      if (changed) {
        menu.hidden = true;
        show();
      }
      refresh();
    }
    function event(e) {
      if (!active) return;
      if (e.kind === "done") {
        if (e.stopped) add(active, "error", "Stopped.");
        const finished = active;
        active.pending = null;
        active = null;
        if (
          !finished.failed &&
          !e.stopped &&
          thread === finished &&
          thread.queue.length
        )
          queueMicrotask(() => drain(finished));
        if (el.hidden) host.unread(i, ++unread);
      } else if (e.kind === "activity") active.activity = e.value;
      else if (e.kind === "model") {
        seen[modelKey(p)] = e.value;
        try {
          localStorage.setItem("bs-models", JSON.stringify(seen));
        } catch {}
      } else if (e.kind === "reply" || e.kind === "error") {
        if (e.kind === "error") active.failed = true;
        add(active, e.kind, e.value);
        if (e.kind === "error" && active.pending) {
          active.notices.unshift(...active.pending);
          active.files = [...new Set([...active.sentFiles, ...active.files])];
          active.pending = null;
          if (thread === active) files();
        }
        if (e.kind === "error" && !active.draft) {
          active.draft = active.last;
          if (thread === active) {
            input.value = active.draft;
            fit();
          }
        }
      }
      refresh();
    }
    function drain(t) {
      if (t !== thread || active || !t.queue.length) return;
      const { text, refs } = t.queue.shift();
      submit(text, refs, true);
    }
    async function submit(
      text = input.value.trim(),
      refs = thread.files,
      external = false,
    ) {
      if (!text && !refs.length) return;
      const t = thread;
      const body =
        text + (refs.length ? "\n\nAttached files:\n" + refs.join("\n") : "");
      if (t.notice && !external) {
        t.notices.push(body);
        add(t, "user", "Notice · " + body);
        input.value = t.draft = "";
        t.files = [];
        t.notice = false;
        files();
        fit();
        refresh();
        return;
      }
      if (active) {
        t.queue.push({ text, refs });
        input.value = t.draft = "";
        t.files = [];
        files();
        fit();
        refresh();
        return;
      }
      active = t;
      t.failed = false;
      const pending = t.notices.splice(0);
      t.pending = pending;
      t.sentFiles = refs;
      const message =
        (pending.length
          ? "Previous passive notices:\n" +
            pending.join("\n") +
            "\n\nCurrent message:\n"
          : "") + body;
      t.last = text;
      t.activity = "Working…";
      if (!external) {
        input.value = t.draft = "";
        t.files = [];
        files();
        fit();
      }
      add(t, "user", body);
      refresh();
      try {
        await host.send({
          i,
          text: message,
          cwd: ctx.cwd,
          provider: p.provider,
          model: p.model,
          thread: conversations.get(ctx.key).current,
          fresh: t.fresh,
          fast: t.fast,
          images: refs.filter((f) => /\.(png|jpe?g|gif|webp)$/i.test(f)),
        });
        t.fresh = false;
      } catch (e) {
        event({ kind: "error", value: e.message });
        event({ kind: "done" });
      }
    }
    function popup(k) {
      if (openMenu === k && !menu.hidden) {
        menu.hidden = true;
        return;
      }
      openMenu = k;
      const group = conversations.get(ctx.key);
      const items =
        k === "threads"
          ? group.list
              .map((t, n) => [
                "switch:" + n,
                (group.current === n ? "✓ " : "") +
                  (n + 1) +
                  ". " +
                  (
                    t.messages.find((m) => m.role === "user")?.text ||
                    t.draft ||
                    "New chat"
                  ).slice(0, 42),
              ])
              .reverse()
          : k === "effort"
            ? [["level:", "Automatic"], ...levels.map((l) => ["level:" + l, l])]
            : [
                ["attach", "Attach files…"],
                ["new", "New conversation · ⌘N"],
                ["threads", "Switch chats"],
                ["newBrief", "New conversation from saved brief"],
                [
                  "notice",
                  thread.notice ? "Cancel notice · ⌥N" : "Passive notice · ⌥N",
                ],
                [
                  "bolt",
                  (thread.fast ? "✓ " : "") +
                    "Fast mode · ⌥F · Uses more quota",
                ],
                ...(levels.length
                  ? [["effort", "Effort · " + (p.effort || "Automatic")]]
                  : []),
                ["config", modelName(p) + " · Settings"],
                ...(active ? [["stop", "Stop reply"]] : []),
                ["terminal", "Interactive terminal"],
              ];
      menu.dataset.menu = k;
      menu.innerHTML = items
        .map(
          ([id, label]) =>
            `<button data-c="${esc(id)}" ${active && !["attach", "notice", "stop", "config"].includes(id) ? "disabled" : ""}>${esc(label)}${id === "level:" + (p.effort || "") ? " ✓" : ""}</button>`,
        )
        .join("");
      menu.hidden = false;
    }
    root.addEventListener("click", async (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.removeNext != null) {
        thread.queue.splice(+b.dataset.removeNext, 1);
        refresh();
        return;
      }
      if (b.dataset.remove != null) {
        thread.files.splice(+b.dataset.remove, 1);
        files();
        refresh();
        return;
      }
      const k = b.dataset.c;
      if (k === "more" || k === "effort" || k === "threads") {
        popup(k);
        return;
      }
      menu.hidden = true;
      if (k?.startsWith("switch:") && !active)
        chooseThread(Number(k.split(":")[1]));
      if (k === "config") host.settings(i);
      if (k === "expand") host.expand(i);
      if (k === "terminal") host.terminal(i);
      if (k === "stop") host.stop(i);
      if (k === "resume") drain(thread);
      if (k === "up") {
        if (
          active &&
          !thread.notice &&
          !input.value.trim() &&
          !thread.files.length
        )
          host.stop(i);
        else submit();
      }
      if (k === "notice") {
        thread.notice = !thread.notice;
        refresh();
        input.focus();
      }
      if (k === "attach") {
        const destination = thread;
        let selected;
        try {
          selected = await host.files(i);
        } catch {
          return;
        }
        attach(destination, selected);
      }
      if (k === "bolt" && !active) {
        thread.fast = !thread.fast;
        flash(thread.fast ? "Fast mode on" : "Fast mode off");
        input.focus();
      }
      if (k?.startsWith("level:")) host.effort(i, k.slice(6));
      if ((k === "new" || k === "newBrief") && !active) {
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
    document.addEventListener("pointerdown", (e) => {
      if (
        !root.contains(e.target) ||
        !e.target.closest(
          ".ch-menu,[data-c=more],[data-c=effort],[data-c=threads]",
        )
      )
        menu.hidden = true;
    });
    root.addEventListener("keydown", (e) => {
      if (e.key === "Escape") menu.hidden = true;
    });
    function attach(t, list) {
      t.files = [...new Set([...t.files, ...list])];
      if (t !== thread) return;
      files();
      refresh();
      input.focus();
      if (list.length)
        flash(
          list.length === 1
            ? "Attached " + list[0].split("/").pop()
            : "Attached " + list.length + " files",
        );
    }
    const stamp = (type) =>
      "screenshot-" +
      new Date(Date.now() - new Date().getTimezoneOffset() * 6e4)
        .toISOString()
        .slice(0, 19)
        .replace(/[T:]/g, "-") +
      "." +
      ((type || "").split("/")[1] || "png").replace("jpeg", "jpg");
    async function take(list) {
      if (!list.length) return;
      const t = thread,
        paths = [],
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
      attach(t, got);
    }
    let over = 0;
    const carries = (e) =>
      !root.hidden && [...(e.dataTransfer?.types || [])].includes("Files");
    el.addEventListener("dragenter", (e) => {
      if (!carries(e)) return;
      e.preventDefault();
      if (!over++) {
        root.classList.add("drop");
        flash("Drop to attach", 0);
      }
    });
    el.addEventListener("dragover", (e) => {
      if (!carries(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    });
    const leave = () => {
      over = 0;
      root.classList.remove("drop");
      flashText = "";
      refresh();
    };
    el.addEventListener("dragleave", (e) => {
      if (carries(e) && --over <= 0) leave();
    });
    el.addEventListener("drop", (e) => {
      if (!carries(e)) return;
      e.preventDefault();
      leave();
      take([...e.dataTransfer.files]);
    });
    input.addEventListener("paste", (e) => {
      const list = [...(e.clipboardData?.files || [])];
      if (!list.length) return;
      e.preventDefault();
      take(list);
    });
    input.oninput = () => {
      thread.draft = input.value;
      fit();
      refresh();
    };
    input.onkeydown = (e) => {
      if (e.altKey && (e.code === "KeyN" || e.code === "KeyF")) {
        e.preventDefault();
        if (e.code === "KeyF") {
          if (!active) {
            thread.fast = !thread.fast;
            flash(thread.fast ? "Fast mode on" : "Fast mode off");
          }
        } else {
          thread.notice = !thread.notice;
          refresh();
        }
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    };
    return {
      root,
      newChat: () => {
        if (!active) chooseThread(-1);
      },
      insert: (text) => {
        input.setRangeText(
          text,
          input.selectionStart,
          input.selectionEnd,
          "end",
        );
        input.oninput();
        input.focus();
      },
      dismiss: () => {
        if (menu.hidden) return false;
        menu.hidden = true;
        return true;
      },
      event,
      update,
      submit,
      add: (role, text) => add(thread, role, text),
      focus: () => input.focus(),
      seen: () => {
        if (unread) {
          host.unread(i, 0);
          unread = 0;
        }
      },
      busy: () => !!active,
    };
  }
  window.chatPane = { mount };
})();
