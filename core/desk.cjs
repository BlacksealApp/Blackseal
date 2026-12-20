const fs = require("node:fs"),
  path = require("node:path");
const { environment } = require("./env.cjs"),
  { openStore } = require("./store.cjs"),
  agents = require("./agents.cjs"),
  history = require("./history.cjs"),
  keybinds = require("./keybinds.cjs"),
  naming = require("./names.cjs"),
  updater = require("./updater.cjs"),
  workspace = require("./workspace.cjs"),
  { socketAddress } = require("./platform.cjs"),
  { models } = require("./models.cjs"),
  { tier } = require("./team.cjs"),
  { discover } = require("./providers.cjs"),
  { previews } = require("./files.cjs");

const SYNC_MS = 30;
const PULSE_MS = 150;
const PROJECTS_KEPT = 24;
const VERBS = {
  Bash: "Running",
  Read: "Reading",
  Write: "Writing",
  Edit: "Editing",
  MultiEdit: "Editing",
  Grep: "Searching for",
  Search: "Searching for",
  Glob: "Looking for",
  List: "Looking in",
  WebSearch: "Searching the web for",
  WebFetch: "Reading",
  Agent: "Handing off",
  Task: "Handing off",
};

function createDesk({ data, temp, base, emit, ask, home, env: variables, version }) {
  const env = environment({ data, home, env: variables });
  const store = openStore(data);
  const { state, save } = store;
  const organization = path.join(data, "Organization");
  fs.mkdirSync(organization, { recursive: true, mode: 0o700 });
  const advisorFolder = path.join(temp, "advisor");
  fs.mkdirSync(advisorFolder, { recursive: true, mode: 0o700 });

  const desk = {
    data: fs.realpathSync(data),
    temp,
    base,
    version,
    env,
    state,
    save,
    flush: store.flush,
    settle: store.settle,
    jobs: new Map(),
    emit,
    ask,
    advisorFolder,
    bridgeSocket: socketAddress(path.join(temp, "desk.sock")),
    build: updater.stamp(base),
    files: { claudeLimits: path.join(data, "claude-limits.json") },
    transcripts: {
      ...history.dirs(env.home),
      indexDir: path.join(data, "search-index"),
      antigravity: path.join(data, "chats", "antigravity"),
    },
    agent(id) {
      const p = agents.find(state, id);
      if (!p) throw Error("That agent was deleted.");
      return p;
    },
  };

  function rememberProject(dir) {
    if (!dir || dir === env.home || dir === state.organization) return;
    state.projects = [dir, ...state.projects.filter((d) => d !== dir)].slice(0, PROJECTS_KEPT);
  }
  function prepareState() {
    state.projects ??= [];
    state.mail ??= [];
    workspace.initialize(state, fs.realpathSync(organization));
    agents.migrate(state);
    if (!state.cwd || state.cwd === env.home) state.cwd = state.organization;
    if (workspace.ownsBrain(state)) {
      agents.migrateBriefs(state);
      agents.seedBriefs(state);
      agents.seedRoles(state.brainRoot);
    }
    rememberProject(state.cwd);
    delete state.open;
  }
  prepareState();

  const openQuestion = (id) =>
    state.mail.find((m) => m.kind === "question" && m.fromId === id && !m.answer);
  function activityOf(t) {
    const tool = t.items.findLast((it) => it.kind === "tool" && it.status === "running");
    if (tool) return ((VERBS[tool.name] || tool.name) + " " + (tool.label || "")).trim().slice(0, 120);
    if (t.status) return t.status;
    const last = t.items.at(-1);
    if (last?.kind === "text" && last.streaming) return "Writing a reply";
    return "Thinking";
  }
  function presence(p) {
    const job = desk.jobs.get(p.id),
      t = desk.chats.transcriptOf(p.id),
      question = openQuestion(p.id),
      since = t?.startedAt || job?.startedAt || p.last?.at || null;
    if (t?.asks.length)
      return { status: "needs-you", activity: "Asking to use " + t.asks[0].tool, since };
    if (desk.terminals.asking(p.id))
      return { status: "needs-you", activity: "Waiting for an answer in the terminal", since };
    if (job?.advisor) return { status: "working", activity: "Giving a second opinion", since };
    if (question && (question.blocking || !job))
      return { status: "needs-you", activity: "Asking: " + question.body.slice(0, 100), since: question.at };
    if (job?.chat) return { status: "working", activity: t ? activityOf(t) : "Working", since };
    if (job) return { status: "working", activity: "Terminal open", since };
    if (p.last?.ended === "error" || p.last?.ended === "stopped")
      return { status: "stopped", activity: "Stopped before finishing", since };
    return { status: "idle", activity: "", since };
  }

  const pulses = new Map();
  let shown = {};
  function pulse(id) {
    if (pulses.has(id)) return;
    pulses.set(
      id,
      setTimeout(() => {
        pulses.delete(id);
        const p = agents.find(state, id);
        if (!p) return;
        const now = presence(p);
        if (JSON.stringify(shown[id]) === JSON.stringify(now)) return;
        shown[id] = now;
        sentViews.delete("live");
        emit("live", { agent: id, ...now });
      }, PULSE_MS),
    );
  }
  desk.pulse = pulse;
  desk.stopAdvisorsOf = (id) => {
    for (const job of desk.jobs.values()) if (job.advisor && job.advises === id) job.term?.kill();
  };

  Object.assign(desk, { secrets: require("./secrets.cjs")() });
  desk.launch = require("./launch.cjs")(desk);
  desk.sync = sync;
  desk.usage = require("./usage.cjs")(desk);
  desk.control = require("./control.cjs")(desk);
  desk.terminals = require("./terminals.cjs")(desk);
  desk.wakes = require("./wakes.cjs")(desk);
  desk.docket = require("./docket.cjs")(desk);
  desk.chats = require("./chats.cjs")(desk);
  desk.previews = previews(emit);
  desk.tools = require("./tools.cjs")(desk);
  desk.rememberProject = rememberProject;
  desk.chats.migrate();

  function agentView(p, run) {
    const job = desk.jobs.get(p.id),
      t = desk.chats.transcriptOf(p.id);
    return {
      id: p.id,
      name: p.name,
      roles: p.roles,
      provider: p.provider,
      endpoint: p.endpoint || null,
      command: p.command || "",
      model: p.model,
      effort: p.effort || "",
      runs: run,
      label: naming.label(p, run),
      tier: tier(p),
      tierSet: !!p.tier,
      assign: p.assign || null,
      resumes: desk.wakes.resumes(p),
      enabled: p.enabled,
      ownFolder: p.cwd || null,
      folder: workspace.folder(state, p),
      worktree: p.worktree || null,
      look: p.look || null,
      last: p.last || null,
      usedAt: p.usedAt || 0,
      running: !!job,
      terminal: !!job && !job.chat && !job.advisor,
      chatty: desk.launch.chatty(p),
      plan: desk.chats.planning.has(p.id),
      context: t?.usage ? { used: t.usage.used, window: t.usage.window } : null,
    };
  }
  function locations() {
    const found = [
      ["iCloud Drive", path.join(env.home, "Library/Mobile Documents/com~apple~CloudDocs")],
    ];
    const clouds = path.join(env.home, "Library/CloudStorage");
    try {
      for (const n of fs.readdirSync(clouds))
        if (!n.startsWith(".")) found.push([n, path.join(clouds, n)]);
    } catch {}
    return found.filter(([, d]) => fs.existsSync(d)).map(([name, dir]) => ({ name, path: dir }));
  }
  const publicServer = ({ name, source, kind, original }) => ({ name, source, kind, original });
  function views() {
    const runs = naming.effective(state.panes),
      has = (name) => !!env.binary(name);
    return {
      agents: state.panes.map((p, i) => agentView(p, runs[i])),
      live: Object.fromEntries(state.panes.map((p) => [p.id, presence(p)])),
      workspace: {
        folder: state.cwd,
        organization: state.organization,
        focusProject: !!state.focusProject,
        brain: state.brainRoot,
        projects: state.projects.filter(workspace.isFolder),
        locations: locations(),
        home: env.home,
        fresh: store.fresh && !state.panes.length,
      },
      models: models(sync),
      tools: {
        installed: {
          claude: has("claude"),
          codex: has("codex"),
          antigravity: has("agy"),
          github: has("gh"),
          node: has("node"),
        },
        servers: state.servers.map(publicServer),
        available: discover().map(({ name, provider, config }) => ({
          name,
          source: provider,
          kind: config.url ? "HTTP" : "stdio",
        })),
      },
      roles: agents.roles(state.brainRoot),
      docket: state.docket,
      settings: {
        usagePilot: state.usagePilot === true,
        claudeCodingTools: state.claudeCodingTools === true,
        autoWake: state.autoWake !== false,
        resumeAfterReset: desk.wakes.resumes(),
        wakeLimits: desk.wakes.limits(),
        handoffPercent: desk.chats.handoffPercent(),
        handoffTokens: state.handoffPercent ? null : state.handoffTokens,
        escStops: state.escStops === true,
        consults: state.consults !== false,
        delegateSame: state.delegateSame === true,
        delegateUp: state.delegateUp === true,
        keys: Object.fromEntries(Object.keys(state.keys || {}).map((k) => [k, true])),
        openrouterBudget: state.openrouterBudget || null,
        keybinds: keybinds.resolve(state.keybinds),
        keybindDefs: keybinds.DEFS,
        checks: state.checks || {},
      },
      prefs: state.prefs || {},
      control: desk.control.access(),
      timers: (state.timers || []).map((t) => ({ id: t.id, kind: t.kind, toId: t.toId, at: t.at, body: t.body, reason: t.reason, reset: desk.wakes.forReset(t) })),
      wakeLog: state.wakeLog || [],
      taskUsage: state.taskUsage || [],
      spend: state.spend || {},
      build: desk.build ? { commit: desk.build.commit, builtAt: desk.build.builtAt, version } : { version },
    };
  }

  const sentViews = new Map(),
    sentMail = new Map();
  function changedViews(all) {
    const patch = {};
    for (const [key, value] of Object.entries(all)) {
      const text = JSON.stringify(value);
      if (sentViews.get(key) === text) continue;
      sentViews.set(key, text);
      patch[key] = value;
    }
    return patch;
  }
  function changedMail() {
    const set = [],
      present = new Set();
    for (const m of state.mail) {
      present.add(m.id);
      const text = JSON.stringify(m);
      if (sentMail.get(m.id) === text) continue;
      sentMail.set(m.id, text);
      set.push(m);
    }
    const drop = [...sentMail.keys()].filter((id) => !present.has(id));
    drop.forEach((id) => sentMail.delete(id));
    return set.length || drop.length ? { set, drop } : null;
  }
  let timer = null;
  const stayAwake = require("./awake.cjs")(desk);
  function sync() {
    timer ??= setTimeout(publish, SYNC_MS);
  }
  function publish() {
    clearTimeout(timer);
    timer = null;
    stayAwake();
    const patch = changedViews(views()),
      mail = changedMail();
    if (patch.live) shown = { ...patch.live };
    if (Object.keys(patch).length) emit("state", patch);
    if (mail) emit("mail", mail);
  }
  desk.publish = publish;
  desk.snapshot = () => ({
    ...views(),
    mail: state.mail,
    usage: desk.usage.stats(),
    recovered: store.recovered,
    mailDamage: store.mailDamage && path.basename(store.mailDamage),
    brainMissing: !workspace.isFolder(state.brainRoot),
  });
  desk.begin = () => {
    changedViews(views());
    changedMail();
    desk.usage.begin();
    desk.wakes.resumeWaiting();
  };
  desk.close = () => {
    stayAwake(true);
    desk.wakes.stop();
    desk.usage.stop();
    desk.previews.closeAll();
    desk.control.revoke();
    desk.chats.closeAll(true);
    for (const job of desk.jobs.values()) job.term?.kill();
    desk.launch.stop();
    clearTimeout(timer);
    store.flush();
  };
  desk.ops = require("./ops.cjs")(desk);
  return desk;
}

module.exports = { createDesk };
