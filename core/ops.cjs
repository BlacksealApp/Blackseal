const fs = require("node:fs"),
  path = require("node:path"),
  { WINDOWS, execFile } = require("./platform.cjs"),
  { promisify, isDeepStrictEqual } = require("node:util");
const agents = require("./agents.cjs"),
  brain = require("./brain.cjs"),
  files = require("./files.cjs"),
  keybinds = require("./keybinds.cjs"),
  openrouter = require("./openrouter.cjs"),
  workspace = require("./workspace.cjs"),
  worktree = require("./worktree.cjs"),
  { pick } = require("./pick.cjs"),
  { discover, valid } = require("./providers.cjs");

const exec = promisify(execFile);
const GET_GH = "Install the GitHub CLI first: " + (WINDOWS ? "winget install GitHub.cli" : "brew install gh") + ", then gh auth login.";
const MAX_AGENTS = 24;
const MAX_MESSAGE = 100000;
const PROVIDERS = ["claude", "codex", "antigravity", "openrouter", "local", "command", "shell"];
const HARNESSED = ["openrouter", "local"];
const PRESETS = ["llamacpp", "strata", "basalt", "ollama"];
const ASSIGN = ["any", "same", "below", "solo"];
const PREF_KEY = /^[a-z][\w.-]{0,40}$/i;
const PREF_CHARS = 60000;

module.exports = function operations(desk) {
  const { state, jobs, save, sync } = desk;
  const letter = (id) => state.mail.find((m) => m.id === id);
  let merging = Promise.resolve();

  function idle(id) {
    const p = desk.agent(id);
    if (jobs.has(id)) throw Error("Stop " + p.name + " first.");
    return p;
  }
  function folderAt(dir) {
    if (typeof dir !== "string" || !path.isAbsolute(dir) || !workspace.isFolder(dir))
      throw Error("That folder no longer exists. Choose another.");
    return fs.realpathSync(dir);
  }

  function setModel(p, { model, effort }, provider = p.provider, endpoint = p.endpoint) {
    model = String(model || "").trim();
    if (model && (model.length > 100 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*(?:\[1m\])?$/.test(model)))
      throw Error("Enter a valid model ID without spaces.");
    if (endpoint && !desk.env.binary(provider))
      throw Error("Install " + (provider === "codex" ? "Codex" : "Claude Code") + " to run this model.");
    if (!model && endpoint && (provider === "codex" || endpoint.kind === "openrouter"))
      throw Error("Choose a model.");
    p.model = model;
    p.effort = /^(low|medium|high|xhigh|max)$/.test(effort) ? effort : "";
  }
  function configure(p, x) {
    if (!PROVIDERS.includes(x.provider)) throw Error("Choose a provider.");
    const command = String(x.command || "").trim(), serve = String(x.serve || "").trim();
    if (x.provider === "command" && (!command || command.length > 500))
      throw Error("Enter the command that starts this agent.");
    if (serve.length > 500) throw Error("Keep the start command under 500 characters.");
    const endpoint = HARNESSED.includes(x.provider) ? { kind: x.provider } : null;
    if (x.provider === "local") {
      endpoint.preset = PRESETS.includes(x.preset) ? x.preset : "other";
      endpoint.url = serverAddress(x.url);
      if (serve) endpoint.serve = serve;
    }
    const provider = endpoint ? (x.harness === "codex" ? "codex" : "claude") : x.provider;
    if (jobs.has(p.id) && (provider !== p.provider || !isDeepStrictEqual(endpoint, p.endpoint ?? null)))
      throw Error("Stop " + p.name + " before changing its provider.");
    setModel(p, x, provider, endpoint);
    p.provider = provider;
    if (endpoint) p.endpoint = endpoint;
    else delete p.endpoint;
    if (provider === "command") p.command = command;
    else delete p.command;
  }
  function serverAddress(value) {
    let url;
    try {
      url = new URL(value || "http://127.0.0.1:8080");
    } catch {}
    if (!url || !/^https?:$/.test(url.protocol) || url.pathname !== "/" || url.username || url.search)
      throw Error("Enter a server address like http://127.0.0.1:8080, without /v1.");
    return url.origin;
  }
  const knownRoles = (roles) =>
    [...new Set((Array.isArray(roles) ? roles : []).map(agents.validRole))]
      .filter((r) => fs.existsSync(agents.rolePath(state.brainRoot, r)))
      .slice(0, 6);
  function look(value) {
    if (!value) return null;
    const icon = /^[a-z0-9-]{1,40}$/.test(value.icon || "") ? value.icon : null,
      color = /^(#[0-9a-f]{6}|[a-z]{2,20})$/i.test(value.color || "") ? value.color : null;
    return icon || color ? { icon, color } : null;
  }

  async function assign(text, to) {
    if (typeof text !== "string" || !text.trim() || text.length > 12000)
      throw Error("Describe the task in up to 12,000 characters.");
    const chosen = to ? { id: desk.agent(to).id, why: "You chose" } : await pick(desk, text);
    const p = desk.agent(chosen.id);
    const m = desk.wakes.fromUser(p.id, "task", "Task for " + p.name, text, { reason: chosen.why });
    return { id: m.id, to: p.id, why: chosen.why, delivery: m.delivery };
  }

  const reads = {
    findTools: () => {
      desk.env.recheck();
      const { tools } = desk.snapshot();
      sync();
      return { installed: tools.installed };
    },
    snapshot: () => desk.snapshot(),
    brief: ({ id }) =>
      brain.tool(state.brainRoot, { action: "brief", name: "Briefs/" + desk.agent(id).name }),
    notes: () => brain.load(state.brainRoot),
    noteFile: ({ name }) => {
      if (!brain.load(state.brainRoot).some((n) => n.name === name)) throw Error("That note is gone.");
      return path.join(state.brainRoot, name + ".md");
    },
    chats: ({ id }) => desk.chats.list(id),
    inspectComponent: ({ packet }) => {
      if (process.env.BLACKSEAL_COMPONENT_INSPECTION !== "1" || !fs.existsSync(path.join(desk.base, ".git"))) throw Error("Component inspection is disabled.");
      return require("./component-inspection.cjs").resolve(desk.base, packet);
    },
    usage: () => desk.usage.trend(),
    openrouter: ({ force }) => desk.usage.openrouter(force === true),
    suggestName: ({ id }) => agents.suggest(state, id),
    terminal: ({ id }) => desk.terminals.attach(id),
    worktreeStatus: ({ id }) => {
      const w = desk.agent(id).worktree;
      return w ? worktree.status(w).catch((e) => ({ error: e.message })) : null;
    },
    worktreeDiff: ({ id }) => {
      const w = desk.agent(id).worktree;
      return w ? worktree.diff(w) : null;
    },
    role: ({ name }) => ({
      name: agents.validRole(name),
      text: fs.readFileSync(agents.rolePath(state.brainRoot, agents.validRole(name)), "utf8"),
    }),
    mailFile: ({ id, n }) => {
      const file = letter(id)?.files?.[n];
      if (typeof file !== "string") return null;
      try {
        if (fs.realpathSync(file) === file && fs.statSync(file).isFile())
          return { path: file, exists: true, opens: files.opensDirectly(file) };
      } catch {}
      return null;
    },
    previewFile: ({ id, path: file }) => {
      const real = desk.previews.resolve(id, file);
      return real ? { path: real, opens: files.opensDirectly(real) } : null;
    },
    repos: async () => {
      const gh = desk.env.binary("gh");
      if (!gh) throw Error(GET_GH);
      try {
        const { stdout } = await exec(
          gh,
          ["api", "user/repos?sort=pushed&per_page=60", "--jq", "map(.full_name)"],
          { env: desk.env.cli(), timeout: 15000 },
        );
        return JSON.parse(stdout);
      } catch {
        throw Error("Check GitHub CLI sign-in and connectivity.");
      }
    },
    updateFolder: () => desk.launch.sourceFolder() || null,
    preview: ({ id, on }) => {
      if (!on) return desk.previews.close(id);
      return desk.previews.watch(id, jobs.get(id)?.cwd || workspace.workingDirectory(state, desk.agent(id)));
    },
    attach: ({ id, paths, blobs }) =>
      files.adopt(id ? workspace.workingDirectory(state, desk.agent(id)) : state.cwd, { paths, blobs }),
  };

  const live = {
    openChat: ({ id, chat }) => desk.chats.open(id, chat),
    newChat: ({ id, drafts }) => desk.chats.start(id, drafts),
    askHandoff: ({ id }) => desk.chats.askHandoff(id),
    renameChat: ({ id, chat, title }) => desk.chats.rename(id, chat, title),
    removeChat: ({ id, chat }) => desk.chats.remove(id, chat),
    send: ({ id, chat, text, shown, images, files: attached, fast, client, mode }) => {
      if (typeof text !== "string" || !text.trim() || text.length > MAX_MESSAGE)
        throw Error("Enter a message up to 100,000 characters.");
      return desk.chats.send(id, {
        chat,
        text,
        shown: typeof shown === "string" ? shown : text,
        files: Array.isArray(attached) ? attached.slice(0, 20) : [],
        images: (Array.isArray(images) ? images : [])
          .filter((f) => typeof f === "string" && /\.(png|jpe?g|gif|webp)$/i.test(f) && isFile(f))
          .slice(0, 10),
        mode: require("./scope.cjs").select(state.usagePilot, mode),
        fast: fast === true,
        client,
      });
    },
    permit: ({ id, ask, allow, keep }) => desk.chats.answer(id, ask, allow === true, keep),
    plan: ({ id, on }) => desk.chats.setPlan(id, on === true),
    startTerminal: ({ id, cols, rows }) => {
      desk.chats.stopFollow(id);
      desk.chats.close(id);
      return desk.terminals.start(id, cols, rows);
    },
    stop: ({ id }) => {
      const job = jobs.get(id);
      desk.stopAdvisorsOf(id);
      if (job?.chat) desk.chats.stop(id);
      else job?.term?.kill();
    },
    assign: ({ text, to }) => assign(text, to),
    releaseMessage: ({ id }) => desk.wakes.release(id),
    cancelResume: ({ id }) => desk.wakes.dropResumes(desk.agent(id).id),
    grant: (x) => desk.control.grant({ agent: x.id, all: x.all === true }),
    revoke: () => desk.control.revoke(),
  };
  const isFile = (f) => {
    try {
      return fs.statSync(f).isFile();
    } catch {
      return false;
    }
  };

  const changes = {
    saveNote: (x) => {
      if (x.root && x.root !== state.brainRoot) throw Error("The notes folder changed. Copy your edits before continuing.");
      const name = String(x.name || "").replace(/\.md$/i, "");
      const inNotes =
        !x.rev && name && !name.includes("/") && workspace.isFolder(path.join(state.brainRoot, "Notes"));
      brain.write(state.brainRoot, { name: inNotes ? "Notes/" + name : name, text: String(x.text ?? ""), rev: x.rev });
      return brain.load(state.brainRoot);
    },
    renameNote: ({ name, to, rev }) => {
      const note = brain.load(state.brainRoot).find((n) => n.name === name);
      if (!note) throw Error("That note is gone.");
      if (note.rev !== rev) throw Error("This note changed on disk. Reopen it before renaming.");
      const title = String(to || "").trim();
      if (!title || title.includes("/")) throw Error("Choose a title without folder separators.");
      const next = path.join(path.dirname(name), title);
      brain.write(state.brainRoot, { name: next, text: note.text });
      fs.rmSync(path.join(state.brainRoot, name + ".md"));
      return { name: next, notes: brain.load(state.brainRoot) };
    },
    removeNote: ({ name, rev }) => {
      const note = brain.load(state.brainRoot).find((n) => n.name === name);
      if (!note) throw Error("That note is already gone.");
      if (note.rev !== rev) throw Error("This note changed on disk. Refresh before deleting it.");
      const trash = path.join(state.brainRoot, ".trash");
      fs.mkdirSync(trash, { recursive: true, mode: 0o700 });
      if (fs.lstatSync(trash).isSymbolicLink()) throw Error("Use a trash folder inside the vault.");
      const kept = path.join(trash, require("node:crypto").randomUUID() + ".md");
      fs.renameSync(path.join(state.brainRoot, name + ".md"), kept);
      return { undo: kept, name };
    },
    restoreNote: ({ undo, name }) => {
      const root = fs.realpathSync(state.brainRoot);
      const trash = path.join(root, ".trash");
      const kept = path.resolve(String(undo));
      const target = path.join(root, name + ".md");
      if (path.dirname(kept) !== trash || !kept.endsWith(".md") || !target.startsWith(root + path.sep) ||
          String(name).split("/").some(part => !part || part.startsWith(".")) ||
          fs.realpathSync(trash) !== trash || fs.realpathSync(path.dirname(target)) !== path.dirname(target) ||
          !fs.lstatSync(kept).isFile()) throw Error("That note can't be restored.");
      try {
        fs.copyFileSync(kept, target, fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code === "EEXIST") throw Error("A note with this name exists again.");
        throw error;
      }
      fs.unlinkSync(kept);
      return brain.load(state.brainRoot);
    },
    setBrain: ({ path: dir }) => {
      const chosen = folderAt(dir);
      state.brainRoot = chosen === state.organization ? path.join(chosen, "Brain") : chosen;
      workspace.initialize(state, state.organization);
      for (const id of [...desk.chats.sessions.keys()]) if (!jobs.has(id)) desk.chats.close(id);
    },
    setFolder: ({ path: dir }) => {
      const chosen = folderAt(dir);
      state.focusProject = chosen !== state.organization;
      state.cwd = chosen;
      desk.rememberProject(chosen);
    },
    forgetProject: ({ path: dir }) => {
      state.projects = state.projects.filter((d) => d !== dir);
    },
    clone: async ({ repo, parent }) => {
      if (!/^[-.\w]+\/[-.\w]+$/.test(repo || "") || repo.includes(".."))
        throw Error("Choose a repository first.");
      const target = path.join(folderAt(parent), repo.split("/")[1]);
      if (fs.existsSync(target)) throw Error("Folder already exists. Open it instead.");
      const gh = desk.env.binary("gh");
      if (!gh) throw Error(GET_GH);
      try {
        await exec(gh, ["repo", "clone", repo, target], { env: desk.env.cli(), timeout: 180000 });
      } catch {
        throw Error("GitHub clone failed. Check authentication and folder permissions.");
      }
      return changes.setFolder({ path: target });
    },
    agentFolder: ({ id, path: dir }) => {
      const p = idle(id);
      p.cwd = dir ? folderAt(dir) : "";
      delete p.worktree;
      desk.chats.close(id);
      desk.chats.leave(id);
      if (p.cwd) desk.rememberProject(p.cwd);
    },
    addAgent: (x) => {
      if (state.panes.length >= MAX_AGENTS)
        throw Error("Blackseal runs up to " + MAX_AGENTS + " agents. Delete one first.");
      const p = {
        id: agents.newId(),
        name: agents.validName(state, x.name || agents.suggest(state)),
        roles: knownRoles(x.roles),
        enabled: [],
        model: "",
        cwd: x.folder ? folderAt(x.folder) : "",
      };
      configure(p, x);
      if ([1, 2, 3].includes(x.tier)) p.tier = x.tier;
      if (ASSIGN.includes(x.assign)) p.assign = x.assign;
      const chosen = look(x.look);
      if (chosen) p.look = chosen;
      state.panes.push(p);
      if (workspace.ownsBrain(state)) agents.seedBriefs(state);
      return { id: p.id };
    },
    removeAgent: ({ id }) => {
      const p = desk.agent(id);
      desk.stopAdvisorsOf(id);
      desk.control.release(id);
      desk.previews.close(id);
      jobs.get(id)?.term?.kill();
      jobs.delete(id);
      desk.chats.forget(id);
      desk.terminals.forget(id);
      desk.docket.forget(id);
      state.panes = state.panes.filter((q) => q !== p);
      state.timers = (state.timers || []).filter((t) => t.toId !== id);
      for (const m of state.mail)
        if (m.kind === "question" && m.fromId === id && !m.answer) m.answer = "(" + p.name + " was deleted)";
      try {
        agents.archiveBrief(state.brainRoot, p.name);
      } catch {}
      desk.wakes.pump();
    },
    configure: (x) => {
      const p = desk.agent(x.id);
      if (x.provider !== undefined) configure(p, x);
    },
    model: ({ id, model, effort }) => {
      const p = desk.agent(id);
      setModel(p, { model: model ?? p.model, effort: effort ?? p.effort });
    },
    renameAgent: ({ id, name }) => {
      const p = desk.agent(id),
        next = agents.validName(state, name, id);
      if (next === p.name) return;
      agents.moveBrief(state.brainRoot, p.name, next);
      for (const m of state.mail) {
        if (m.toId === id) m.toName = next;
        if (m.fromId === id) m.from = next;
      }
      for (const s of Object.values(state.sessions || {})) if (s.agentId === id) s.agent = next;
      p.name = next;
    },
    look: ({ id, look: value }) => {
      const p = desk.agent(id),
        chosen = look(value);
      if (chosen) p.look = chosen;
      else delete p.look;
    },
    roles: ({ id, roles }) => {
      desk.agent(id).roles = knownRoles(roles);
    },
    createRole: ({ name }) => agents.createRole(state.brainRoot, name),
    saveRole: ({ name, text }) => {
      const role = agents.validRole(name);
      if (typeof text !== "string" || text.length > 20000) throw Error("Keep a role under 20,000 characters.");
      agents.createRole(state.brainRoot, role);
      fs.writeFileSync(agents.rolePath(state.brainRoot, role), text, { mode: 0o600 });
    },
    removeRole: ({ name }) => {
      const role = agents.validRole(name);
      fs.rmSync(agents.rolePath(state.brainRoot, role), { force: true });
      for (const p of state.panes) p.roles = p.roles.filter((r) => r !== role);
    },
    level: ({ id, tier }) => {
      const p = desk.agent(id);
      if ([1, 2, 3].includes(tier)) p.tier = tier;
      else delete p.tier;
    },
    assignRule: ({ id, rule }) => {
      const p = desk.agent(id);
      if (ASSIGN.includes(rule)) p.assign = rule;
      else delete p.assign;
    },
    resumeRule: ({ id, on }) => desk.wakes.setResumes(on === true, desk.agent(id)),
    docketAdd: ({ text }) => {
      desk.docket.add(text);
    },
    docketMark: ({ id, to }) => {
      desk.docket.mark(id, to);
    },
    docketEdit: ({ id, text }) => desk.docket.edit(id, text),
    docketRemove: ({ id }) => desk.docket.remove(id),
    docketClear: () => desk.docket.clear(),
    used: ({ id }) => {
      const p = agents.find(state, id);
      if (p) p.usedAt = Date.now();
    },
    pref: ({ key, value }) => {
      if (!PREF_KEY.test(key || "") || JSON.stringify(value ?? null).length > PREF_CHARS)
        throw Error("That setting can't be saved.");
      state.prefs ??= {};
      if (value === null || value === undefined) delete state.prefs[key];
      else state.prefs[key] = value;
    },
    setting: (x) => {
      if ("usagePilot" in x) state.usagePilot = x.usagePilot === true;
      if ("claudeCodingTools" in x) state.claudeCodingTools = x.claudeCodingTools === true;
      if ("autoWake" in x) desk.wakes.setAutomatic(x.autoWake === true);
      if ("resumeAfterReset" in x) desk.wakes.setResumes(x.resumeAfterReset === true);
      if ("consults" in x) {
        state.consults = x.consults === true;
        if (!state.consults) for (const id of jobs.keys()) desk.stopAdvisorsOf(id);
      }
      if ("delegateSame" in x) state.delegateSame = x.delegateSame === true;
      if ("delegateUp" in x) state.delegateUp = x.delegateUp === true;
      if ("escStops" in x) state.escStops = x.escStops === true;
      if (Number.isFinite(x.handoffPercent)) {
        state.handoffPercent = Math.max(40, Math.min(95, Math.round(x.handoffPercent)));
        delete state.handoffTokens;
      }
      if (x.wakeLimits) {
        const within = (v, low, high, now) =>
          Number.isFinite(v) ? Math.max(low, Math.min(high, Math.round(v))) : now;
        const now = desk.wakes.limits();
        state.wakeLimits = {
          concurrent: within(x.wakeLimits.concurrent, 1, 12, now.concurrent),
          plan: within(x.wakeLimits.plan, 10, 100, now.plan),
        };
        desk.wakes.pump();
      }
    },
    setKeybind: ({ id, combo }) => {
      state.keybinds = keybinds.set(state.keybinds, id, combo);
    },
    resetKeybinds: ({ id }) => {
      state.keybinds = keybinds.reset(state.keybinds, id || null);
    },
    saveKey: ({ sealed, plain }) => {
      state.keys ??= {};
      if (sealed) {
        desk.secrets.learn({ [sealed]: plain });
        state.keys.openrouter = sealed;
      } else delete state.keys.openrouter;
      desk.usage.forgetOpenrouter();
    },
    openrouterBudget: ({ amount, period }) => {
      state.openrouterBudget = openrouter.validBudget({ amount, period });
    },
    addServer: ({ name, source, config, sealed }) => {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name || "") || name === "blackseal")
        throw Error("Use a unique server name with letters, numbers, _ or -.");
      const taken = (n) => state.servers.some((s) => s.name === n);
      const entry = { name: source && taken(name) ? name + "-" + source : name };
      if (taken(entry.name)) throw Error("A server with this name already exists.");
      if (source) {
        const found = discover().find((d) => d.name === name && d.provider === source);
        if (!found) throw Error("Source is no longer available.");
        Object.assign(entry, { source, original: name, kind: found.config.url ? "HTTP" : "stdio" });
      } else {
        const checked = valid(config);
        if (typeof sealed !== "string") throw Error(WINDOWS ? "Windows couldn't open its secure storage. Sign in again." : "Unlock your Mac Keychain first.");
        desk.secrets.learn({ [sealed]: JSON.stringify(checked) });
        Object.assign(entry, { sealed, kind: checked.url ? "HTTP" : "stdio" });
      }
      state.servers.push(entry);
    },
    removeServer: ({ name }) => {
      state.servers = state.servers.filter((s) => s.name !== name);
      for (const p of state.panes) p.enabled = p.enabled.filter((n) => n !== name);
    },
    toggleServer: ({ id, name }) => {
      const p = desk.agent(id);
      if (!state.servers.some((s) => s.name === name) || !desk.launch.chatty(p))
        throw Error("This agent can't use that server.");
      p.enabled = p.enabled.includes(name) ? p.enabled.filter((n) => n !== name) : [...p.enabled, name];
    },
    answer: ({ id, text }) => {
      const q = letter(id);
      if (q?.kind !== "question" || typeof text !== "string" || !text.trim())
        throw Error("Choose or write an answer.");
      if (q.answer) throw Error("Already answered.");
      if (!agents.find(state, q.fromId)) throw Error("The agent that asked this was deleted.");
      q.answer = text.trim().slice(0, 4000);
      q.answeredAt = Date.now();
      q.read = true;
      desk.wakes.fromUser(
        q.fromId,
        "answer",
        "Re: " + q.title,
        "Your question: " + q.body + "\n\nAnswer: " + q.answer,
        { replyTo: q.id, ...(q.origin && { chat: q.origin }) },
      );
    },
    reassign: async ({ id, to }) => {
      const t = letter(id),
        target = desk.agent(to);
      if (t?.kind !== "task" || !t.user || t.reassigned || t.toId === to || !desk.launch.chatty(target))
        throw Error("Choose another agent for this task.");
      t.reassigned = true;
      if (agents.find(state, t.toId))
        desk.wakes.fromUser(
          t.toId,
          "message",
          "Task reassigned",
          "The user moved this task to " + target.name + ". Stop working on it and leave things tidy:\n\n" + t.body,
        );
      return assign(t.body, to);
    },
    markRead: ({ ids, read = true }) => {
      for (const m of state.mail) if (ids?.includes(m.id)) m.read = read;
    },
    archive: ({ ids, on = true }) => {
      for (const m of state.mail)
        if (ids?.includes(m.id)) {
          if (on) m.archived = Date.now();
          else delete m.archived;
        }
    },
    removeMail: ({ ids }) => {
      state.mail = state.mail.filter((m) => !ids?.includes(m.id));
    },
    worktreeOn: async ({ id }) => {
      const p = idle(id);
      const dir = workspace.workingDirectory(state, { ...p, worktree: null });
      p.worktree = await worktree.create(desk.data, dir, p.name, p.id);
      desk.chats.close(id);
      desk.chats.leave(id);
    },
    worktreeOff: ({ id }) => {
      delete idle(id).worktree;
      desk.chats.close(id);
      desk.chats.leave(id);
    },
    worktreeCheck: ({ id, command }) => {
      const w = desk.agent(id).worktree;
      if (!w || typeof command !== "string" || command.length > 300)
        throw Error("Enter a check command up to 300 characters.");
      state.checks ??= {};
      state.checks[w.repo] = command.trim();
    },
    worktreeMerge: ({ id }) => {
      const p = idle(id);
      if (!p.worktree) throw Error("This agent isn't on a separate copy.");
      merging = merging
        .catch(() => {})
        .then(() => worktree.merge(p.worktree, state.checks?.[p.worktree.repo] || ""));
      return merging;
    },
    updateSource: ({ path: dir }) => {
      state.updateSource = folderAt(dir);
    },
  };

  async function run(op, args) {
    const x = args && typeof args === "object" ? args : {};
    if (Object.hasOwn(reads, op)) return reads[op](x);
    if (Object.hasOwn(live, op)) return live[op](x);
    if (!Object.hasOwn(changes, op)) throw Error("Unknown operation: " + op);
    const result = await changes[op](x);
    save();
    if (op === "addAgent") desk.publish();
    else sync();
    return result;
  }
  return { run, names: [...Object.keys(reads), ...Object.keys(live), ...Object.keys(changes)] };
};
