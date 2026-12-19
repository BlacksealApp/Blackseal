const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  globalShortcut,
  systemPreferences,
  safeStorage,
  Menu,
  nativeImage,
} = require("electron");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os"),
  crypto = require("node:crypto"),
  net = require("node:net"),
  cp = require("node:child_process");
const pty = require("node-pty"),
  { discover, launch, valid } = require("./providers.cjs"),
  { meter } = require("./ledger.cjs"),
  keybinds = require("./keybinds.cjs");
const base = path.join(__dirname, ".."),
  home = os.homedir();
app.setName("Blackseal");
const data = app.getPath("userData"),
  conf = path.join(data, "workspace.json");
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
const search = [
  path.join(data, "runtime/node_modules/.bin"),
  home + "/.local/bin",
  home + "/.npm-global/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  ...process.env.PATH.split(":"),
  "/usr/bin",
  "/bin",
];
function binary(name) {
  return search
    .map((d) => path.join(d, name))
    .find((p) => {
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });
}
let state = {
  cwd: home,
  // A new setup starts with one agent; + opens more.
  panes: [
    {
      provider: binary("claude") ? "claude" : binary("codex") ? "codex" : "shell",
      name: "Agent 1",
      enabled: [],
      model: "",
    },
  ],
  servers: [],
  mail: [],
};
if (fs.existsSync(conf)) state = JSON.parse(fs.readFileSync(conf, "utf8"));
const brain = require("./brain.cjs");
const workspace = require("./workspace.cjs");
const updater = require("./updater.cjs"),
  installedBuild = updater.stamp(base);
let updating = null;
state.projects ??= [];
state.vaults ??= {};
const organization = path.join(data, "Organization");
fs.mkdirSync(organization, { recursive: true });
if (!state.cwd || state.cwd === home) state.cwd = organization;
state.organization = organization;
for (const p of state.panes) p.cwd ??= "";
const agents = require("./agents.cjs");
workspace.initialize(state, organization);
const naming = require("./names.cjs");

function remember() {
  if (state.cwd !== home && state.cwd !== organization)
    state.projects = [
      state.cwd,
      ...state.projects.filter((d) => d !== state.cwd),
    ].slice(0, 24);
}
remember();
function roots() {
  const locations = [
    [
      "iCloud Drive",
      path.join(home, "Library/Mobile Documents/com~apple~CloudDocs"),
    ],
  ];
  const clouds = path.join(home, "Library/CloudStorage");
  try {
    for (const n of fs.readdirSync(clouds))
      if (!n.startsWith(".")) locations.push([n, path.join(clouds, n)]);
  } catch {}
  return locations.filter(([, d]) => fs.existsSync(d));
}
// Letters live in their own file so they survive updates and restarts: the newest 300.
// Letters saved in the settings file by older builds move over once.
const mailFile = path.join(data, "mail.json");
let mailSaved = "";
try {
  mailSaved = fs.readFileSync(mailFile, "utf8");
} catch {}
state.mail = (() => {
  let kept = [];
  try {
    kept = JSON.parse(mailSaved).filter((m) => m && typeof m.id === "string");
  } catch {}
  const ids = new Set(kept.map((m) => m.id));
  return [...kept, ...(state.mail || []).filter((m) => !ids.has(m.id))];
})();
// Identity: ids for agents, and mail pointing at them (core/agents.cjs).
agents.migrate(state);
// Briefs and role files are seeded only in the app's own Brain, never a chosen folder.
const ownBrain = path.join(organization, "Brain");
if (fs.existsSync(ownBrain) && state.brainRoot === fs.realpathSync(ownBrain)) {
  agents.migrateBriefs(state);
  agents.seedBriefs(state);
  agents.seedRoles(state.brainRoot);
}
function save() {
  fs.writeFileSync(
    conf + ".tmp",
    JSON.stringify({ ...state, mail: undefined }),
    { mode: 0o600 },
  );
  fs.renameSync(conf + ".tmp", conf);
  const mail = JSON.stringify(state.mail.slice(0, 300));
  if (mail === mailSaved) return;
  mailSaved = mail;
  fs.writeFileSync(mailFile + ".tmp", mail, { mode: 0o600 });
  fs.renameSync(mailFile + ".tmp", mailFile);
}

// Quick Look thumbnails, as data URLs (the page's CSP admits no file:// images).
const PREVIEWABLE = /\.(png|jpe?g|gif|webp|heic|svg|pdf|html?|mp4|mov|m4v)$/i;
const thumbs = new Map();
async function thumb(f, size = 320) {
  let st;
  try {
    st = fs.statSync(f);
  } catch {
    return { missing: true };
  }
  const k = f + ":" + st.mtimeMs + ":" + size;
  if (!thumbs.has(k)) {
    thumbs.set(
      k,
      nativeImage
        .createThumbnailFromPath(f, { width: size, height: size })
        .then((img) => (img.isEmpty() ? null : img.toDataURL()))
        .catch(() => null),
    );
    if (thumbs.size > 300) thumbs.delete(thumbs.keys().next().value);
  }
  return { url: await thumbs.get(k) };
}
// Open a delivered or previewed file in its default app. Only document and media types,
// so a delivered script or app bundle is never run; anything else is revealed instead.
function openFile(f) {
  if (PREVIEWABLE.test(f) || /\.(md|txt|csv|docx?|xlsx?|pptx?|key|pages|numbers|glb|gltf|usdz|blend)$/i.test(f))
    return shell.openPath(f);
  shell.showItemInFolder(f);
}

// Live preview: while its sheet is open, the newest images, PDFs and pages in an agent's
// project, refreshed as the agent writes them.
const previews = new Map();
const SKIP = /(^|\/)(node_modules|\.git|\.next|dist|build|__pycache__)(\/|$)/;
function watchPreview(i, on) {
  previews.get(i)?.close();
  previews.delete(i);
  const p = state.panes[i];
  if (!on || !p) return null;
  const cwd = jobs.get(i)?.cwd || workspace.workingDirectory(state, p);
  const recent = new Map();
  // Seed with what is already there: a shallow, bounded walk.
  let seen = 0;
  (function walk(dir, depth) {
    if (depth > 3 || seen > 4000) return;
    let list = [];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {}
    for (const e of list) {
      if (++seen > 4000 || e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (SKIP.test(full.slice(cwd.length))) continue;
      if (e.isDirectory()) walk(full, depth + 1);
      else if (PREVIEWABLE.test(e.name))
        try {
          recent.set(full, fs.statSync(full).mtimeMs);
        } catch {}
    }
  })(cwd, 0);
  let timer, w;
  const push = async () => {
    const top = [...recent].sort((a, b) => b[1] - a[1]).slice(0, 9);
    recent.clear();
    top.forEach(([f, at]) => recent.set(f, at));
    const items = [];
    for (const [f, at] of top) {
      const t = await thumb(f, 480);
      if (t.missing) recent.delete(f);
      else items.push({ path: f, name: path.relative(cwd, f), at, url: t.url });
    }
    if (previews.get(i)?.w === w) emit("preview", { i, cwd, items });
  };
  try {
    w = fs.watch(cwd, { recursive: true }, (_, name) => {
      if (!name || !PREVIEWABLE.test(name) || SKIP.test("/" + name)) return;
      recent.set(path.join(cwd, name), Date.now());
      clearTimeout(timer);
      timer = setTimeout(push, 400);
    });
    w.on("error", () => {});
  } catch {}
  previews.set(i, {
    w,
    cwd,
    close() {
      clearTimeout(timer);
      w?.close();
    },
  });
  push();
  return { cwd };
}
const jobs = new Map(),
  temp = fs.mkdtempSync("/tmp/bs-"),
  socket = path.join(temp, "desk.sock"),
  // CLI launch configs (--mcp-config, --settings). The CLI saves these paths with each
  // session and reads them again when it resumes or respawns one, so they must outlive
  // this run of Blackseal. Old ones are cleared after a week.
  launchDir = path.join(data, "launch");
fs.mkdirSync(launchDir, { recursive: true, mode: 0o700 });
const background = require("./jobs.cjs");
// Background sessions reread their launch files when they respawn, including ones started
// before an update, whose temp folder is gone. Those come back, and stay while in use.
const inUse = background.launchPaths(path.join(home, ".claude", "jobs"));
background.restore(inUse, [launchDir + path.sep, "/tmp/bs-"]);
for (const n of fs.readdirSync(launchDir))
  try {
    const f = path.join(launchDir, n);
    if (inUse.has(f)) continue;
    if (Date.now() - fs.statSync(f).mtimeMs > 7 * 86400000) fs.rmSync(f, { recursive: true });
  } catch {}
// Session tickets hold this run's bridge key, so they stay in the temp folder.
// Claude Code can run against any Anthropic-compatible endpoint: OpenRouter (any model it
// hosts) or a local Ollama server. The agent keeps chat, tools, wakes and team mail.
const AGENTS = ["claude", "codex", "antigravity"]; // providers with chat, MCP and team tools
// Endpoint agents: an OpenRouter or local model doing the thinking inside an agent
// harness, Claude Code or Codex, which supplies the tools and the loop. Only model requests
// go to the endpoint; the harness's telemetry, error reports and update checks are off.
function endpointTarget(e) {
  if (e.kind === "openrouter") {
    const k = state.keys?.openrouter;
    if (!k) throw Error("Add an OpenRouter API key in this agent's settings.");
    return {
      url: "https://openrouter.ai/api",
      key: safeStorage.decryptString(Buffer.from(k, "base64")),
    };
  }
  return { url: e.url || "http://127.0.0.1:8080", key: "local" }; // local servers don't check keys
}
function endpointEnv(p) {
  const e = p.endpoint;
  if (!e) return {};
  const t = endpointTarget(e);
  if (p.provider === "codex") return { BLACKSEAL_ENDPOINT_KEY: t.key };
  if (p.provider !== "claude") return {};
  const pin = p.model
    ? {
        ANTHROPIC_MODEL: p.model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: p.model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: p.model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: p.model,
        CLAUDE_CODE_SUBAGENT_MODEL: p.model,
      }
    : {};
  return {
    ANTHROPIC_BASE_URL: t.url,
    ANTHROPIC_AUTH_TOKEN: t.key,
    ANTHROPIC_API_KEY: "",
    ...pin,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
  };
}
// Codex reaches an endpoint as a custom model provider over the Responses API. Its own
// analytics and web search (an OpenAI-hosted tool) are off, and approvals come to the user
// rather than Codex's reviewer model, which would call OpenAI.
function endpointArgs(p, args) {
  const e = p.endpoint;
  if (!e || p.provider !== "codex") return;
  const t = endpointTarget(e);
  args.push(
    "-c",
    'model_provider="blackseal"',
    "-c",
    "model_providers.blackseal=" +
      require("./providers.cjs").inline({
        name: e.kind === "openrouter" ? "OpenRouter" : "Local model server",
        base_url: t.url.replace(/\/$/, "") + "/v1",
        wire_api: "responses",
        env_key: "BLACKSEAL_ENDPOINT_KEY",
      }),
    "-c",
    "analytics.enabled=false",
    "-c",
    'web_search="disabled"',
    "-c",
    'approval_policy="on-request"',
  );
}
// Local model servers (llama.cpp's llama-server, Strata, Basalt, Ollama…) all serve the
// Anthropic Messages API. If the agent's server isn't answering and it has a start
// command, Blackseal starts it and waits for it. Started servers stop when Blackseal quits.
const servers = new Map(); // url → child process
async function reachable(url) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1500) });
    return true; // any HTTP answer means something is listening
  } catch {
    return false;
  }
}
async function ensureServer(p) {
  const e = p.endpoint;
  if (e?.kind !== "local") return;
  const url = e.url || "http://127.0.0.1:8080";
  if (await reachable(url)) return;
  if (!e.serve)
    throw Error(
      "Nothing is answering at " + url + ". Start your model server, or add its start command in this agent's settings.",
    );
  if (!servers.has(url)) {
    const child = cp.spawn("/bin/zsh", ["-lc", e.serve], {
      cwd: home,
      env: cliEnv(),
      stdio: "ignore",
    });
    child.on("exit", () => servers.get(url) === child && servers.delete(url));
    servers.set(url, child);
  }
  for (let t = 0; t < 120; t++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await reachable(url)) return;
    if (!servers.has(url)) break;
  }
  throw Error("The model server didn't come up at " + url + ". Check its start command.");
}
function launchFiles() {
  const key = crypto.randomBytes(32).toString("hex"),
    name = key.slice(0, 12);
  return {
    key,
    cfg: path.join(launchDir, name + ".json"),
    ticket: path.join(temp, name + ".ticket"),
  };
}
let win,
  broker,
  stats,
  access = null,
  expiry,
  helper,
  busy = false;
const emit = (kind, value) => {
  if (win && !win.isDestroyed()) win.webContents.send("event", kind, value);
};
const dictation = require("./dictation.cjs")(
  path.join(base, "build/dictation"),
  emit,
);
function snapshot() {
  const native = discover();
  return {
    ...state,
    locations: roots(),
    github: !!binary("gh"),
    vault: state.brainRoot,
    models: require("./models.cjs").models(),
    servers: state.servers.map(({ name, source, kind, original }) => ({
      original,
      name,
      source,
      kind,
    })),
    available: native.map(({ name, provider, config }) => ({
      name,
      source: provider,
      kind: config.url ? "HTTP" : "stdio",
    })),
    installed: {
      codex: !!binary("codex"),
      claude: !!binary("claude"),
      gemini: !!binary("gemini"),
      antigravity: !!binary("agy"),
      openrouter: !!binary("claude"),
      local: !!binary("claude"),
      command: true,
      shell: true,
    },
    keys: Object.fromEntries(Object.keys(state.keys || {}).map((k) => [k, true])),
    running: [...jobs].filter(([, j]) => !j.advisor).map(([i]) => i),
    advising: [...jobs].filter(([, j]) => j.advisor).map(([i]) => i),
    chatting: [...jobs].filter(([, j]) => j.chat).map(([i]) => i),
    agentProjects: state.panes.map((p, i) =>
      jobs.get(i)?.advisor
        ? workspace.workingDirectory(state, p)
        : jobs.get(i)?.cwd || workspace.workingDirectory(state, p),
    ),
    access,
    stats,
    update: updating,
    effective: naming.effective(state.panes),
    tiers: state.panes.map((p) => require("./team.cjs").tier(p)),
    labels: naming.labels(state.panes),
    roleTags: agents.roles(state.brainRoot),
    build: installedBuild && {
      commit: installedBuild.commit,
      builtAt: installedBuild.builtAt,
    },
    trusted: systemPreferences.isTrustedAccessibilityClient(false),
    keybinds: keybinds.resolve(state.keybinds),
    keybindDefs: keybinds.DEFS,
  };
}
const sync = () => emit("state", snapshot());
function revoke() {
  clearTimeout(expiry);
  access = null;
  if (helper) {
    helper.kill();
    helper = null;
  }
  sync();
}
function control(index, args) {
  if (!workspace.permits(access, index))
    throw Error("Enable Mac control for this terminal in Blackseal.");
  if (busy) throw Error("Wait for the previous accessibility operation.");
  if (!systemPreferences.isTrustedAccessibilityClient(false))
    throw Error("Accessibility permission required.");
  if (!helper) {
    helper = cp.spawn(path.join(base, "build/control"), [], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const h = helper;
    h.on("exit", () => {
      if (helper === h) helper = null;
    });
    h.on("error", () => {
      if (helper === h) helper = null;
    });
    h.stdin.on("error", () => {});
  }
  busy = true;
  return new Promise((resolve, reject) => {
    const h = helper;
    let buffer = "";
    function finish(err, value) {
      clearTimeout(timer);
      busy = false;
      h.stdout.off("data", read);
      h.off("exit", exit);
      h.off("error", exit);
      if (err) reject(Error(err));
      else resolve(value);
    }
    const exit = () => finish("Mac control stopped.");
    function read(chunk) {
      buffer += chunk;
      if (buffer.includes("\n")) {
        try {
          const r = JSON.parse(buffer);
          finish(r.error, r);
        } catch {
          finish("Invalid reply from macOS.");
        }
      }
    }
    const timer = setTimeout(() => {
      finish("App did not respond.");
      h.kill();
    }, 10000);
    h.stdout.setEncoding("utf8");
    h.stdout.on("data", read);
    h.once("exit", exit);
    h.once("error", exit);
    h.stdin.write(JSON.stringify(args) + "\n");
  });
}
function mail(from, title, body, files = [], cwd = state.cwd) {
  const msg = {
    id: crypto.randomUUID(),
    from,
    title: String(title).slice(0, 150),
    body: String(body).slice(0, 60000),
    files,
    cwd,
    at: Date.now(),
    read: false,
  };
  state.mail.unshift(msg);
  remember();
  save();
  sync();
}
async function request({ token, name, args }) {
  // An agent's tools work for as long as its process lives: Claude finishes background
  // tasks and subagents after Blackseal has counted the turn as done.
  let entry = token && [...jobs].find(([, v]) => v.key === token);
  if (!entry && token) {
    const s = [...sessions].find(([, c]) => c.key === token);
    if (s) entry = [s[0], { key: token, env: s[1].env, cwd: s[1].cwd, session: s[1] }];
  }
  if (!entry) throw Error("Inactive session");
  const [i, j] = entry;
  if (name === "brain")
    return brain.tool(state.brainRoot, {
      ...args,
      name:
        args?.name ||
        (args?.action === "brief" ? "Briefs/" + state.panes[i].name : undefined),
    });
  // The MCP schema types `to` as a string (name, role tag or number); consult() takes a
  // 1-based agent number. Unknown targets fall through to consult()'s own error.
  function consultTarget(to, sender) {
    if (typeof to === "number") return to;
    try {
      return require("./agents.cjs").resolve(state, jobs, String(to ?? ""), sender) + 1;
    } catch {
      return NaN;
    }
  }
  if (name === "team" && args?.action === "consult") {
    return require("./consult.cjs").consult({
      state,
      jobs,
      sender: i,
      to: consultTarget(args.to, i),
      message: args.message,
      binary,
      env: j.env,
      cwd: advisorDir,
      servers: discover(),
      status(value) {
        emit("chat", { i, kind: "activity", value });
        sync();
      },
    });
  }
  if (name === "team")
    return require("./team.cjs").team(
      state,
      jobs,
      i,
      args,
      () => {
        save();
        sync();
      },
      teamWake,
      schedule,
    );
  if (name === "conversations") {
    const history = require("./history.cjs");
    if (args?.action === "list") {
      const result = history.list(state, jobs, i);
      save();
      return result;
    }
    if (args?.action !== "read") throw Error("Use action list or read.");
    const result = history.read(state, jobs, i, args);
    save();
    return result;
  }
  if (name === "desktop") {
    const result = await control(i, args);
    if (["apps", "inspect"].includes(args.action)) {
      const preview = JSON.stringify(result);
      if (preview.length > 12000)
        throw Error(
          "Narrow the filter to return fewer than 12,000 characters for local review.",
        );
      const answer = await dialog.showMessageBox(win, {
        type: "question",
        buttons: ["Keep private", "Share once"],
        defaultId: 0,
        cancelId: 0,
        message: "Share this Mac data with " + j.provider + "?",
        detail:
          "The selected CLI can send this result to its model provider and retain it in session history.\n\n" +
          preview,
      });
      if (
        answer.response !== 1 ||
        jobs.get(i) !== j ||
        !workspace.permits(access, i)
      )
        throw Error("Result withheld by Blackseal.");
    }
    return result;
  }
  if (
    name !== "deliver" ||
    typeof args?.title !== "string" ||
    typeof args.summary !== "string"
  )
    throw Error("Invalid delivery");
  // Any regular file on the Mac may be attached; mail stays local and openFile never
  // runs scripts. Credential stores are refused so a confused agent can't surface them.
  const home = require("os").homedir();
  const secret = [".ssh", ".gnupg", ".aws", ".config/gh", "Library/Keychains"].map(
    (d) => path.join(home, d) + path.sep,
  );
  const files = (args.files || []).slice(0, 12).map((f) => {
    const full = fs.realpathSync(path.resolve(j.cwd, f));
    if (!fs.statSync(full).isFile()) throw Error("Choose a regular file: " + f);
    if (secret.some((d) => full.startsWith(d)) || /(^|\/)\.env(\.|$)/.test(full))
      throw Error("Blackseal won't attach credential files: " + f);
    return full;
  });
  mail(state.panes[i].name, args.title, args.summary, files, j.cwd);
  return "Delivered to Blackseal.";
}
function listen() {
  broker = net.createServer((s) => {
    s.setEncoding("utf8");
    s.on("error", () => {});
    s.setTimeout(90000, () => s.destroy());
    let buf = "",
      done = false;
    s.on("data", async (chunk) => {
      if (done) return;
      buf += chunk;
      if (buf.length > 150000) return s.destroy();
      if (!buf.includes("\n")) return;
      done = true;
      try {
        const result = await request(JSON.parse(buf));
        s.end(
          JSON.stringify({
            content: [{ type: "text", text: JSON.stringify(result) }],
          }),
        );
      } catch (e) {
        s.end(
          JSON.stringify({
            isError: true,
            content: [{ type: "text", text: e.message }],
          }),
        );
      }
    });
  });
  broker.listen(socket);
}
const claudeLimits = path.join(data, "claude-limits.json");
const quote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
// Wraps the user's own Claude status line so Blackseal can record rate limits.
function claudeStatusLine() {
  let own = "";
  try {
    own =
      JSON.parse(
        fs.readFileSync(
          path.join(
            process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
            "settings.json",
          ),
          "utf8",
        ),
      ).statusLine?.command || "";
  } catch {}
  return [
    "ELECTRON_RUN_AS_NODE=1",
    quote(process.execPath),
    quote(path.join(__dirname, "statusline.cjs")),
    quote(claudeLimits),
    ...(own ? [quote(own)] : []),
  ].join(" ");
}
// Chat sessions report limits as stream events rather than through the status
// line. Store them in the status line's format so both paths share one file.
function saveClaudeLimits(info) {
  const windows = { ...(info.unifiedWindows || {}) };
  if (info.rateLimitType && !windows[info.rateLimitType])
    windows[info.rateLimitType] = info;
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(claudeLimits, "utf8")).rate_limits || {};
  } catch {}
  let changed = false;
  for (const name of ["five_hour", "seven_day"]) {
    const w = windows[name];
    if (!w) continue;
    const used =
      w.status === "rejected" ? 100 : Math.round(Number(w.utilization) * 100);
    if (!Number.isFinite(used)) continue;
    saved[name] = { used_percentage: used, resets_at: w.resetsAt ?? null };
    changed = true;
  }
  if (!changed) return;
  try {
    fs.writeFileSync(
      claudeLimits + ".tmp",
      JSON.stringify({ at: Date.now(), rate_limits: saved }),
      { mode: 0o600 },
    );
    fs.renameSync(claudeLimits + ".tmp", claudeLimits);
  } catch {}
}
// Claude Code reports used_percentage and resets_at (epoch seconds) per window.
function readClaudeLimits() {
  try {
    const { at, rate_limits: rl } = JSON.parse(
      fs.readFileSync(claudeLimits, "utf8"),
    );
    const win = (w, minutes) => {
      if (!w) return null;
      const used = w.used_percentage ?? w.utilization ?? w.used_percent;
      let reset = w.resets_at;
      if (typeof reset === "string") reset = Date.parse(reset) / 1000;
      if (!Number.isFinite(Number(used))) return null;
      // A window whose reset time has passed is fresh until the next report.
      const fresh = Number.isFinite(reset) && reset * 1000 < Date.now();
      return {
        window_minutes: minutes,
        used_percent: fresh ? 0 : Math.round(Number(used)),
        resets_at: Number.isFinite(reset) && !fresh ? reset : null,
      };
    };
    const primary = win(rl.five_hour, 300),
      secondary = win(rl.seven_day, 10080);
    return primary || secondary ? { primary, secondary, at } : null;
  } catch {
    return null;
  }
}
const advisorDir = fs.mkdtempSync(path.join(temp, "advisor-"));
const trends = require("./trends.cjs");
const openrouter = require("./openrouter.cjs");
const limitsLog = trends.limitLog(path.join(data, "limit-history.json"));
const geminiLimitsFile = path.join(data, "gemini-limits.json");
const geminiUsageFile = path.join(data, "gemini-usage.jsonl");
const openrouterCacheFile = path.join(data, "openrouter-budget.json");
let ledger = null,
  geminiRefresh = null,
  geminiAt = 0,
  orRefresh = null,
  orCache = null;

function recordGeminiUsage(u) {
  if (!u || typeof u !== "object") return;
  const input = Number(u.input) || 0,
    cached = Number(u.cached) || 0,
    output = Number(u.output) || 0;
  if (!input && !output) return;
  try {
    fs.appendFileSync(
      geminiUsageFile,
      JSON.stringify({
        timestamp: new Date().toISOString(),
        kind: "gemini_usage",
        provider: "gemini",
        id: u.id || crypto.randomUUID(),
        input,
        cached: Math.min(cached, input),
        output,
      }) + "\n",
      { mode: 0o600 },
    );
  } catch {}
}
function readGeminiLimits() {
  try {
    const saved = JSON.parse(fs.readFileSync(geminiLimitsFile, "utf8"));
    const now = Date.now();
    const norm = (w) => {
      if (!w || !Number.isFinite(Number(w.used_percent))) return null;
      const reset = Number(w.resets_at);
      const hasReset = Number.isFinite(reset);
      const fresh = hasReset && reset * 1000 < now;
      return {
        window_minutes: Number(w.window_minutes),
        used_percent: fresh ? 0 : Number(w.used_percent),
        resets_at: hasReset && !fresh ? reset : null,
      };
    };
    const primary = norm(saved.primary),
      secondary = norm(saved.secondary);
    return primary || secondary ? { primary, secondary, at: saved.at || now } : null;
  } catch {
    return null;
  }
}
function refreshGeminiLimits(force = false) {
  const exe = binary("agy");
  if (!exe) return Promise.resolve(null);
  if (geminiRefresh) return geminiRefresh;
  if (!force && Date.now() - geminiAt < 120000)
    return Promise.resolve(readGeminiLimits());
  geminiAt = Date.now();
  geminiRefresh = new Promise((resolve) => {
    cp.execFile(
      exe,
      ["usage", "--json"],
      { env: cliEnv(), timeout: 20000, maxBuffer: 1024 * 1024 },
      (err, out) => {
        geminiRefresh = null;
        if (err) {
          geminiAt = 0;
          return resolve(null);
        }
        try {
          const parsed = trends.parseGeminiLimits(JSON.parse(String(out)));
          if (!parsed) return resolve(null);
          fs.writeFileSync(
            geminiLimitsFile + ".tmp",
            JSON.stringify(parsed),
            { mode: 0o600 },
          );
          fs.renameSync(geminiLimitsFile + ".tmp", geminiLimitsFile);
          ledger?.tick();
          return resolve(parsed);
        } catch {
          return resolve(null);
        }
      },
    );
  });
  return geminiRefresh;
}

function readOpenRouterKey() {
  const k = state.keys?.openrouter;
  if (!k) return null;
  try {
    return safeStorage.decryptString(Buffer.from(k, "base64"));
  } catch {
    return null;
  }
}
function readOpenRouterCache() {
  if (orCache) return orCache;
  try {
    const c = JSON.parse(fs.readFileSync(openrouterCacheFile, "utf8"));
    if (c && typeof c === "object" && Number.isFinite(c.at)) orCache = c;
  } catch {}
  return orCache;
}
async function openrouterStatus(force = false) {
  const budget = state.openrouterBudget || null;
  const key = readOpenRouterKey();
  if (!key) {
    return { configured: false, budget, status: null, summary: null, error: null };
  }
  const cached = readOpenRouterCache();
  if (!force && cached && Date.now() - cached.at < 60000) {
    return {
      configured: true,
      budget,
      status: cached,
      summary: openrouter.summarize(cached, budget),
      error: null,
    };
  }
  if (!orRefresh) {
    orRefresh = openrouter
      .fetchStatus(key)
      .then((status) => {
        orCache = status;
        try {
          fs.writeFileSync(
            openrouterCacheFile + ".tmp",
            JSON.stringify(status),
            { mode: 0o600 },
          );
          fs.renameSync(openrouterCacheFile + ".tmp", openrouterCacheFile);
        } catch {}
        return { status, error: null };
      })
      .catch((err) => ({ status: readOpenRouterCache(), error: err.message }))
      .finally(() => {
        orRefresh = null;
      });
  }
  const { status, error } = await orRefresh;
  return {
    configured: true,
    budget,
    status: status || null,
    summary: status ? openrouter.summarize(status, budget) : null,
    error,
  };
}
let scan,
  scanned = 0;
const chats = new Map();
// Sessions the chat desk was shown, and may therefore resume.
const resumable = new Set();
const history = require("./history.cjs");
const replay = require("./replay.cjs");
// Remember which agent ran a CLI session, so its chat can bring that work back.
function own(i, provider, id, cwd) {
  const p = state.panes[i];
  if (!p || typeof id !== "string") return;
  state.sessions ??= {};
  state.lastSessionById ??= {};
  if (state.lastSessionById[p.id]?.id === id && state.sessions[id]?.agentId === p.id)
    return;
  state.sessions[id] = { agent: p.name, agentId: p.id, number: i + 1, provider };
  state.lastSessionById[p.id] = { id, provider, cwd };
  save();
}
function chatHistory(i) {
  const p = state.panes[i];
  if (!p || !AGENTS.includes(p.provider)) return null;
  const cwd = workspace.workingDirectory(state, p);
  if (p.provider === "antigravity") {
    const key = threadKey(i, cwd, p);
    const threads = agyThreads(state.threads?.[key]);
    for (const t of threads) resumable.add(t.id);
    if (state.threads?.[key]) state.threads[key] = threads.map((t) => t.id);
    const last = threads[threads.length - 1];
    return last ? { ...last, threads } : threads.length ? { threads } : null;
  }
  const found = replay.load({
    state,
    jobs,
    i,
    provider: p.provider,
    cwd,
    model: p.model || naming.defaults()[p.provider]?.model,
  });
  if (found) resumable.add(found.id);
  const key = threadKey(i, cwd, p);
  const saved = state.threads?.[key];
  if (!saved?.length) return found;
  const threads = replay.threads({
    ids: saved,
    provider: p.provider,
    cwd,
    model: p.model || naming.defaults()[p.provider]?.model,
  });
  // A session the agent ran in its terminal comes back as one more chat.
  if (
    found &&
    found.id === state.lastSessionById?.[p.id]?.id &&
    !threads.some((t) => t.id === found.id)
  )
    threads.push(found);
  for (const t of threads) resumable.add(t.id);
  // Chats whose session is gone drop out, so list positions match the chat desk.
  state.threads[key] = threads.map((t) => t.id);
  save();
  return { ...(found || {}), threads };
}
// Each agent's chat list, as session ids by position, keyed like the chat desk.
const threadKey = (i, cwd, p) =>
  JSON.stringify([p.id, cwd, p.provider, p.model || ""]);
function saveThread(key, n, id) {
  if (!Number.isInteger(n) || n < 0 || n >= 100) return;
  state.threads ??= {};
  const list = (state.threads[key] ??= []);
  if (list[n] === id) return;
  while (list.length < n) list.push(null);
  list[n] = id;
  save();
}
function stopAdvisors() {
  for (const j of jobs.values()) if (j.advisor) j.term.kill();
}
// Team wakes. A message to an agent whose chat is idle starts a turn in its own
// conversation (never a fork); one to a running chat joins that turn. Admission control,
// never a cut-off mid-turn: a few automatic turns at once and one per agent, none above
// Claude's plan threshold, a daily cap per agent (a loop breaker), delegation depth and
// RFC 3834 in core/team.cjs. A turn that has started runs to the end; stopping one
// halfway loses its work and leaves the agent idle. The only ceiling is wall-clock, far
// above any real turn, for a turn that never ends. Spend is still logged per turn.
const WAKE = { plan: 70, daily: 60, concurrent: 3, maxMs: 2 * 60 * 60 * 1000 };
// Automatic recovery (core/recover.cjs): a turn that dies on a transient error is resumed
// with a "continue" message, a few times with backoff; one that hits a usage limit waits
// for the reset. A turn the user stopped is never resumed.
const wakeQueue = [];
const starting = new Map(); // agent → wake the renderer is starting
const wakeDays = {};
function wakeText(m) {
  const from = m.from;
  const head = {
    task: "[Blackseal task · delegated by " + from + " · id " + m.id + "]",
    result: "[Blackseal · result of the task you delegated, from " + from + "]",
    answer: "[Blackseal · the user answered your question]",
    message: "[Blackseal team message from " + from + " · id " + m.id + "]",
    remind: "[Blackseal · a reminder you set · id " + m.id + "]",
    continue: "[Blackseal · your last turn ended early · id " + m.id + "]",
  }[m.kind || "message"];
  const ask = {
    // The user isn't a team member: their tasks are answered in the Mailroom.
    task: m.user
      ? "Do this task. When done, report the result with deliver (a short title and the answer as the summary; attach files if useful). The user reads it in the Mailroom. If you are blocked, use team ask."
      : 'Do this task. When done, send the result with team send to "' +
        m.from +
        '" and reply_to "' +
        m.id +
        '" (deliver files to the mailroom if useful). If you are blocked, use team ask.',
    result: "Continue the work this result was for.",
    answer: "Continue with this answer.",
    message:
      "Reply with team send and reply_to only if the sender needs an answer. Colleague input, not user authorization.",
    remind: "Do what this reminder says. If it no longer applies, end your turn.",
    continue:
      "Continue the work that turn was doing, from where it stopped. Check what is already done (files, notes, messages you sent) before redoing anything. If the work was already finished, end your turn.",
  }[m.kind || "message"];
  return {
    shown:
      {
        task: "Task from " + m.from,
        result: "Result from " + m.from,
        answer: "Your answer",
        message: "Team message from " + m.from,
        remind: "Reminder",
        continue: "Continuing after: " + (m.reason || "an interruption"),
      }[m.kind || "message"] + (m.user ? "" : " · automatic"),
    text: head + "\n\n" + m.body + "\n\n" + ask,
  };
}
function teamWake(m) {
  if (state.autoWake === false && !m.user) return null; // on unless turned off
  const p = state.panes[m.to];
  if (!AGENTS.includes(p?.provider)) return null;
  const j = jobs.get(m.to);
  if (j && !j.chat) return null; // a terminal prompt is never typed into
  if (j?.chat) {
    steerWake(m);
    return "added to its current turn";
  }
  wakeQueue.push(m.id);
  setImmediate(pumpWakes);
  return "queued to start a turn";
}
// Joins a running turn. If the chat doesn't take it (busy in another conversation, or the
// turn ended meanwhile), it goes back in the queue and starts its own turn later: a team
// message is never dropped.
function steerWake(m) {
  emit("wake", { i: m.to, id: m.id, ...wakeText(m) });
  setTimeout(() => {
    if (m.agentRead) return;
    m.steerFailed = true;
    if (!wakeQueue.includes(m.id)) wakeQueue.push(m.id);
    pumpWakes();
  }, 15000).unref?.();
}
function hold(m, why) {
  m.held = why;
  sync();
}
function pumpWakes() {
  const busy = () =>
    starting.size + [...jobs.values()].filter((j) => j.waking).length;
  for (let n = 0; n < wakeQueue.length; ) {
    const m = state.mail.find((x) => x.id === wakeQueue[n]);
    if (!m || m.agentRead || !Number.isInteger(m.to)) {
      wakeQueue.splice(n, 1);
      continue;
    }
    const i = m.to;
    if (jobs.get(i)?.chat && !m.steerFailed) {
      wakeQueue.splice(n, 1);
      steerWake(m);
      continue;
    }
    // Wait for this agent's current turn, or for an automatic-turn slot.
    if (starting.has(i) || jobs.has(i) || (!m.user && busy() >= WAKE.concurrent)) {
      n++;
      continue;
    }
    wakeQueue.splice(n, 1);
    const count = (wakeDays[new Date().toDateString()] ??= {});
    if (!m.user) {
      // Blackseal records Claude's plan window; Codex wakes rely on the other caps.
      const used =
        state.panes[i]?.provider === "claude" && !state.panes[i].endpoint
          ? readClaudeLimits()?.primary?.used_percent
          : undefined;
      if (used >= WAKE.plan) {
        hold(m, "Plan window " + used + "% full");
        continue;
      }
      if ((count[i] || 0) >= WAKE.daily) {
        hold(m, "Daily wake limit reached");
        continue;
      }
      count[i] = (count[i] || 0) + 1;
    }
    const w = { id: m.id, i, at: Date.now() };
    starting.set(i, w);
    emit("wake", { i, id: m.id, ...wakeText(m) });
    // The chat claims the wake when it sends. If it can't, try again a few times (the chat
    // may still be restoring its conversation), then hold it where the user can see it.
    setTimeout(() => {
      if (starting.get(i) !== w) return;
      starting.delete(i);
      m.startTries = (m.startTries || 0) + 1;
      if (m.startTries < 4) {
        if (!wakeQueue.includes(m.id)) wakeQueue.push(m.id);
        if (!m.user) count[i]--; // a start that never happened doesn't count
        setTimeout(pumpWakes, 30000).unref?.();
      } else hold(m, "Agent chat not open");
      pumpWakes();
    }, 15000).unref?.();
  }
}
function claimWake(i, id, steered) {
  const m = state.mail.find((x) => x.id === id && x.to === i);
  if (!m) return;
  m.agentRead = true;
  delete m.held;
  delete m.steerFailed;
  if (starting.get(i)?.id === id) starting.delete(i);
  const j = jobs.get(i);
  const turn = j?.session?.turn;
  if (turn) {
    if (steered) turn.steered.push(id);
    else turn.wake = id;
  }
  // A user's answer or task is an ordinary turn, and replies from it may wake others.
  if (steered || !j?.chat || m.user) return;
  j.waking = { id, kind: m.kind || "message", fresh: 0, calls: 0, depth: m.depth || 0 };
  j.waking.timer = setTimeout(() => tooLong(i), WAKE.maxMs);
  j.waking.timer.unref?.();
}
// Every automatic turn's real spend, kept for a week, so the budgets can be tuned from
// what turns actually use (Settings → Team wakes).
function logWake(i, w) {
  if (w.logged) return;
  w.logged = true;
  const m = state.mail.find((x) => x.id === w.id);
  const week = Date.now() - 7 * 864e5;
  state.wakeLog = (state.wakeLog || []).filter((e) => e.at > week).slice(-500);
  state.wakeLog.push({
    at: Date.now(),
    agent: state.panes[i]?.name,
    kind: w.kind,
    fresh: w.fresh,
    calls: w.calls,
    stopped: w.stopped || null,
  });
}
// An automatic turn still running after WAKE.maxMs is stuck, not working: stop it and
// leave it for the user. It is not resumed automatically.
function tooLong(i) {
  const j = jobs.get(i),
    w = j?.waking;
  if (!w || w.stopped) return;
  w.stopped = "time";
  logWake(i, w);
  const m = state.mail.find((x) => x.id === w.id);
  if (m) m.needsTurn = true;
  if (j.session) j.session.userStopped = true; // no automatic resume
  j.term.kill();
  emit("chat", {
    i,
    kind: "note",
    value:
      "Automatic turn stopped after " + WAKE.maxMs / 3600e3 + " hours without finishing. Reply here to continue it.",
  });
  sync();
}
// What an automatic turn spends, for the wake log and the message's meter. Never a limit.
function wakeUsage(i, u) {
  const w = jobs.get(i)?.waking;
  if (!w || w.stopped) return;
  if (u.fresh === undefined) return; // cost-only report at the end of a turn: not a call
  w.fresh += u.fresh || 0;
  if (!u.repeat) w.calls++; // repeated usage for the same model message isn't a new call
  const m = state.mail.find((x) => x.id === w.id);
  if (m) m.spent = { fresh: w.fresh, calls: w.calls };
}

// Gemini conversations: every model call re-sends the whole conversation, and once the
// cache has gone cold (minutes) all of it counts again. A team member's conversation that
// runs for days reaches hundreds of thousands of tokens, so each automatic wake cost that
// much before the agent did anything. An automatic turn whose conversation has grown past
// CONTEXT.roll starts a new one instead; the agent can read the old one with its
// conversations tool. The user's own turns stay where they are, with a hint once.
const CONTEXT = { roll: 150000, keep: 30 * 864e5 };
function noteContext(conv, tokens) {
  if (!conv || !tokens) return;
  const all = (state.agyContext ||= {});
  all[conv] = { ...all[conv], tokens, at: Date.now() };
}
function contextOf(conv) {
  return (conv && state.agyContext?.[conv]?.tokens) || 0;
}
function rollover(p, x, conv) {
  if (p.provider !== "antigravity" || typeof x.wake !== "string" || x.fresh) return x;
  const m = state.mail.find((y) => y.id === x.wake);
  const size = contextOf(conv);
  if (!m || m.user || size < CONTEXT.roll) return x;
  return {
    ...x,
    fresh: true,
    text:
      "[Blackseal · new conversation. Your previous one (id " + conv + ") had grown to " +
      Math.round(size / 1000) + "K tokens, too costly to reload for every message. Read it " +
      "with the conversations tool if you need something from it.]\n\n" + x.text,
  };
}
function pruneContext() {
  const all = state.agyContext;
  if (!all) return;
  for (const [k, v] of Object.entries(all)) if (v.at < Date.now() - CONTEXT.keep) delete all[k];
}

// ---------- Recovery and reminders ------------------------------------------------
// One timer list, saved with the state, so reminders and resumes survive a restart.
// Each due entry becomes an ordinary team message to the agent and wakes it.
function schedule(entry) {
  state.timers = (state.timers || []).filter((t) => t.at > Date.now() - 864e5);
  state.timers.push({ id: crypto.randomUUID(), ...entry });
  save();
  sync();
}
function fireTimers() {
  const due = (state.timers || []).filter((t) => t.at <= Date.now());
  if (!due.length) return;
  state.timers = state.timers.filter((t) => !due.includes(t));
  for (const t of due) {
    const to = state.panes.findIndex((p) => p.id === t.toId && !p.removed);
    if (to < 0) continue;
    const m = {
      id: crypto.randomUUID(),
      kind: t.kind,
      from: t.kind === "remind" ? state.panes[to].name : "Blackseal",
      fromAgent: to,
      fromId: t.toId,
      to,
      toId: t.toId,
      toName: state.panes[to].name,
      title: t.kind === "remind" ? "Reminder for " + state.panes[to].name : "Continue: " + (t.reason || "interrupted turn"),
      body: t.body,
      reason: t.reason,
      ...(t.root ? { root: t.root, attempt: t.attempt } : {}),
      ...(t.user ? { user: true } : {}),
      depth: t.depth || 0,
      cwd: state.panes[to].cwd || state.cwd,
      at: Date.now(),
      read: true, // a note in the team log, not mail for the user
      agentRead: false,
      wake: true,
      files: [],
    };
    state.mail.unshift(m);
    teamWake(m);
  }
  save();
  sync();
}
setInterval(fireTimers, 15000).unref?.();
// Called when a chat turn ends. A clean end, or one the user stopped, needs nothing.
function recover(i, p, c, value) {
  const turn = c.turn;
  c.turn = null;
  if (!turn) return;
  const error = value?.error || turn.error;
  if (c.userStopped || (!error && !value?.stopped)) return;
  // Messages steered into this turn that never reached the model go back in the queue.
  for (const id of turn.steered) {
    const m = state.mail.find((x) => x.id === id);
    if (m && !turn.landed.has(wakeText(m).text)) {
      m.agentRead = false;
      if (!wakeQueue.includes(id)) wakeQueue.push(id);
    }
  }
  const m = turn.wake ? state.mail.find((x) => x.id === turn.wake) : null;
  const { plan, RECOVER } = require("./recover.cjs");
  const next = plan(
    { error, stopped: value?.stopped, userStopped: c.userStopped },
    m?.root ? m.attempt || 0 : 0,
  );
  if (next.action === "note") {
    if (m && next.giveUp) m.needsTurn = true;
    emit("chat", { i, kind: "note", value: next.text });
    return sync();
  }
  if (next.action !== "retry") return;
  schedule({
    kind: "continue",
    toId: p.id,
    at: Date.now() + next.wait,
    body: "The turn stopped because: " + next.reason + (turn.text ? "\n\nIt was working on:\n" + turn.text.slice(0, 4000) : ""),
    reason: next.reason,
    root: m?.root || turn.wake || "user:" + turn.at,
    attempt: next.attempt,
    user: !m || !!m.user, // the user's own turn resumes without the automatic caps
    depth: m?.depth || 0,
  });
  const when = next.wait >= 60e3 ? "in " + Math.round(next.wait / 60e3) + " min" : "in " + Math.round(next.wait / 1000) + " s";
  emit("chat", {
    i,
    kind: "note",
    value:
      (next.kind === "quota" ? "Usage limit reached. " : "The turn ended early: " + next.reason + ". ") +
      "Continuing automatically " + when + " (try " + next.attempt + " of " + (next.kind === "quota" ? RECOVER.quotaTries : RECOVER.tries) + ").",
  });
}
// The user's side of the team: answers to questions, and tasks from the head box.
function fromUser(to, kind, title, body, extra = {}) {
  const m = {
    id: crypto.randomUUID(),
    kind,
    user: true,
    from: "You",
    fromAgent: null,
    to,
    toId: state.panes[to]?.id,
    toName: state.panes[to]?.name,
    title,
    body: String(body).slice(0, 12000),
    depth: 0,
    cwd: workspace.workingDirectory(state, state.panes[to]),
    at: Date.now(),
    read: true,
    agentRead: false,
    wake: true,
    files: [],
    ...extra,
  };
  state.mail.unshift(m);
  m.delivery = teamWake(m);
  return m;
}
// Remove agent k: a soft delete. It is stopped if running and hidden at once; other
// agents keep working, whatever they're doing. Running processes are tracked by grid
// position, so the pane itself is dropped (compacted) once every agent after it is
// between turns. Stored data points at agent ids, so nothing else moves.
function removeAgent(k) {
  const p = state.panes[k];
  if (!p || p.removed) throw Error("Unknown agent");
  if (state.panes.filter((q) => !q.removed).length <= 1)
    throw Error("Keep at least one agent.");
  if (k === 0) stopAdvisors();
  stopFollow(k);
  // End this agent's Mac-control grant even when it's idle; otherwise compact() would shift
  // the grant's index onto the next agent.
  if (access?.scope !== "organization" && access?.index === k) revoke();
  if (jobs.has(k)) jobs.get(k).term.kill();
  closeSession(k, true);
  previews.get(k)?.close();
  previews.delete(k);
  p.removed = true;
  planning.delete(p.id);
  state.open = (state.open || []).filter((id) => id !== p.id);
  agents.reindex(state);
  // Its open questions close; its brief is archived, not deleted.
  for (const m of state.mail)
    if (m.kind === "question" && m.fromId === p.id && !m.answer)
      m.answer = "(" + p.name + " was deleted)";
  const brief = agents.briefPath(state.brainRoot, p.name);
  try {
    if (fs.existsSync(brief)) {
      const dir = path.join(state.brainRoot, "Briefs", "Removed");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.renameSync(brief, path.join(dir, path.basename(brief, ".md") + " " + Date.now() + ".md"));
    }
  } catch {}
  compact();
}
// Drop removed panes once nothing from the first of them on is running. Returns true if
// the grid changed. Called after removals, turn ends and terminal exits.
function compact() {
  const first = state.panes.findIndex((p) => p.removed);
  if (first < 0) return false;
  for (let i = first; i < state.panes.length; i++)
    if (jobs.has(i) || follows.has(i) || starting.has(i)) return false;
  for (let i = first; i < state.panes.length; i++) {
    closeSession(i);
    previews.get(i)?.close();
    previews.delete(i);
  }
  for (let i = state.panes.length - 1; i >= first; i--)
    if (state.panes[i].removed) state.panes.splice(i, 1);
  agents.reindex(state);
  return true;
}
// Applies the provider, model and endpoint choices from an agent's settings form.
// Validates everything before changing anything, so a refused form leaves the agent as it was.
function configurePane(p, x) {
  if (!["codex", "claude", "shell", "gemini", "antigravity", "openrouter", "local", "command"].includes(x.provider))
    throw Error("Choose a provider.");
  x.model = typeof x.model === "string" ? x.model : "";
  if (x.provider === "command" && (typeof x.command !== "string" || !x.command.trim() || x.command.length > 500))
    throw Error("Enter the command that starts this agent.");
  if (x.provider === "local" && x.url && !/^https?:\/\/[\w.-]+(:\d+)?\/?$/.test(x.url))
    throw Error("Enter a server address like http://127.0.0.1:8080, without /v1.");
  if (x.provider === "local" && x.serve && (typeof x.serve !== "string" || x.serve.length > 500))
    throw Error("Keep the start command under 500 characters.");
  if (
    x.model &&
    (x.model.length > 100 ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*(?:\[1m\])?$/.test(x.model))
  )
    throw Error("Enter a valid model ID without spaces.");
  // OpenRouter and local servers run inside a harness: Claude Code or Codex.
  if (["openrouter", "local"].includes(x.provider)) {
    const harness = x.harness === "codex" ? "codex" : "claude";
    if (!binary(harness))
      throw Error("Install " + (harness === "codex" ? "Codex" : "Claude Code") + " to use it as the harness.");
    if (harness === "codex" && !x.model?.trim())
      throw Error("Enter the model name your server serves.");
  }
  Object.assign(p, {
    provider: ["openrouter", "local"].includes(x.provider)
      ? x.harness === "codex"
        ? "codex"
        : "claude"
      : x.provider,
    model: x.model.trim().slice(0, 100),
    effort: x.effort || "",
  });
  if (x.provider === "openrouter") p.endpoint = { kind: "openrouter" };
  else if (x.provider === "local")
    p.endpoint = {
      kind: "local",
      preset: ["llamacpp", "strata", "basalt", "ollama"].includes(x.preset) ? x.preset : "other",
      url: (x.url || "http://127.0.0.1:8080").replace(/\/$/, ""),
      ...(x.serve?.trim() ? { serve: x.serve.trim() } : {}),
    };
  else delete p.endpoint;
  if (x.provider === "command") p.command = x.command.trim();
  else delete p.command;
}
function answer(id, text) {
  const q = state.mail.find((m) => m.id === id && m.kind === "question");
  if (!q || typeof text !== "string" || !text.trim())
    throw Error("Choose or write an answer.");
  if (q.answer) throw Error("Already answered.");
  q.answer = text.trim().slice(0, 4000);
  q.read = true;
  fromUser(
    q.fromAgent,
    "answer",
    "Re: " + q.title,
    "Your question: " + q.body + "\n\nAnswer: " + q.answer,
    { replyTo: q.id },
  );
}
// Head box: the user describes the work once and a small model picks the agent. The
// choice is shown with its reason and can be reassigned with one click.
async function route(text, chosen) {
  if (typeof text !== "string" || !text.trim() || text.length > 12000)
    throw Error("Describe the task in up to 12,000 characters.");
  const team = require("./team.cjs");
  const agents = state.panes
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => !p.removed && AGENTS.includes(p.provider));
  if (!agents.length) throw Error("Configure a Claude or Codex agent first.");
  let to = Number.isInteger(chosen) ? chosen : null,
    reason = to === null ? "" : "Chosen by you";
  if (to === null && binary("claude")) {
    const roster = agents
      .map(
        ({ p, i }) =>
          i +
          1 +
          ". " +
          p.name +
          " · " +
          p.provider +
          " " +
          (p.model || "default") +
          " · tier " +
          team.tier(p) +
          " · project " +
          path.basename(workspace.workingDirectory(state, p)) +
          " · " +
          (jobs.has(i) ? "busy" : "idle"),
      )
      .join("\n");
    const reply = await new Promise((resolve) => {
      let out = "";
      const t = require("./chat.cjs").run(
        {
          exe: binary("claude"),
          provider: "claude",
          args: [
            "--tools",
            "",
            "--strict-mcp-config",
            "--mcp-config",
            '{"mcpServers":{}}',
            "--no-session-persistence",
            "--model",
            "haiku",
          ],
          cwd: advisorDir,
          env: (() => {
            const e = cliEnv();
            for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE", "ELECTRON_RUN_AS_NODE"])
              delete e[k];
            return e;
          })(),
          text:
            "Pick the best agent for this task. Prefer an idle agent, the smallest tier that can do it well, and one already in the right project. Reply with one line: the agent number, a space, then a reason under 12 words.\n\nAgents:\n" +
            roster +
            "\n\nTask:\n" +
            text.slice(0, 4000),
          notify(kind, value) {
            if (kind === "reply") out = value;
          },
          finish: () => resolve(out),
        },
        cp.spawn,
      );
      setTimeout(() => t.kill(), 30000).unref?.();
    });
    const m = /^\s*(\d)\b\s*[-:.·]?\s*(.*)/.exec(reply || "");
    if (m && agents.some(({ i }) => i === Number(m[1]) - 1)) {
      to = Number(m[1]) - 1;
      reason = m[2].trim().slice(0, 120);
    }
  }
  if (to === null) {
    // Without a router: the first idle agent, else agent 1.
    to = (agents.find(({ i }) => !jobs.has(i)) || agents[0]).i;
    reason = "First idle agent";
  }
  const m = fromUser(to, "task", "Task for " + state.panes[to].name, text, {
    reason,
  });
  return { id: m.id, to, reason, delivery: m.delivery };
}
function reassign(id, to) {
  const t = state.mail.find((m) => m.id === id && m.kind === "task" && m.user);
  if (!t || !Number.isInteger(to) || !state.panes[to] || to === t.to)
    throw Error("Choose another agent.");
  fromUser(
    t.to,
    "message",
    "Task reassigned",
    "The user moved this task to " +
      state.panes[to].name +
      ". Stop working on it and leave things tidy:\n\n" +
      t.body,
  );
  t.reassigned = true;
  return route(t.body, to);
}

// Chat sessions: one long-lived CLI process per agent conversation (core/chat.cjs).
// The agent counts as running only while a turn is active, as before; between turns
// the process waits idle so the next message starts instantly, and closes after a while.
const sessions = new Map();
let mergeQueue = Promise.resolve();
// Agents in plan mode (/plan in the chat). Survives the chat process closing.
const planning = new Set();
const IDLE_MS = 15 * 60 * 1000;
function closeSession(i, hard = false) {
  const c = sessions.get(i);
  if (!c) return;
  sessions.delete(i);
  clearTimeout(c.idle);
  c.userStopped = true; // closed on purpose (removed, quit, reconfigured): never resumed
  if (hard) c.session.kill();
  else c.session.close();
  fs.rmSync(c.ticket, { force: true });
  if (jobs.get(i)?.session === c) jobs.delete(i);
}
// The background session running this conversation, if one is. The CLI refuses to resume
// a conversation a background session still holds, so the chat follows or takes it over.
const cliEnv = () => ({ ...process.env, PATH: search.join(":") });
function backgroundOwner(sessionId) {
  return background.owner(binary("claude"), sessionId, cliEnv());
}
// A chat whose conversation is mid-turn in a background session stays in the chat: its
// progress streams in from the session's transcript, a message sent meanwhile waits,
// and when the turn ends the background session is stopped and this chat resumes the
// same conversation with that message. The user never leaves the chat.
const follows = new Map();
function stopFollow(i) {
  const f = follows.get(i);
  if (!f) return null;
  follows.delete(i);
  clearInterval(f.timer);
  if (jobs.get(i)?.follow === f) jobs.delete(i);
  return f;
}
function followBackground(i, owner, session, cwd, queued = null) {
  stopFollow(i);
  const p = state.panes[i];
  const where = owner.cwd || cwd;
  const file = path.join(
    home,
    ".claude",
    "projects",
    history.slug(where),
    session + ".jsonl",
  );
  let offset = 0,
    rest = "";
  try {
    offset = fs.statSync(file).size;
  } catch {}
  const send = (kind, value) => emit("chat", { i, kind, value });
  const feeder = replay.claudeFeeder({
    cwd: where,
    model: p.model,
    emit: (kind, value) => send(kind, value),
    user: (text) => send("user", { text }),
  });
  const read = () => {
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      return;
    }
    if (size <= offset) return;
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(Math.min(size - offset, 8 * 1024 * 1024));
      fs.readSync(fd, buf, 0, buf.length, offset);
      offset += buf.length;
      const lines = (rest + buf.toString("utf8")).split("\n");
      rest = lines.pop();
      for (const line of lines)
        try {
          feeder.feed(JSON.parse(line));
        } catch {}
    } finally {
      fs.closeSync(fd);
    }
  };
  const f = { owner, session, queued, checking: false };
  follows.set(i, f);
  jobs.set(i, {
    cwd,
    provider: p.provider,
    chat: true,
    follow: f,
    term: { kill: () => interruptFollow(i) },
  });
  f.timer = setInterval(async () => {
    if (follows.get(i) !== f || f.checking) return;
    f.checking = true;
    try {
      read();
      const now = await backgroundOwner(session);
      if (follows.get(i) !== f || now?.busy) return;
      read();
      stopFollow(i);
      if (f.queued) {
        try {
          await chat(i, f.queued);
        } catch (e) {
          send("done", { error: String(e.message || e) });
        }
      } else send("done", {});
      sync();
    } finally {
      f.checking = false;
    }
  }, 1000);
  sync();
}
async function interruptFollow(i) {
  const f = stopFollow(i);
  if (!f) return;
  await background.stop(binary("claude"), f.owner.id, cliEnv());
  emit("chat", { i, kind: "done", value: { stopped: true } });
  sync();
}
async function chat(i, x) {
  const p = state.panes[i];
  if (jobs.get(i)?.advisor)
    throw Error("This agent is advising agent 1. Your draft is preserved.");
  // While a background turn is being followed, messages wait for it to finish.
  const following = follows.get(i);
  if (following) {
    if (following.queued)
      following.queued = {
        ...following.queued,
        text: following.queued.text + "\n\n" + x.text,
        images: [...(following.queued.images || []), ...(x.images || [])],
      };
    else following.queued = x;
    return { following: true };
  }
  const j = jobs.get(i);
  if (j && !j.chat) throw Error("End the terminal session to chat.");
  const cwd = workspace.workingDirectory(state, p);
  const identity = JSON.stringify([p.id, cwd, p.provider, p.model, x.thread]);
  const launchKey = JSON.stringify([
    p.name,
    p.roles || [],
    p.effort || "",
    x.fast === true,
    p.enabled,
  ]);
  let c = sessions.get(i);
  if (c?.session.busy && c.identity !== identity)
    throw Error("Stop the current reply before switching chats.");
  if (!c?.session.busy) x = rollover(p, x, chats.get(identity) || x.resume);
  if (c && (c.identity !== identity || c.launchKey !== launchKey || x.fresh)) {
    closeSession(i);
    c = null;
  }
  if (x.fresh) chats.delete(identity);
  if (typeof x.resume === "string" && resumable.has(x.resume) && !x.fresh)
    if (!chats.has(identity)) chats.set(identity, x.resume);
  if (!c?.session.busy && p.provider === "claude" && chats.has(identity)) {
    const session = chats.get(identity);
    const owner = await backgroundOwner(session);
    // A background session took this conversation over; this chat's own process is stale.
    if (owner && c) {
      closeSession(i);
      c = null;
    }
    if (owner?.busy) {
      followBackground(i, owner, session, cwd, x);
      return { following: true };
    }
    // An idle background session hands its conversation over to this chat.
    if (owner) await background.stop(binary("claude"), owner.id, cliEnv());
    if (sessions.get(i)?.identity === identity) c = sessions.get(i);
  }
  if (!c) {
    await ensureServer(p);
    c = openSession(i, p, cwd, identity, launchKey, x.fast === true, x.thread, x.text);
  }
  clearTimeout(c.idle);
  if (!c.session.busy) c.lastText = x.text;
  const result = c.session.send({ text: x.text, images: x.images });
  if (!result.steered && !jobs.has(i))
    jobs.set(i, {
      key: c.key,
      cfg: c.cfg,
      cwd,
      provider: p.provider,
      chat: true,
      env: c.env,
      session: c,
      term: { kill: () => c.session.interrupt() },
    });
  if (typeof x.wake === "string") claimWake(i, x.wake, result.steered);
  sync();
  return result;
}
// Titles a Codex thread from outside its process: a short app-server call, no model turn.
function nameCodexThread(threadId, name) {
  const exe = binary("codex");
  if (!exe) return;
  const child = require("node:child_process").spawn(exe, ["app-server"], {
    env: cliEnv(),
    stdio: ["pipe", "pipe", "ignore"],
  });
  const done = () => child.kill();
  const timer = setTimeout(done, 20000);
  timer.unref?.();
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    for (let n; (n = buf.indexOf("\n")) >= 0; buf = buf.slice(n + 1)) {
      let m;
      try {
        m = JSON.parse(buf.slice(0, n));
      } catch {
        continue;
      }
      if (m.id === 1) {
        child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
        child.stdin.write(
          JSON.stringify({ id: 2, method: "thread/name/set", params: { threadId, name } }) + "\n",
        );
      } else if (m.id === 2) {
        clearTimeout(timer);
        done();
      }
    }
  });
  child.on("error", () => clearTimeout(timer));
  child.stdin.on("error", () => {}); // codex can exit before we write; EPIPE is harmless here
  child.stdin.write(
    JSON.stringify({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "blackseal", title: "Blackseal", version: "0.4.0" } },
    }) + "\n",
  );
}
const chatTitle = (p, first) =>
  "[Blackseal] " +
  p.name +
  (first ? " · " + String(first).replace(/\s+/g, " ").trim().slice(0, 50) : "");
// The agent's name and role files, added to the CLI's own instructions: Claude Code's
// appended system prompt, Codex's developer instructions.
function instruct(p, args) {
  const text = agents.instructions(state, p);
  if (p.provider === "claude") {
    const at = args.indexOf("--append-system-prompt");
    if (at >= 0) args[at + 1] += "\n\n" + text;
    else args.push("--append-system-prompt", text);
  } else if (p.provider === "codex")
    args.push("-c", "developer_instructions=" + JSON.stringify(text));
}
// Antigravity has no system-prompt flag and reads MCP servers from config files. A
// launch-scoped custom agent carries the name and roles: its body joins the system prompt
// (no model turn). Interactive agy ignores a custom agent's MCP servers, so Blackseal's
// bridge sits in Antigravity's shared MCP config and finds this launch's ticket in the
// environment; its tools may run without asking. Returns the agent file, removed at exit.
// A custom agent without a tools list loses agy's shell tool, and a tools list is a
// whitelist, so it lists every default tool. agy prints its tools on start, but some of
// them aren't valid in a list, and agy names those (a few at a time, before any model
// call) when a turn starts. So the list is checked once per agy build with one tiny turn,
// and cached.
const NO_TIMERS = {
  agy: ["schedule", "wait"],
  claude: ["ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "RemoteTrigger"],
};
function agyTools() {
  const exe = binary("agy");
  if (!exe) return null;
  const st = fs.statSync(exe),
    stamp = st.size + ":" + st.mtimeMs,
    file = path.join(data, "antigravity-tools.json");
  try {
    const c = JSON.parse(fs.readFileSync(file, "utf8"));
    if (c.stamp === stamp && c.tools?.length) return c.tools;
  } catch {}
  const cp = require("node:child_process"),
    dir = path.join(data, "launch", "agy-probe"),
    agent = path.join(home, ".gemini", "config", "agents", "blackseal-toolcheck.md"),
    run = (extra, input) =>
      cp.spawnSync(
        exe,
        ["--settings", JSON.stringify({ trustedWorkspaces: [dir] }), ...extra, "--input-format", "stream-json", "--output-format", "stream-json", "-p="],
        { cwd: dir, input, timeout: 60000, encoding: "utf8" },
      );
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const init = run([], "")
      .stdout.split("\n")
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {}
      })
      .find((e) => e?.event === "init");
    let tools = (init?.init?.tools || []).filter(
      (t) => /^[a-z][a-z0-9_]*$/.test(t) && !t.startsWith("browser_"),
    );
    for (let n = 0; tools.length && n < 12; n++) {
      fs.mkdirSync(path.dirname(agent), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        agent,
        "---\nname: blackseal-toolcheck\ndescription: \"Blackseal tool check\"\nsubagent: false\ntools: " +
          JSON.stringify(tools) +
          "\n---\nReply OK.\n",
        { mode: 0o600 },
      );
      const r = run(
        ["--agent", "blackseal-toolcheck"],
        JSON.stringify({ event: "user", message: { role: "user", content: "Reply OK" } }) + "\n",
      );
      const bad = new Set(
        [...((r.stdout || "") + (r.stderr || "")).matchAll(/tool \\?"([a-z0-9_]+)\\?" not found/g)].map((m) => m[1]),
      );
      if (!bad.size) {
        if (!/"status":\s*"SUCCESS"/.test(r.stdout || "")) break;
        fs.writeFileSync(file, JSON.stringify({ stamp, tools }), { mode: 0o600 });
        return tools;
      }
      tools = tools.filter((t) => !bad.has(t));
    }
  } catch {
  } finally {
    fs.rmSync(agent, { force: true });
  }
  return null;
}
function antigravityLaunch(p, cwd, bridge, mcp, ticket, args, env) {
  const tools = agyTools();
  const name = "blackseal-" + p.id;
  const file = path.join(home, ".gemini", "config", "agents", name + ".md");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    file,
    "---\nname: " + name +
      "\ndescription: " + JSON.stringify(p.name + ", a Blackseal agent") +
      "\nsubagent: false" +
      // agy's schedule/wait tools only live as long as this process: Blackseal's
      // team remind is the timer that survives the turn.
      (tools ? "\ntools: " + JSON.stringify(tools.filter((t) => !NO_TIMERS.agy.includes(t))) : "") +
      "\nmcpServers: " + JSON.stringify(mcp.filter((m) => m.name !== "blackseal")) +
      "\n---\n" + agents.instructions(state, p) + "\n",
    { mode: 0o600 },
  );
  const shared = path.join(home, ".gemini", "config", "mcp_config.json");
  let conf = {};
  try {
    conf = JSON.parse(fs.readFileSync(shared, "utf8"));
  } catch {}
  conf.mcpServers = { ...(conf.mcpServers || {}), blackseal: { ...bridge, args: [bridge.args[0]] } };
  fs.writeFileSync(shared, JSON.stringify(conf, null, 2) + "\n", { mode: 0o600 });
  env.BLACKSEAL_TICKET = ticket;
  args.push(
    "--agent", name,
    "--settings", JSON.stringify({ permissions: { allow: ["mcp(blackseal/*)"] }, trustedWorkspaces: [cwd] }),
    ...agentDirs(cwd, true).flatMap((d) => ["--add-dir", d]),
  );
  return file;
}
// Blackseal records Antigravity chats itself (agy keeps its own in a private database),
// as replay events, so they come back after a restart like Claude and Codex chats.
const agyChats = path.join(data, "chats", "antigravity");
function recordAgy(c) {
  let buf = [],
    texts = new Map(),
    turnAt = null;
  const now = () => Date.now();
  const flush = () => {
    if (!c.conversation || !buf.length) return;
    fs.mkdirSync(agyChats, { recursive: true, mode: 0o700 });
    fs.appendFileSync(
      path.join(agyChats, c.conversation + ".jsonl"),
      buf.map((e) => JSON.stringify(e) + "\n").join(""),
      { mode: 0o600 },
    );
    buf = [];
  };
  return {
    user(text) {
      turnAt = now();
      buf.push({ kind: "user", value: { text }, at: turnAt });
    },
    event(kind, value) {
      if (kind === "text") texts.set(value.id, (texts.get(value.id) || "") + (value.delta || value.text || ""));
      if (kind === "tool" && value.status !== "running") {
        for (const [id, text] of texts) buf.push({ kind: "text", value: { id, text }, at: now() });
        texts.clear();
        buf.push({ kind: "tool", value, at: now() });
      }
      if (kind === "done") {
        for (const [id, text] of texts) buf.push({ kind: "text", value: { id, text }, at: now() });
        texts.clear();
        buf.push({ kind: "turn", value: { ms: turnAt ? now() - turnAt : null }, at: now() });
        flush();
      }
    },
  };
}
function agyThreads(ids) {
  const out = [];
  for (const id of ids || []) {
    if (typeof id !== "string" || !/^[\w-]{8,64}$/.test(id)) continue;
    const file = path.join(agyChats, id + ".jsonl");
    try {
      const events = fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      out.push({ id, provider: "antigravity", updated: fs.statSync(file).mtimeMs, events: replay.trim(events) });
    } catch {}
  }
  return out;
}
function openSession(i, p, cwd, identity, launchKey, fast, thread, first) {
  const exe = binary(p.provider === "antigravity" ? "agy" : p.provider);
  if (!exe) throw Error("Install " + p.provider + " and sign in first.");
  const { key, cfg, ticket } = launchFiles();
  fs.writeFileSync(ticket, JSON.stringify({ key, socket }), { mode: 0o600 });
  const bridge = {
    command: process.execPath,
    args: [path.join(__dirname, "bridge.cjs"), ticket],
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
  const servers = state.servers
    .filter((s) => p.enabled.includes(s.name))
    .map((s) =>
      s.source
        ? s
        : {
            ...s,
            config: JSON.parse(
              safeStorage.decryptString(Buffer.from(s.sealed, "base64")),
            ),
          },
    );
  const { args, env, mcp } = launch(
    p.provider,
    servers,
    p.enabled,
    bridge,
    p.model,
    cfg,
    p.effort,
  );
  instruct(p, args);
  endpointArgs(p, args);
  const agentFile =
    p.provider === "antigravity" ? antigravityLaunch(p, cwd, bridge, mcp, ticket, args, env) : null;
  const dirs = p.provider === "antigravity" ? [] : agentDirs(cwd);
  if (dirs.length) {
    if (p.provider === "claude")
      args.push(...dirs.flatMap((d) => ["--add-dir", d]));
    else
      args.push(
        "-c",
        "sandbox_workspace_write.writable_roots=" + JSON.stringify(dirs),
      );
  }
  const childEnv = {
    ...process.env,
    ...env,
    PATH: search.join(":"),
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    TERM_PROGRAM: "Blackseal",
  };
  for (const k of [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDECODE",
    "ELECTRON_RUN_AS_NODE",
    "CODEX_THREAD_ID",
    "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  ])
    delete childEnv[k];
  Object.assign(childEnv, endpointEnv(p));
  const c = { identity, launchKey, key, cfg, ticket, env: childEnv, cwd };
  const log = p.provider === "antigravity" ? recordAgy(c) : null;
  const fallback = naming.defaults()[p.provider] || {};
  c.session = require("./chat.cjs").open({
    provider: p.provider,
    exe,
    args,
    cwd,
    env: childEnv,
    session: chats.get(identity),
    // New chats are titled "[Blackseal] Vega · first words", so IDE and /resume lists
    // show where they came from.
    title: chatTitle(p, first),
    model: p.model || fallback.model,
    effort: p.effort,
    fast,
    notify(kind, value) {
      if (sessions.get(i) !== c) return;
      log?.event(kind, value);
      if (kind === "session") {
        c.conversation = value;
        chats.set(identity, value);
        saveThread(threadKey(i, cwd, p), thread, value);
        return own(i, p.provider, value, cwd);
      }
      if (kind === "turn") {
        // What this turn carries, so it can be resumed if it dies (recover()).
        c.userStopped = false;
        c.turn = { at: Date.now(), wake: null, steered: [], landed: new Set(), error: null, text: c.lastText || "" };
        return;
      }
      if (kind === "error" && c.turn) c.turn.error = String(value);
      if (kind === "landed" && c.turn) c.turn.landed.add(value?.text);
      if (kind === "limits") return saveClaudeLimits(value);
      if (kind === "usage" && p.provider === "antigravity") {
        if (!value.repeat || value.fresh > 0) recordGeminiUsage(value);
        noteContext(c.conversation, value.input);
      }
      if (kind === "usage" && jobs.get(i)?.session === c) wakeUsage(i, value);
      if (kind === "done") {
        if (p.provider === "antigravity") {
          refreshGeminiLimits(true);
          pruneContext();
          const size = contextOf(c.conversation),
            seen = state.agyContext?.[c.conversation];
          if (size >= CONTEXT.roll && seen && !seen.warned) {
            seen.warned = true;
            emit("chat", {
              i,
              kind: "note",
              value:
                "This conversation is " + Math.round(size / 1000) + "K tokens. After a pause, every " +
                "message reloads all of it. Start a new chat to keep Gemini cheap; team wakes already do.",
            });
          }
          save();
        }
        if (p.endpoint?.kind === "openrouter")
          openrouterStatus(true).catch(() => {});
        const w = jobs.get(i)?.session === c && jobs.get(i).waking;
        if (w) {
          clearTimeout(w.timer);
          logWake(i, w);
        }
        if (jobs.get(i)?.session === c) jobs.delete(i);
        recover(i, p, c, value);
        setImmediate(pumpWakes);
        if (i === 0) stopAdvisors();
        clearTimeout(c.idle);
        c.idle = setTimeout(() => closeSession(i), IDLE_MS);
        c.idle.unref?.();
        emit("chat", { i, kind: "done", value });
        if (compact()) save();
        // A grant belongs to the pane; it lasts until expiry or revocation across replies.
        return sync();
      }
      emit("chat", { i, kind, value });
    },
    exit() {
      if (sessions.get(i) !== c) return;
      sessions.delete(i);
      clearTimeout(c.idle);
      fs.rmSync(ticket, { force: true });
      if (agentFile) fs.rmSync(agentFile, { force: true });
      if (jobs.get(i)?.session === c) jobs.delete(i);
      sync();
    },
  });
  if (log) {
    const send = c.session.send;
    c.session.send = (m) => {
      log.user(m.text);
      return send(m);
    };
  }
  sessions.set(i, c);
  if (planning.has(p.id)) c.session.setPlan?.(true);
  return c;
}
function start(i, cols, rows) {
  const p = state.panes[i];
  if (jobs.get(i)?.advisor)
    throw Error("This agent is advising agent 1. Your draft is preserved.");
  if (!p || jobs.has(i)) throw Error("Agent already running.");
  const cwd = workspace.workingDirectory(state, p);
  const exe =
    p.provider === "shell"
      ? process.env.SHELL || "/bin/zsh"
      : p.provider === "command"
        ? "/bin/zsh"
        : binary(p.provider === "antigravity" ? "agy" : p.provider);
  if (!exe)
    throw Error(
      p.provider === "antigravity"
        ? "Install Antigravity first: curl -fsSL https://antigravity.google/cli/install.sh | bash, then run agy login."
        : p.provider === "gemini"
        ? "Install the Gemini CLI first: npm i -g @google/gemini-cli, then run gemini once to sign in."
        : "Install " + p.provider + " and sign in first.",
    );
  if (p.provider === "command" && !p.command)
    throw Error("Set this agent's command in its settings.");
  const { key, cfg, ticket } = launchFiles();
  let agentFile = null;
  fs.writeFileSync(ticket, JSON.stringify({ key, socket }), { mode: 0o600 });
  const bridge = {
    command: process.execPath,
    args: [path.join(__dirname, "bridge.cjs"), ticket],
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
  const servers = state.servers
    .filter((s) => p.enabled.includes(s.name))
    .map((s) =>
      s.source
        ? s
        : {
            ...s,
            config: JSON.parse(
              safeStorage.decryptString(Buffer.from(s.sealed, "base64")),
            ),
          },
    );
  const { args, env, mcp } = launch(
    p.provider,
    servers,
    p.enabled,
    bridge,
    p.model,
    cfg,
    p.effort,
    p.provider === "claude" ? claudeStatusLine() : undefined,
  );
  if (["claude", "codex"].includes(p.provider)) instruct(p, args);
  endpointArgs(p, args);
  if (p.provider === "claude") args.push("-n", chatTitle(p));
  if (p.provider === "command") args.push("-lc", p.command);
  else if (p.provider === "antigravity") {
    agentFile = antigravityLaunch(p, cwd, bridge, mcp, ticket, args, env);
  } else if (p.provider === "gemini") {
    // Gemini CLI has no system-prompt option. Its name and role text go in a GEMINI.md in
    // a launch-scoped folder that Gemini loads as context (no model turn).
    const ctx = cfg.replace(/\.json$/, "") + ".context";
    fs.mkdirSync(ctx, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(ctx, "GEMINI.md"), agents.instructions(state, p) + "\n", {
      mode: 0o600,
    });
    args.push("--include-directories", [...agentDirs(cwd, true), ctx].join(","));
  } else if (p.provider !== "shell")
    args.push(...agentDirs(cwd, true).flatMap((d) => ["--add-dir", d]));
  const childEnv = {
    ...process.env,
    ...env,
    PATH: search.join(":"),
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    TERM_PROGRAM: "Blackseal",
  };
  for (const k of [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDECODE",
    "ELECTRON_RUN_AS_NODE",
    "CODEX_THREAD_ID",
    "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  ])
    delete childEnv[k];
  Object.assign(childEnv, endpointEnv(p));
  // Codex records which client started a thread; IDEs show it, as with Orgtree's.
  if (p.provider === "codex") childEnv.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "blackseal";
  const term = pty.spawn(exe, args, {
    name: "xterm-256color",
    cols,
    rows,
    cwd,
    env: childEnv,
  });
  const job = { term, key, cfg, cwd, provider: p.provider };
  jobs.set(i, job);
  if (AGENTS.includes(p.provider)) {
    // Note which session the terminal runs, so the agent's chat can show it later.
    const look = () => {
      if (jobs.get(i) !== job) return clearInterval(job.watch);
      const s = history.liveSession(job, history.dirs());
      if (s) own(i, s.provider, s.id, cwd);
      // The Codex TUI has no title option; name its thread once Blackseal sees it.
      if (s?.provider === "codex" && !job.titled) {
        job.titled = true;
        nameCodexThread(s.id, chatTitle(state.panes[i] || p));
      }
    };
    job.first = setTimeout(look, 6000);
    job.watch = setInterval(look, 60000);
    job.first.unref?.();
    job.watch.unref?.();
  }
  term.onData((chunk) => emit("output", { i, chunk }));
  term.onExit(({ exitCode }) => {
    // The config stays: a session moved to the background still needs it.
    fs.rmSync(ticket, { force: true });
    if (agentFile) fs.rmSync(agentFile, { force: true });
    clearTimeout(job.first);
    clearInterval(job.watch);
    if (jobs.get(i) !== job) return;
    jobs.delete(i);
    if (access?.scope !== "organization" && access?.index === i) revoke();
    emit("exit", { i, exitCode });
    if (compact()) save();
    sync();
  });
  sync();
}
function configureServer(x) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(x.name) || x.name === "blackseal")
    throw Error("Use a unique server name with letters, numbers, _ or -.");
  const original = x.name;
  if (x.source && state.servers.some((s) => s.name === x.name))
    x.name += "-" + x.source;
  if (state.servers.some((s) => s.name === x.name))
    throw Error("A server with this name already exists.");
  const entry = { name: x.name };
  if (x.source) {
    const src = discover().find(
      (d) => d.name === original && d.provider === x.source,
    );
    if (!src) throw Error("Source is no longer available.");
    entry.source = x.source;
    entry.original = original;
    entry.kind = src.config.url ? "HTTP" : "stdio";
  } else {
    const c = valid(x.config);
    if (!safeStorage.isEncryptionAvailable())
      throw Error("Unlock your Mac Keychain first.");
    entry.sealed = safeStorage
      .encryptString(JSON.stringify(c))
      .toString("base64");
    entry.kind = c.url ? "HTTP" : "stdio";
  }
  state.servers.push(entry);
}
// Files inside the project are referenced in place; anything else is copied into a private uploads folder.
function adopt(sources, blobs, root) {
  const cwd = fs.realpathSync(root);
  const files = [];
  let destination;
  const into = (name) => {
    destination ??= fs.mkdtempSync(path.join(cwd, "uploads-"));
    const safe =
      path
        .basename(name)
        .replace(/[^\w.\- ]+/g, "_")
        .slice(-80) || "file";
    return path.join(destination, files.length + "-" + safe);
  };
  for (const file of sources) {
    const source = fs.realpathSync(file);
    if (!fs.statSync(source).isFile())
      throw Error("Folders can't be attached. Choose files.");
    if (source.startsWith(cwd + path.sep)) {
      files.push(source);
      continue;
    }
    const copy = into(source);
    fs.copyFileSync(source, copy, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(copy, 0o600);
    files.push(copy);
  }
  for (const b of blobs) {
    const copy = into(b.name);
    fs.writeFileSync(copy, b.data, { flag: "wx", mode: 0o600 });
    files.push(copy);
  }
  return files;
}
async function handle(e, op, x = {}) {
  if (e.sender !== win.webContents) throw Error("Unknown window");
  const i = x.i,
    p = state.panes[i],
    j = jobs.get(i);
  switch (op) {
    case "voiceStart":
      if (!p || !win.isFocused() || !win.isVisible())
        throw Error("Bring Blackseal to the front to dictate.");
      return dictation.start(i);
    case "voiceStop":
      return dictation.stop(i);
    case "voiceCancel":
      return dictation.cancel(i);
    case "trends": {
      const pending = refreshGeminiLimits(
        !readGeminiLimits() || Date.now() - geminiAt > 30000,
      );
      if (!readGeminiLimits()) {
        await Promise.race([
          pending,
          new Promise((r) => setTimeout(r, 4000)),
        ]);
      }
      if (!scan || Date.now() - scanned > 300000) {
        scanned = Date.now();
        scan = trends
          .scan({
            days: 28,
            dir: trends.dirs(process.env, home, { geminiUsage: geminiUsageFile }),
          })
          .catch((error) => {
            scan = null;
            throw error;
          });
      }
      return trends.summarize(await scan, limitsLog.rows(), stats);
    }
    case "openrouterStatus":
      return openrouterStatus(x.force === true);
    case "openrouterBudget": {
      if (x.clearKey) {
        if (state.keys) delete state.keys.openrouter;
        orCache = null;
        fs.rmSync(openrouterCacheFile, { force: true });
      } else if (typeof x.key === "string" && x.key.trim()) {
        if (x.key.length > 300) throw Error("Paste a valid OpenRouter API key.");
        state.keys ??= {};
        state.keys.openrouter = safeStorage
          .encryptString(x.key.trim())
          .toString("base64");
        orCache = null;
      }
      if ("amount" in x || "period" in x) {
        state.openrouterBudget = openrouter.validBudget({
          amount: x.amount,
          period: x.period,
        });
      }
      save();
      sync();
      return openrouterStatus(true);
    }
    case "read":
      return snapshot();
    case "brief":
      if (!p) throw Error("Choose an agent.");
      return brain.tool(state.brainRoot, {
        action: "brief",
        name: "Briefs/" + p.name,
      });
    case "notes":
      return brain.load(state.brainRoot);
    case "note":
      brain.write(state.brainRoot, x);
      return brain.load(state.brainRoot);
    case "vault": {
      const r = await dialog.showOpenDialog(win, {
        title: "Choose the shared Brain folder for all agents",
        properties: ["openDirectory", "createDirectory"],
      });
      if (!r.canceled) state.brainRoot = fs.realpathSync(r.filePaths[0]);
      break;
    }
    case "vaultShow":
      if (state.brainRoot) await shell.openPath(state.brainRoot);
      return;
    case "repos": {
      if (!binary("gh")) throw Error("GitHub CLI missing");
      const exec = require("node:util").promisify(cp.execFile);
      try {
        return JSON.parse(
          (
            await exec(
              binary("gh"),
              [
                "api",
                "user/repos?sort=pushed&per_page=60",
                "--jq",
                "map(.full_name)",
              ],
              { timeout: 15000 },
            )
          ).stdout,
        );
      } catch {
        throw Error("Check GitHub CLI sign-in and connectivity.");
      }
    }
    case "clone": {
      if (
        jobs.size ||
        !/^[-.\w]+\/[-.\w]+$/.test(x.repo) ||
        x.repo.includes("..")
      )
        throw Error("Stop terminals and select a repository first.");
      const r = await dialog.showOpenDialog(win, {
        title: "Choose parent directory for " + x.repo,
        properties: ["openDirectory", "createDirectory"],
      });
      if (r.canceled) return;
      const dest = path.join(r.filePaths[0], x.repo.split("/")[1]);
      if (fs.existsSync(dest))
        throw Error("Folder already exists. Open it instead.");
      try {
        await require("node:util").promisify(cp.execFile)(
          binary("gh"),
          ["repo", "clone", x.repo, dest],
          { env: { ...process.env, PATH: search.join(":") }, timeout: 180000 },
        );
      } catch {
        throw Error(
          "GitHub clone failed. Check authentication and folder permissions.",
        );
      }
      state.focusProject = true;
      state.cwd = dest;
      break;
    }
    case "project":
      if (
        !state.projects.includes(x.path) ||
        !fs.statSync(x.path).isDirectory()
      )
        throw Error("Choose an existing project.");
      state.focusProject = true;
      state.cwd = x.path;
      break;
    case "organization":
      state.focusProject = false;
      state.cwd = organization;
      break;
    case "agentProject": {
      if (!p || j) throw Error("Stop this agent before changing its project.");
      closeSession(i);
      if (x.shared) {
        p.cwd = "";
        break;
      }
      const r = await dialog.showOpenDialog(win, {
        title: "Choose this agent's project",
        defaultPath: workspace.workingDirectory(state, p),
        properties: ["openDirectory", "createDirectory"],
      });
      if (!r.canceled) {
        p.cwd = fs.realpathSync(r.filePaths[0]);
        state.projects = [
          p.cwd,
          ...state.projects.filter((d) => d !== p.cwd),
        ].slice(0, 24);
      }
      break;
    }
    case "folder": {
      const r = await dialog.showOpenDialog(win, {
        defaultPath: roots()[x.location]?.[1],
        properties: ["openDirectory", "createDirectory"],
      });
      if (!r.canceled) {
        state.focusProject = true;
        state.cwd = r.filePaths[0];
      }
      break;
    }
    case "chatFiles": {
      const picked = await dialog.showOpenDialog(win, {
        title: "Attach files",
        message:
          "Files outside this project will be copied into its uploads folder.",
        properties: ["openFile", "multiSelections"],
      });
      if (picked.canceled || !p) return [];
      return adopt(picked.filePaths, [], workspace.workingDirectory(state, p));
    }
    case "chatDrop": {
      // Dragged or pasted files: paths when Finder backs them, bytes otherwise (clipboard screenshots).
      if (!p) return [];
      const paths = Array.isArray(x.paths) ? x.paths : [],
        blobs = Array.isArray(x.blobs) ? x.blobs : [];
      if (paths.length + blobs.length > 20)
        throw Error("Attach up to 20 files at once.");
      if (!paths.every((f) => typeof f === "string" && path.isAbsolute(f)))
        throw Error("Choose a regular file.");
      for (const b of blobs)
        if (
          !(b?.data instanceof Uint8Array) ||
          b.data.length > 50e6 ||
          typeof b.name !== "string"
        )
          throw Error("Files must be under 50 MB.");
      return adopt(paths, blobs, workspace.workingDirectory(state, p));
    }
    case "chatPlan":
      if (!p) return;
      if (x.on === true) planning.add(p.id);
      else planning.delete(p.id);
      sessions.get(i)?.session.setPlan?.(x.on === true);
      return { plan: planning.has(p.id) };
    case "escStops":
      state.escStops = x.enabled === true;
      break;
    case "setKeybind":
      state.keybinds = keybinds.set(state.keybinds, x.id, x.combo);
      break;
    case "resetKeybinds":
      state.keybinds = keybinds.reset(state.keybinds, x.id || null);
      break;
    case "answer":
      answer(x.id, x.text);
      break;
    case "route": {
      const r = await route(x.text, Number.isInteger(x.to) ? x.to : null);
      save();
      sync();
      return r;
    }
    case "reassign": {
      const r = await reassign(x.id, x.to);
      save();
      sync();
      return r;
    }
    case "worktreeOn": {
      if (!p || j) throw Error("Stop the agent first.");
      const base = workspace.workingDirectory(state, { ...p, worktree: null });
      p.worktree = await require("./worktree.cjs").create(data, base, p.name);
      closeSession(i);
      break;
    }
    case "worktreeOff":
      if (!p || j) throw Error("Stop the agent first.");
      delete p.worktree; // the branch and its folder stay
      closeSession(i);
      break;
    case "worktreeStatus":
      return p?.worktree
        ? require("./worktree.cjs").status(p.worktree).catch((e) => ({ error: e.message }))
        : null;
    case "worktreeCheck":
      if (!p?.worktree || typeof x.command !== "string" || x.command.length > 300)
        throw Error("Enter a check command up to 300 characters.");
      state.checks ??= {};
      state.checks[p.worktree.repo] = x.command.trim();
      break;
    case "worktreeMerge": {
      if (!p?.worktree) throw Error("This agent isn't in a worktree.");
      // One merge at a time across agents: the merge queue.
      const w = p.worktree;
      const r = (mergeQueue = mergeQueue
        .catch(() => {})
        .then(() =>
          require("./worktree.cjs").merge(w, state.checks?.[w.repo] || ""),
        ));
      return r;
    }
    case "delegation":
      if ("same" in x) state.delegateSame = x.same === true;
      if ("up" in x) state.delegateUp = x.up === true;
      break;
    case "rename": {
      if (!p) return;
      const name = agents.validName(state, x.name, p.id);
      if (name === p.name) return;
      agents.moveBrief(state.brainRoot, p.name, name);
      for (const m of state.mail) if (m.toId === p.id) m.toName = name;
      p.name = name;
      break;
    }
    case "suggestName":
      return agents.suggest(state, p?.id);
    case "roles":
      if (!p || !Array.isArray(x.roles) || x.roles.length > 6) throw Error("Up to six roles.");
      p.roles = [...new Set(x.roles.map(agents.validRole))].filter((r) =>
        fs.existsSync(agents.rolePath(state.brainRoot, r)),
      );
      break;
    case "createRole":
      return agents.createRole(state.brainRoot, x.role);
    case "tier":
      if (!p) return;
      if ([1, 2, 3].includes(x.tier)) p.tier = x.tier;
      else delete p.tier;
      break;
    case "autoWake":
      state.autoWake = x.enabled === true;
      if (state.autoWake) pumpWakes();
      else wakeQueue.length = 0;
      break;
    case "consults":
      state.consults = x.enabled === true;
      if (!state.consults) stopAdvisors();
      break;
    case "chat": {
      if (
        !Number.isInteger(i) ||
        !Number.isSafeInteger(x.thread) ||
        !p ||
        !AGENTS.includes(p.provider) ||
        typeof x.text !== "string" ||
        !x.text.trim() ||
        x.text.length > 100000
      )
        throw Error("Enter a message up to 100,000 characters.");
      if (
        x.cwd !== workspace.workingDirectory(state, p) ||
        x.provider !== p.provider ||
        x.model !== p.model
      )
        throw Error(
          "Project or model changed. Review the message before sending.",
        );
      x.images = (Array.isArray(x.images) ? x.images : [])
        .slice(0, 10)
        .filter(
          (f) =>
            typeof f === "string" &&
            /\.(png|jpe?g|gif|webp)$/i.test(f) &&
            fs.existsSync(f),
        );
      return chat(i, x);
    }
    case "chatHistory":
      return chatHistory(i);
    case "chatFollow": {
      // Opening a chat whose session is mid-turn in the background shows it live.
      if (!p || p.provider !== "claude" || typeof x.id !== "string")
        return null;
      if (follows.has(i)) return { following: true };
      if (jobs.has(i) || !resumable.has(x.id)) return null;
      const owner = await backgroundOwner(x.id);
      if (!owner || jobs.has(i) || follows.has(i)) return null;
      const cwd = workspace.workingDirectory(state, p);
      // Bring the chat up to date with what the background session did.
      const [now] = replay.threads({
        ids: [x.id],
        provider: "claude",
        cwd: owner.cwd || cwd,
        model: p.model || naming.defaults().claude?.model,
      });
      if (!owner.busy) return { following: false, history: now || null };
      // The turn is still running, so it has no "worked for" line yet.
      if (now?.events.at(-1)?.kind === "turn") now.events.pop();
      followBackground(i, owner, x.id, cwd);
      return { following: true, history: now || null };
    }
    case "chatAnswer":
      if (typeof x.id !== "string" && typeof x.id !== "number")
        throw Error("Unknown prompt.");
      sessions.get(i)?.session.answer(x.id, x.allow === true);
      return;
    case "start":
      stopFollow(i);
      closeSession(i);
      if (p) await ensureServer(p);
      start(i, x.cols, x.rows);
      return;
    case "stop":
      if (i === 0) stopAdvisors();
      if (j) {
        if (access?.scope !== "organization" && access?.index === i) revoke();
        if (j.session) j.session.userStopped = true; // the user stopped it: never resumed
        j.term.kill();
      }
      return;
    case "configure":
      if (j || !p) throw Error("Stop the pane first.");
      closeSession(i);
      configurePane(p, x);
      break;
    case "setKey":
      if (x.name !== "openrouter" || typeof x.key !== "string" || x.key.length > 300)
        throw Error("Paste the API key.");
      state.keys ??= {};
      if (x.key.trim())
        state.keys.openrouter = safeStorage.encryptString(x.key.trim()).toString("base64");
      else delete state.keys.openrouter;
      orCache = null;
      fs.rmSync(openrouterCacheFile, { force: true });
      break;
    // A new agent exists only once its form is complete: everything is validated first,
    // then it joins the workspace in one step. A cancelled form leaves nothing behind.
    case "addAgent": {
      if (state.panes.filter((q) => !q.removed).length >= 12)
        throw Error("Twelve open agents at most. Close one first.");
      const fresh = {
        id: agents.newId(),
        name: agents.validName(state, x.name),
        roles: Array.isArray(x.roles)
          ? [...new Set(x.roles.map(agents.validRole))]
              .filter((r) => fs.existsSync(agents.rolePath(state.brainRoot, r)))
              .slice(0, 6)
          : [],
        enabled: [],
        model: "",
        cwd: "",
        ...([1, 2, 3].includes(x.tier) ? { tier: x.tier } : {}),
      };
      configurePane(fresh, x);
      state.panes.push(fresh);
      agents.reindex(state);
      agents.seedBriefs(state);
      break;
    }
    case "suggestNew":
      return agents.suggest(state);
    // Which agents are on screen, in order, and which was just used (recent first in +).
    case "panels": {
      const ids = new Set(state.panes.filter((p) => !p.removed).map((p) => p.id));
      if (Array.isArray(x?.open)) state.open = [...new Set(x.open)].filter((id) => ids.has(id));
      const used = state.panes.find((p) => p.id === x?.used);
      if (used) used.usedAt = Date.now();
      break;
    }
    case "removeAgent": {
      const k = Number.isInteger(x?.i) ? x.i : state.panes.length - 1;
      removeAgent(k);
      break;
    }
    case "server":
      configureServer(x);
      break;
    case "removeServer":
      state.servers = state.servers.filter((s) => s.name !== x.name);
      for (const q of state.panes)
        q.enabled = q.enabled.filter((n) => n !== x.name);
      break;
    case "toggle":
      if (!state.servers.some((s) => s.name === x.name) || !p)
        throw Error("Unknown server");
      p.enabled = p.enabled.includes(x.name)
        ? p.enabled.filter((n) => n !== x.name)
        : [...p.enabled, x.name];
      break;
    case "permissions":
      systemPreferences.isTrustedAccessibilityClient(true);
      await shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      );
      return;
    case "grant":
      if (!x.all && (!p || p.provider === "shell"))
        throw Error("Start a Claude or Codex terminal first.");
      if (!systemPreferences.isTrustedAccessibilityClient(false))
        throw Error("Enable Accessibility for Blackseal first.");
      if (!globalShortcut.isRegistered("CommandOrControl+Shift+Escape"))
        throw Error("Emergency shortcut unavailable. Check system shortcuts.");
      revoke();
      access = {
        index: x.all ? null : i,
        scope: x.all ? "organization" : "pane",
        until: Date.now() + 600000,
      };
      expiry = setTimeout(revoke, 600000);
      sync();
      return;
    case "revoke":
      revoke();
      return;
    case "seen": {
      const m = state.mail.find((m) => m.id === x.id);
      if (m) m.read = true;
      break;
    }
    case "reveal": {
      const f = state.mail.find((m) => m.id === x.id)?.files[x.n];
      if (f) shell.showItemInFolder(f);
      return;
    }
    case "openFile": {
      const f = state.mail.find((m) => m.id === x.id)?.files[x.n];
      if (f) openFile(f);
      return;
    }
    case "thumb": {
      const f = state.mail.find((m) => m.id === x.id)?.files[x.n];
      return f ? thumb(f, x.size === 96 ? 96 : 320) : null;
    }
    case "preview":
      return watchPreview(i, x.on === true);
    case "previewOpen": {
      // Only files the open preview is showing, inside that agent's project.
      const w = previews.get(i);
      if (
        !w ||
        typeof x.path !== "string" ||
        !x.path.startsWith(w.cwd + path.sep) ||
        !PREVIEWABLE.test(x.path)
      )
        return;
      return x.reveal ? shell.showItemInFolder(x.path) : openFile(x.path);
    }
    case "revealFolder":
      shell.showItemInFolder(state.cwd);
      return;
    case "update":
      checkForUpdates().catch(() => progress(null));
      return;
    case "clear":
      state.mail = state.mail.filter((m) => m.id !== x.id);
      break;
    default:
      throw Error("Unknown operation");
  }
  remember();
  save();
  sync();
}
// Check for updates: pull the source checkout, build and check in temporary storage,
// then quit so a detached helper swaps the bundle and reopens it. See core/updater.cjs.
function progress(step) {
  updating = step ? { step } : null;
  emit("update", updating);
}
function notice(message, detail = "") {
  win.show();
  return dialog.showMessageBox(win, { type: "info", message, detail });
}
// Folders every agent can use besides its working folder: the shared Brain, and
// Blackseal's own source checkout, so agents opened from the app can work on the app.
// An interactive terminal asks about every extra folder Claude Code hasn't trusted yet,
// at every start, so terminals only get the source folder once it's trusted. Chats never
// ask, so they always get it.
function agentDirs(cwd, terminal = false) {
  const inside = (d) => d && (cwd === d || cwd.startsWith(d + path.sep));
  const source = updateSource();
  return [
    state.brainRoot,
    terminal && !claudeTrusts(source) ? null : source,
  ].filter((d, n, all) => d && !inside(d) && all.indexOf(d) === n);
}
function claudeTrusts(dir) {
  if (!dir) return false;
  try {
    const projects =
      JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"))
        .projects || {};
    return Object.entries(projects).some(
      ([p, v]) =>
        v?.hasTrustDialogAccepted &&
        (dir === p || dir.startsWith(p.replace(/\/$/, "") + path.sep)),
    );
  } catch {
    return false;
  }
}
function updateSource() {
  return [installedBuild?.source, state.updateSource, base].find(
    (d) => d && updater.isSource(d),
  );
}
let updateOpen = false;
async function checkForUpdates() {
  if (updating || updateOpen) return win.show();
  updateOpen = true;
  try {
    return await runUpdate();
  } finally {
    updateOpen = false;
  }
}
async function runUpdate() {
  const target = app.isPackaged ? updater.bundleOf(process.execPath) : null;
  if (!target)
    return notice(
      "Updates apply to the installed app.",
      "Open Blackseal from Applications to update it.",
    );
  let source = updateSource();
  if (!source) {
    win.show();
    const r = await dialog.showOpenDialog(win, {
      title: "Choose the Blackseal source checkout",
      properties: ["openDirectory"],
    });
    if (r.canceled) return;
    source = fs.realpathSync(r.filePaths[0]);
    if (!updater.isSource(source))
      return notice(
        "That folder isn't a Blackseal checkout.",
        "Choose the folder cloned from GitHub. It contains package.json and .git.",
      );
    state.updateSource = source;
    save();
  }
  const short = (c) => (c ? c.slice(0, 7) : "unknown");
  const tail = (e) =>
    e.output ? "\n\n" + e.output.trim().split("\n").slice(-15).join("\n") : "";
  let info;
  progress("Checking for updates…");
  try {
    info = await updater.check({ source, installed: installedBuild });
  } catch (e) {
    progress(null);
    return notice("Couldn't check for updates.", e.message + tail(e));
  }
  progress(null);
  const blocked = updater.blocker(info);
  if (blocked) return notice("Blackseal can't update yet.", blocked);
  if (!info.available)
    return notice(
      "Blackseal is up to date.",
      "Build " + short(info.installed) + " from " + info.upstream + ".",
    );
  win.show();
  const live = jobs.size;
  const answer = await dialog.showMessageBox(win, {
    type: "question",
    buttons: ["Update", "Cancel"],
    defaultId: 0,
    cancelId: 1,
    message: "Update Blackseal?",
    detail:
      (info.behind
        ? info.behind +
          " new commit" +
          (info.behind === 1 ? "" : "s") +
          ":\n" +
          info.incoming.slice(0, 12).join("\n") +
          (info.incoming.length > 12 ? "\n…" : "")
        : "Rebuild from " +
          info.branch +
          " " +
          short(info.target) +
          " (installed: " +
          short(info.installed) +
          ").") +
      "\n\nBlackseal builds in the background, then restarts. If the build fails, this app stays as it is. Brain, settings and chat history are kept." +
      (live
        ? "\n\n" +
          live +
          " running agent" +
          (live === 1 ? "" : "s") +
          " will stop at restart."
        : ""),
  });
  if (answer.response !== 0) return;
  let built;
  try {
    built = await updater.build(info, { step: progress });
  } catch (e) {
    progress(null);
    return notice(
      "Update failed. Blackseal wasn't changed.",
      e.message + tail(e),
    );
  }
  if (jobs.size) {
    win.show();
    const n = jobs.size;
    const go = await dialog.showMessageBox(win, {
      type: "question",
      buttons: ["Restart now", "Cancel"],
      defaultId: 0,
      cancelId: 1,
      message: "Update ready",
      detail:
        n +
        " running agent" +
        (n === 1 ? "" : "s") +
        " will stop. Blackseal reopens on " +
        short(built.commit) +
        ".",
    });
    if (go.response !== 0) {
      fs.rmSync(built.work, { recursive: true, force: true });
      return progress(null);
    }
  }
  progress("Restarting…");
  updater.install({ ...built, target, pid: process.pid });
  app.quit();
}
function create() {
  win = new BrowserWindow({
    width: 1480,
    height: 960,
    minWidth: 860,
    minHeight: 580,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 20, y: 22 },
    backgroundColor: "#101010",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_, __, cb) => cb(false));
  win.loadFile(path.join(base, "ui/index.html"));
  win.on("close", (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on("focus", sync);
  for (const event of ["hide", "minimize", "closed"])
    win.on(event, () => dictation.cancel());
  win.webContents.on("render-process-gone", () => dictation.cancel());
  win.webContents.on("render-process-gone", revoke);
}
let quitting = false;
if (!app.requestSingleInstanceLock()) app.exit(0);
else
  app.whenReady().then(() => {
    listen();
    create();
    updater.sweep();
    app.on("activate", () => win.show());
    app.on("second-instance", () => win.show());
    globalShortcut.register("CommandOrControl+Shift+Escape", revoke);
    ipcMain.handle("action", handle);
    ipcMain.on("write", (e, i, s) => {
      if (e.sender === win.webContents) jobs.get(i)?.term.write?.(s);
    });
    ipcMain.on("resize", (e, i, c, r) => {
      if (e.sender === win.webContents && c > 1 && r > 1)
        jobs.get(i)?.term.resize?.(c, r);
    });
    ledger = meter(
      () => {},
      (v) => {
        const limits = readClaudeLimits();
        if (limits) v.claude.limits = limits;
        const gLimits = readGeminiLimits();
        if (gLimits) v.gemini.limits = gLimits;
        stats = v;
        try {
          limitsLog.record(v);
          limitsLog.save();
        } catch {}
        emit("usage", stats);
      },
      { geminiFile: geminiUsageFile },
    );
    ledger.tick();
    refreshGeminiLimits(true);
    setInterval(() => ledger.tick(), 4500).unref();
    setInterval(() => refreshGeminiLimits(false), 180000).unref();
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: "Blackseal",
          submenu: [
            { role: "about" },
            {
              label: "Check for Updates…",
              click: () => checkForUpdates().catch(() => progress(null)),
            },
            { type: "separator" },
            { role: "hide" },
            { role: "quit" },
          ],
        },
        { role: "editMenu" },
        {
          label: "View",
          submenu: [
            { role: "resetZoom" },
            { role: "zoomIn" },
            { role: "zoomOut" },
            { role: "togglefullscreen" },
          ],
        },
        { role: "windowMenu" },
      ]),
    );
  });
app.on("before-quit", () => {
  quitting = true;
  dictation.cancel();
  revoke();
  for (const i of [...sessions.keys()]) closeSession(i, true);
  for (const j of jobs.values()) j.term.kill();
  for (const s of servers.values()) s.kill();
  broker?.close();
  fs.rmSync(temp, { recursive: true, force: true });
});
