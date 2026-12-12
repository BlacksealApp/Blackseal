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
const label = { codex: "Codex", claude: "Claude Code", shell: "Shell" };
const short = (n) =>
  new Intl.NumberFormat("en", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(n || 0);
const units = (n) => Number(n || 0).toLocaleString();
const slots = [];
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
function build() {
  $("#topnav").innerHTML = [
    ["home", "Workspace", "panels-top-left"],
    ["mail", "Mailroom", "inbox"],
    ["usage", "Usage", "chart-no-axes-combined"],
    ["servers", "MCP servers", "blocks"],
    ["control", "Mac control", "mouse-pointer-2"],
  ]
    .map((a) => btn(...a))
    .join("");
  $("#bottomnav").innerHTML =
    btn("commands", "Commands · ⌘K", "command") +
    btn("settings", "Workspace settings", "settings-2");
  for (let i = 0; i < 4; i++) {
    const el = document.createElement("section");
    el.innerHTML =
      '<div class="paneHead"></div><div class="empty"></div><div class="term" hidden></div>';
    grid.append(el);
    const host = el.querySelector(".term");
    const slot = {
      el,
      host,
      empty: el.querySelector(".empty"),
      head: el.querySelector(".paneHead"),
    };
    slots.push(slot);
    new ResizeObserver(() => fit(i)).observe(host);
    el.addEventListener("pointerdown", () => (selected = i));
    slot.head.addEventListener("dblclick", (e) => {
      if (!e.target.closest("button")) zoom(i);
    });
  }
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
    fontSize: 12.5,
    lineHeight: 1.23,
    scrollback: 8000,
    cursorBlink: true,
    cursorStyle: "bar",
    allowProposedApi: false,
    theme: {
      background: "#151517",
      foreground: "#e8e6e1",
      cursor: "#e6bd83",
      selectionBackground: "#554837",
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
  s.fit.fit();
  t.onData((data) => api.write(i, data));
  t.attachCustomKeyEventHandler(
    (e) => !(e.metaKey && ["1", "2", "3", "4", "k", "i"].includes(e.key)),
  );
  t.focus();
  return t;
}
async function launch(i) {
  if (state.running.includes(i)) return;
  selected = i;
  slots[i].ended = false;
  close();
  const t = terminal(i);
  try {
    await act("start", { i, cols: t.cols, rows: t.rows });
  } catch {
    suspend(i);
  }
}
function suspend(i) {
  const s = slots[i];
  s.host.hidden = true;
  s.empty.hidden = false;
}
function zoom(i) {
  focus = focus === i ? -1 : i;
  grid.classList.toggle("focus", focus !== -1);
  slots.forEach((s, n) => (s.el.hidden = focus !== -1 && n !== i));
  render();
  if (i >= 0) slots[i].term?.focus();
}
function usageBar() {
  const t = state.stats;
  $("#usage span").textContent =
    short(
      t ? t.claude.input + t.claude.output + t.codex.input + t.codex.output : 0,
    ) + " tokens";
}
function render() {
  $("#folder span").textContent = state.cwd.split("/").pop() || "/";
  $("#folder").title = state.cwd + " · Choose folder";
  $("#count").textContent = state.running.length + " / 4 active";
  $("#mail b").textContent = state.mail.filter((m) => !m.read).length || "";
  $("#footerState").textContent = state.running.length
    ? "Local sessions running"
    : "Ready on this Mac";
  $("#activeControl").hidden = !state.access;
  if (state.access)
    $("#activeControl").textContent =
      "Stop control · " + state.panes[state.access.index].name;
  usageBar();
  state.panes.forEach((p, i) => {
    const s = slots[i],
      live = state.running.includes(i),
      name = label[p.provider],
      expanded = focus === i;
    s.el.classList.toggle("live", live);
    s.head.innerHTML =
      '<span class="number">0' +
      (i + 1) +
      "</span><strong>" +
      esc(p.name) +
      '</strong><button class="pill" data-act="edit:' +
      i +
      '">' +
      esc(name) +
      icon("chevron-down") +
      '</button><div class="space"></div><span class="status"><span class="dot"></span>' +
      (live ? "Live" : "Idle") +
      "</span>" +
      (live ? btn("stop:" + i, "End session", "square", "danger") : "") +
      btn(
        "zoom:" + i,
        expanded ? "Restore grid" : "Expand pane",
        expanded ? "minimize-2" : "maximize-2",
      );
    if (!live)
      s.empty.innerHTML =
        engraving(i) +
        "<h2>" +
        esc(name) +
        "</h2><small>" +
        esc(
          p.model || (p.provider === "shell" ? "Login shell" : "Default model"),
        ) +
        " · " +
        (p.provider === "shell" ? "Local" : 1 + p.enabled.length + " MCP") +
        '</small><div class="row"><button data-act="start:' +
        i +
        '">' +
        icon("terminal") +
        "Start " +
        name +
        "</button>" +
        (s.ended
          ? btn("history:" + i, "Show last output", "history", "alt")
          : "") +
        btn("edit:" + i, "Configure terminal", "sliders-horizontal", "alt") +
        "</div>";
  });
  for (const b of document.querySelectorAll("nav button"))
    b.classList.toggle(
      "selected",
      b.dataset.act === (page.split(":")[0] || "home"),
    );
  paint();
}
function close() {
  page = "";
  drawer.hidden = true;
  $("#backdrop").hidden = true;
  render();
}
function sheet(title, symbol, content) {
  drawer.hidden = false;
  $("#backdrop").hidden = false;
  drawer.innerHTML =
    '<div class="drawerHead">' +
    icon(symbol) +
    "<h2>" +
    esc(title) +
    '</h2><div class="space"></div>' +
    btn("close", "Close", "x") +
    '</div><div class="content">' +
    content +
    "</div>";
  drawer.scrollTop = 0;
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
  page = key;
  const [name, id] = key.split(":"),
    i = Number(id),
    p = state.panes[i];
  if (name === "edit") {
    sheet(
      "Terminal 0" + (i + 1),
      "sliders-horizontal",
      '<p>Each pane runs its own interactive session in the workspace folder.</p><label>Name</label><input id="alias" maxlength="24" value="' +
        esc(p.name) +
        '"><label>Provider</label><select id="provider">' +
        choose(p.provider, Object.entries(label)) +
        '</select><label>Model</label><input id="model" placeholder="Provider default" value="' +
        esc(p.model) +
        '"><p id="hint"></p><button class="primary full" data-act="save:' +
        i +
        '" ' +
        (state.running.includes(i) ? "disabled" : "") +
        '>Save terminal</button><button class="outline full" data-act="servers">Manage MCP servers</button>',
    );
    const hint = () => {
      $("#hint").textContent = state.running.includes(i)
        ? "End this session to change its settings."
        : !state.installed[$("#provider").value]
          ? "CLI missing. Install and sign in on this Mac."
          : "Leave blank for your CLI default, or enter a model ID.";
    };
    $("#provider").onchange = () => {
      $("#model").value = "";
      hint();
    };
    hint();
  } else if (name === "servers") {
    const add = state.available.filter(
      (d) => !state.servers.some((s) => s.name === d.name),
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
                    '<button data-act="toggle:' +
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
  } else if (name === "mail") {
    sheet(
      "Mailroom",
      "inbox",
      '<p>Local project replies and delivered files. Replies are matched by provider and folder, including other sessions in that folder.</p><input id="query" style="margin-top:16px" placeholder="Search deliveries"><div id="letters"></div>',
    );
    const letters = () => {
      $("#letters").innerHTML =
        state.mail
          .filter((m) =>
            [m.title, m.body, m.from]
              .join(" ")
              .toLowerCase()
              .includes($("#query").value.toLowerCase()),
          )
          .map(
            (m) =>
              '<button class="letter" data-act="letter:' +
              m.id +
              '"><div class="row"><span class="micro">' +
              esc(m.from) +
              " · " +
              new Date(m.at).toLocaleString() +
              "</span>" +
              (!m.read ? '<span class="badge">New</span>' : "") +
              (m.files.length ? icon("paperclip") : "") +
              "</div><h3>" +
              esc(m.title) +
              "</h3><p>" +
              esc(m.body) +
              "</p></button>",
          )
          .join("") ||
        '<div class="emptyMail">' +
          icon("mail-open") +
          "<h2>No deliveries here</h2><p>Ask an agent to deliver a file to the Blackseal mailroom.</p></div>";
      paint();
    };
    $("#query").oninput = letters;
    letters();
  } else if (name === "letter") {
    const m = state.mail.find((m) => m.id === id);
    if (!m) return openPage("mail");
    sheet(
      "Delivery",
      "mail-open",
      '<button data-act="mail">← Mailroom</button><div class="section"><span class="micro">' +
        esc(m.from) +
        " · " +
        new Date(m.at).toLocaleString() +
        "</span>" +
        btn("copy:" + id, "Copy message", "copy") +
        "</div><h3>" +
        esc(m.title) +
        '</h3><div class="message">' +
        esc(m.body) +
        "</div>" +
        m.files
          .map(
            (f, n) =>
              '<button class="file outline full" data-act="file:' +
              id +
              ":" +
              n +
              '">' +
              icon("folder-open") +
              esc(f.split("/").pop().replace(/^\d+-/, "")) +
              "</button>",
          )
          .join("") +
        "<p>" +
        esc(m.cwd) +
        '</p><button class="full danger" data-act="archive:' +
        id +
        '">Remove from inbox</button>',
    );
    if (!m.read) act("seen", { id });
  } else if (name === "usage") {
    const t = state.stats;
    sheet(
      "Usage",
      "chart-no-axes-combined",
      "<p>Local CLI activity on this Mac since " +
        new Date(t.since).toLocaleTimeString() +
        ". Includes sessions outside Blackseal. Cached reads count toward input.</p>" +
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
                ["Other input", v.input - v.cached],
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
              "</div>" +
              [v.limits?.primary, v.limits?.secondary]
                .filter(Boolean)
                .map(
                  (l) =>
                    '<div class="card"><h3>' +
                    esc(l.window_minutes / 60) +
                    "h allowance · " +
                    esc(l.used_percent) +
                    "% used</h3><p>Resets " +
                    new Date(l.resets_at * 1000).toLocaleString() +
                    "</p></div>",
                )
                .join("")
            );
          })
          .join("") +
        "<p>Provider reports can lag. These are token counts, not charges. Allowance bars appear only when a provider reports them in local logs.</p>",
    );
  } else if (name === "control") {
    sheet(
      "Mac control",
      "mouse-pointer-2",
      '<p>One terminal at a time can read accessible app windows, press controls and edit fields. No screenshots. Apps with custom interfaces may expose limited controls.</p><div class="card"><h3>macOS Accessibility</h3><p>' +
        (state.trusted
          ? "Permission granted on this Mac."
          : "Allow Blackseal in Privacy & Security, then return here.") +
        '</p><button data-act="permissions">Open System Settings</button></div><h3>Grant for 10 minutes</h3><p>This allows the selected agent to read and change other apps, including private content. Grant only to a trusted session. Press ⌘⇧Esc to revoke.</p>' +
        state.panes
          .map(
            (q, k) =>
              '<div class="card row"><strong>' +
              esc(q.name) +
              '</strong><div class="space"></div>' +
              (state.access?.index === k
                ? '<button class="danger" data-act="revoke">Revoke now</button>'
                : '<button data-act="grant:' +
                  k +
                  '" ' +
                  (!state.trusted ||
                  !state.running.includes(k) ||
                  q.provider === "shell"
                    ? "disabled"
                    : "") +
                  ">Allow control</button>") +
              "</div>",
          )
          .join("") +
        "<p>Start Claude or Codex to enable a grant. Ask it to use Blackseal desktop to inspect a running app.</p>",
    );
  } else if (name === "settings") {
    sheet(
      "Workspace settings",
      "settings-2",
      "<h3>Project folder</h3><p>" +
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
        '<p>Sign in with your provider inside the terminal. Closing the window keeps sessions running. Quitting ends all sessions.</p><div class="section"><h3>Terminals</h3></div>' +
        state.panes
          .map(
            (q, k) =>
              '<button class="command" data-act="edit:' +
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
  } else if (name === "commands") {
    sheet(
      "Commands",
      "command",
      [
        ["home", "Show workspace"],
        ["folder", "Choose project"],
        ["servers", "Manage MCP servers"],
        ["control", "Mac control"],
        ["usage", "Show usage"],
        ["mail", "Open mailroom"],
        ...state.panes.map((q, k) => ["zoom:" + k, "Focus " + q.name]),
      ]
        .map(
          ([id, text]) =>
            '<button class="command" data-act="' +
            id +
            '">' +
            icon("arrow-up-right") +
            esc(text) +
            "</button>",
        )
        .join(""),
    );
  }
}
async function dispatch(key) {
  const [o, id, k] = key.split(":"),
    i = Number(id),
    s = state.servers[i];
  switch (o) {
    case "close":
      return close();
    case "home":
      close();
      return zoom(-1);
    case "start":
      return launch(i);
    case "history": {
      const t = slots[i].term.buffer.active;
      const lines = Array.from({ length: t.length }, (_, n) =>
        t.getLine(n).translateToString(true),
      ).join("\n");
      return sheet(
        "Last output",
        "history",
        '<div class="message">' + esc(lines) + "</div>",
      );
    }
    case "stop":
      if (confirm("End this session and its running command?"))
        await act("stop", { i });
      return;
    case "zoom":
      close();
      return zoom(i);
    case "folder":
      await act("folder");
      close();
      return;
    case "save":
      await act("configure", {
        i,
        name: $("#alias").value,
        model: $("#model").value,
        provider: $("#provider").value,
      });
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
      await act("clear", { id });
      return openPage("mail");
    default:
      openPage(key);
  }
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (b) dispatch(b.dataset.act).catch(() => {});
});
for (const [selector, action] of Object.entries({
  "#folder": "folder",
  "#tools": "servers",
  "#mail": "mail",
  "#usage": "usage",
  "#activeControl": "revoke",
  "#backdrop": "close",
  "#view": "home",
}))
  $(selector).onclick = () => dispatch(action).catch(() => {});
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key === "Escape" && page) close();
    if (!e.metaKey) return;
    const cmd = {
      k: "commands",
      i: "mail",
      1: "zoom:0",
      2: "zoom:1",
      3: "zoom:2",
      4: "zoom:3",
    }[e.key];
    if (cmd) {
      e.preventDefault();
      dispatch(cmd);
    }
  },
  true,
);
api.listen((kind, v) => {
  if (kind === "output") slots[v.i]?.term?.write(v.chunk);
  if (kind === "exit") {
    slots[v.i].ended = true;
    suspend(v.i);
    toast("Terminal " + (v.i + 1) + " ended · exit " + v.exitCode);
  }
  if (kind === "usage" && state) {
    state.stats = v;
    usageBar();
    if (page === "usage") openPage(page);
  }
  if (kind === "state" && slots.length) {
    state = v;
    render();
    if (page === "control") openPage(page);
  }
});
act("read").then((v) => {
  state = v;
  build();
  render();
  document.fonts.ready.then(() => slots.forEach((_, i) => fit(i)));
});
