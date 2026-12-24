const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto"),
  { WINDOWS, shellCommand, spawn, stopGroup } = require("./platform.cjs");
const { launch: providerLaunch, inline, valid } = require("./providers.cjs"),
  { claudeWindow } = require("./chat.cjs"),
  agents = require("./agents.cjs"),
  { mayDelegate } = require("./team.cjs"),
  naming = require("./names.cjs"),
  updater = require("./updater.cjs"),
  background = require("./jobs.cjs"),
  native = require("./native.cjs"),
  { writeAtomic, readJson } = require("./store.cjs");

const CHATTY = ["claude", "codex", "antigravity"];
const KEEP_LAUNCH_FILES_MS = 7 * 86400000;
const PROBE_TIMEOUT_MS = 60000;
const PROBE_ROUNDS = 12;
const TIMER_TOOLS = ["schedule", "wait"];
const LOCAL_SERVER = "http://127.0.0.1:8080";
const SERVER_START_SECONDS = 120;
const INSTALL = {
  antigravity: WINDOWS
    ? "Install Antigravity first: in PowerShell run irm https://antigravity.google/cli/install.ps1 | iex, then agy login."
    : "Install Antigravity first: curl -fsSL https://antigravity.google/cli/install.sh | bash, then run agy login.",
  claude: "Install Claude Code and sign in first.",
  codex: "Install Codex and sign in first.",
};

function bridgeCommand(ticket, data, built) {
  const command = native.find(data, built);
  if (command) return { command, args: ["bridge", ticket], env: {} };
  return { command: process.execPath, args: [path.join(__dirname, "bridge.cjs"), ticket], env: { ELECTRON_RUN_AS_NODE: "1" } };
}

const quote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

module.exports = function launcher(desk) {
  const { state, env, base, data } = desk;
  const { home, binary } = env;
  const launchDir = path.join(data, "launch");
  const geminiConfig = path.join(home, ".gemini", "config");
  fs.mkdirSync(launchDir, { recursive: true, mode: 0o700 });

  function sweepLaunchFiles() {
    const inUse = background.launchPaths(path.join(desk.transcripts.claude, "jobs"));
    background.restore(inUse, [launchDir]);
    for (const n of fs.readdirSync(launchDir))
      try {
        const f = path.join(launchDir, n);
        if (!inUse.has(f) && Date.now() - fs.statSync(f).mtimeMs > KEEP_LAUNCH_FILES_MS)
          fs.rmSync(f, { recursive: true });
      } catch {}
  }

  function executable(p) {
    if (p.provider === "shell") return env.shell;
    if (p.provider === "command") {
      if (!p.command) throw Error("Set this agent's command in its settings.");
      return shellCommand(p.command).exe;
    }
    const exe = binary(p.provider === "antigravity" ? "agy" : p.provider);
    if (!exe) throw Error(INSTALL[p.provider] || "Install " + p.provider + " and sign in first.");
    return exe;
  }

  function endpointTarget(e) {
    if (e.kind !== "openrouter") return { url: e.url || LOCAL_SERVER, key: "local" };
    const sealed = state.keys?.openrouter;
    if (!sealed) throw Error("Add an OpenRouter key in Settings → Accounts.");
    return { url: "https://openrouter.ai/api", key: desk.secrets.open(sealed, "your OpenRouter key") };
  }
  function endpointEnv(p) {
    if (!p.endpoint) return {};
    const t = endpointTarget(p.endpoint);
    if (p.provider === "codex") return { BLACKSEAL_ENDPOINT_KEY: t.key };
    if (p.provider !== "claude") return {};
    const pinned = p.model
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
      ...pinned,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
    };
  }
  function endpointArgs(p) {
    if (!p.endpoint || p.provider !== "codex") return [];
    const provider = inline({
      name: p.endpoint.kind === "openrouter" ? "OpenRouter" : "Local model server",
      base_url: endpointTarget(p.endpoint).url.replace(/\/$/, "") + "/v1",
      wire_api: "responses",
      env_key: "BLACKSEAL_ENDPOINT_KEY",
    });
    return [
      'model_provider="blackseal"',
      "model_providers.blackseal=" + provider,
      "analytics.enabled=false",
      'web_search="disabled"',
      'approval_policy="on-request"',
    ].flatMap((v) => ["-c", v]);
  }

  const modelServers = new Map();
  async function reachable(url) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(1500) });
      return true;
    } catch {
      return false;
    }
  }
  function stopModelServer(url) {
    const child = modelServers.get(url);
    modelServers.delete(url);
    try {
      if (child) stopGroup(child);
    } catch {}
  }
  async function ensureModelServer(p) {
    const e = p.endpoint;
    if (e?.kind !== "local") return;
    const url = e.url || LOCAL_SERVER;
    if (await reachable(url)) return;
    if (!e.serve)
      throw Error(
        "Nothing is answering at " +
          url +
          ". Start your model server, or add its start command in this agent's settings.",
      );
    if (!modelServers.has(url)) {
      const shell = shellCommand(e.serve);
      const child = spawn(shell.exe, shell.args, {
        ...shell.options,
        cwd: home,
        env: env.cli(),
        stdio: "ignore",
        detached: true,
      });
      child.on("error", () => {});
      child.on("exit", () => modelServers.get(url) === child && modelServers.delete(url));
      modelServers.set(url, child);
    }
    for (let second = 0; second < SERVER_START_SECONDS; second++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (await reachable(url)) return;
      if (!modelServers.has(url)) break;
    }
    stopModelServer(url);
    throw Error("The model server didn't come up at " + url + ". Check its start command.");
  }

  function claudeTrusts(dir) {
    const projects = readJson(require("./env.cjs").claudeConfig(home))?.projects || {};
    return Object.entries(projects).some(
      ([p, v]) =>
        v?.hasTrustDialogAccepted &&
        (dir === p || dir.startsWith(p.replace(/\/$/, "") + path.sep)),
    );
  }
  function sourceFolder() {
    return [desk.build?.source, state.updateSource, base].find((d) => d && updater.isSource(d));
  }
  function sharedFolders(cwd, terminal) {
    const within = (child, parent) =>
      child === parent || child.startsWith(parent.replace(/[\\/]$/, "") + path.sep);
    const isDir = (d) => {
      try {
        return !!d && fs.statSync(d).isDirectory();
      } catch {
        return false;
      }
    };
    const projects = path.join(home, "Projects");
    const source = sourceFolder();
    const offered = [
      isDir(state.brainRoot) ? state.brainRoot : null,
      isDir(projects) && (!terminal || claudeTrusts(projects)) ? projects : null,
      source && (!terminal || claudeTrusts(source)) ? source : null,
    ];
    const kept = [];
    for (const d of offered) {
      if (!d || within(d, cwd) || kept.some((k) => within(d, k))) continue;
      kept.push(d);
    }
    return kept;
  }

  function probe(exe, dir, extra, input) {
    return new Promise((resolve) => {
      const child = spawn(
        exe,
        [
          "--settings",
          JSON.stringify({ trustedWorkspaces: [dir] }),
          ...extra,
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "-p=",
        ],
        { cwd: dir, env: env.cli(), stdio: "pipe" },
      );
      let out = "",
        err = "";
      const timer = setTimeout(() => child.kill(), PROBE_TIMEOUT_MS);
      const finish = () => {
        clearTimeout(timer);
        resolve({ out, err });
      };
      child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
      child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
      child.stdin.on("error", () => {});
      child.on("error", finish);
      child.on("close", finish);
      child.stdin.end(input);
    });
  }
  async function findAntigravityTools(exe, stamp, file) {
    const dir = path.join(launchDir, "agy-probe"),
      agent = path.join(geminiConfig, "agents", "blackseal-toolcheck.md");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(agent), { recursive: true, mode: 0o700 });
    const init = (await probe(exe, dir, [], "")).out
      .split("\n")
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .find((e) => e?.event === "init");
    let tools = (init?.init?.tools || []).filter(
      (t) => /^[a-z][a-z0-9_]*$/.test(t) && !t.startsWith("browser_"),
    );
    try {
      for (let n = 0; tools.length && n < PROBE_ROUNDS; n++) {
        fs.writeFileSync(
          agent,
          '---\nname: blackseal-toolcheck\ndescription: "Blackseal tool check"\nsubagent: false\ntools: ' +
            JSON.stringify(tools) +
            "\n---\nReply OK.\n",
          { mode: 0o600 },
        );
        const r = await probe(
          exe,
          dir,
          ["--agent", "blackseal-toolcheck"],
          JSON.stringify({ event: "user", message: { role: "user", content: "Reply OK" } }) + "\n",
        );
        const rejected = new Set(
          [...(r.out + r.err).matchAll(/tool \\?"([a-z0-9_]+)\\?" not found/g)].map((m) => m[1]),
        );
        if (!rejected.size) {
          if (!/"status":\s*"SUCCESS"/.test(r.out)) return null;
          writeAtomic(file, JSON.stringify({ stamp, tools }));
          return tools;
        }
        tools = tools.filter((t) => !rejected.has(t));
      }
    } finally {
      fs.rmSync(agent, { force: true });
    }
    return null;
  }
  let toolProbe = null;
  function antigravityTools() {
    const exe = binary("agy");
    if (!exe) return Promise.resolve(null);
    const st = fs.statSync(exe),
      stamp = st.size + ":" + Math.floor(st.mtimeMs),
      file = path.join(data, "antigravity-tools.json"),
      known = readJson(file);
    if (known?.stamp === stamp && known.tools?.length) return Promise.resolve(known.tools);
    toolProbe ??= findAntigravityTools(exe, stamp, file)
      .catch(() => null)
      .finally(() => (toolProbe = null));
    return toolProbe;
  }

  const agentFiles = new Map();
  function writeAgentFile(p, tools, mcp, owner) {
    const name = "blackseal-" + p.id,
      file = path.join(geminiConfig, "agents", name + ".md");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      file,
      [
        "---",
        "name: " + name,
        "description: " + JSON.stringify(p.name + ", a Blackseal agent"),
        "subagent: false",
        ...(tools ? ["tools: " + JSON.stringify(tools.filter((t) => !TIMER_TOOLS.includes(t)))] : []),
        "mcpServers: " + JSON.stringify(mcp),
        "---",
        agents.instructions(state, p),
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    agentFiles.set(file, owner);
    return { name, file };
  }
  function unshareBridge(bridge) {
    const file = path.join(geminiConfig, "mcp_config.json"),
      conf = readJson(file);
    const entry = conf?.mcpServers?.blackseal;
    if (!entry) return;
    const shared = { ...bridge, args: [bridge.args[0]] };
    const stale =
      JSON.stringify(entry) === JSON.stringify(shared) ||
      (entry.command === shared.command && Array.isArray(entry.args) && entry.args.length === 1 && entry.args[0] === "bridge");
    if (!stale) return;
    delete conf.mcpServers.blackseal;
    writeAtomic(file, JSON.stringify(conf, null, 2) + "\n");
  }

  async function enabledServers(p, resources, cwd) {
    const servers = [];
    for (const s of state.servers) {
      if (!p.enabled.includes(s.name)) continue;
      if (s.source) servers.push(s);
      else {
        const config = valid(JSON.parse(desk.secrets.open(s.sealed, "the saved details for " + s.name)));
        const privateConfig = config.env || config.headers || config.http_headers || config.args?.length || config.url?.includes("?");
        servers.push({ ...s, config: privateConfig
          ? await require("./mcp-private.cjs").protect(config, desk.temp, resources, cwd, env.agent())
          : config });
      }
    }
    return servers;
  }
  function statusLine() {
    const own =
      readJson(path.join(desk.transcripts.claude, "settings.json"))?.statusLine?.command || "";
    return [
      "ELECTRON_RUN_AS_NODE=1",
      quote(process.execPath),
      quote(path.join(__dirname, "statusline.cjs")),
      quote(desk.files.claudeLimits),
      ...(own ? [quote(own)] : []),
    ].join(" ");
  }
  function instruct(p) {
    const text = agents.instructions(state, p);
    if (p.provider === "codex") return ["-c", "developer_instructions=" + JSON.stringify(text)];
    return p.provider === "claude" ? ["--append-system-prompt", text] : [];
  }
  function joinSystemPrompts(args) {
    const flag = "--append-system-prompt",
      texts = [],
      rest = [];
    for (let n = 0; n < args.length; n++)
      if (args[n] === flag) texts.push(args[++n]);
      else rest.push(args[n]);
    return texts.length ? [...rest, flag, texts.join("\n\n")] : rest;
  }

  async function prepare(p, cwd, { terminal = false, title = "" } = {}) {
    const exe = executable(p),
      key = crypto.randomBytes(32).toString("hex"),
      name = key.slice(0, 12),
      cfg = path.join(launchDir, name + ".json"),
      ticket = path.join(desk.temp, name + ".ticket");
    const tools = p.provider === "antigravity" ? await antigravityTools() : null;
    const run = { exe, key, cfg, ticket, cwd, agentFile: null };
    const resources = new Set();
    run.cleanup = () => {
      for (const server of resources) {
        server.close();
        server.closeAllConnections?.();
      }
      resources.clear();
      fs.rmSync(ticket, { force: true });
      if (run.agentFile && agentFiles.get(run.agentFile) === run) {
        agentFiles.delete(run.agentFile);
        fs.rmSync(run.agentFile, { force: true });
      }
    };
    try {
      const exposeDelegate = !terminal && CHATTY.includes(p.provider) && state.autoWake !== false &&
        state.panes.some(other => other.id !== p.id && CHATTY.includes(other.provider) && mayDelegate(state, p.id, other.id));
      fs.writeFileSync(ticket, JSON.stringify({ key, socket: desk.bridgeSocket, delegate: exposeDelegate, usagePilot: state.usagePilot === true }), { mode: 0o600 });
      const bridge = bridgeCommand(ticket, desk.data);
      const started = providerLaunch(
        p.provider,
        await enabledServers(p, resources, cwd),
        p.enabled,
        bridge,
        p.model,
        cfg,
        p.effort,
        terminal && p.provider === "claude" ? statusLine() : undefined,
      );
      const args = [...started.args, ...instruct(p), ...endpointArgs(p)];
      const claudeChat = p.provider === "claude" && !p.endpoint && !terminal;
      if (claudeChat) {
        args.push("--append-system-prompt", "For source reads, use Blackseal code inspect or search then read when available. Otherwise use rg -n and Read with offset and limit. Start with at most 80 lines total per batch. Reuse excerpts. Avoid cat, whole-file dumps and parallel reads of entire modules. Expand only for a named dependency or missing context. Save build and test logs to a file and show only failures.");
        if (state.claudeCodingTools === true)
          args.push("--tools=Read,Edit,Write,Bash,Glob,Grep,ToolSearch");
      }
      const extra = { ...started.env, ...endpointEnv(p) };
      const folders = sharedFolders(cwd, terminal);
      if (p.provider === "antigravity") {
        const file = writeAgentFile(p, tools, started.mcp || [], run);
        run.agentFile = file.file;
        unshareBridge(bridge);
        extra.BLACKSEAL_TICKET = ticket;
        args.push(
          "--agent",
          file.name,
          "--settings",
          JSON.stringify({
            permissions: { allow: ["mcp(blackseal/*)"] },
            trustedWorkspaces: [cwd, ...folders],
          }),
          ...folders.flatMap((d) => ["--add-dir", d]),
        );
      } else if (p.provider === "codex") {
        if (folders.length)
          args.push("-c", "sandbox_workspace_write.writable_roots=" + JSON.stringify(folders));
      } else if (p.provider === "claude")
        args.push(...folders.flatMap((d) => ["--add-dir", d]));
      if (p.provider === "command") {
        const shell = shellCommand(p.command);
        args.push(...shell.args);
        run.options = shell.options;
      }
      if (terminal && p.provider === "claude" && title) args.push("-n", title);
      if (terminal && p.provider === "codex") extra.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "blackseal";
      run.args = joinSystemPrompts(args);
      run.env = env.agent(extra);
      if (claudeChat) {
        for (const [key, cap] of [["BASH_MAX_OUTPUT_LENGTH", 6000], ["CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS", 2500]]) {
          const current = Number(run.env[key]);
          if (!Number.isSafeInteger(current) || current <= 0 || current > cap) run.env[key] = String(cap);
        }
        delete run.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
        if (!state.handoffPercent && !state.handoffTokens &&
            !run.env.DISABLE_AUTO_COMPACT && !run.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE)
          run.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = claudeWindow(effectiveModel(p)) >= 1000000 ? "500000" : "250000";
      }
      return run;
    } catch (e) {
      run.cleanup();
      throw e;
    }
  }

  function effectiveModel(p) {
    return p.model || (p.endpoint ? "" : naming.defaults()[p.provider]?.model || "");
  }
  const title = (p, first) =>
    "[Blackseal] " +
    p.name +
    (first ? " · " + String(first).replace(/\s+/g, " ").trim().slice(0, 50) : "");

  sweepLaunchFiles();
  return {
    prepare,
    ensureModelServer,
    effectiveModel,
    title,
    sourceFolder,
    chatty: (p) => CHATTY.includes(p?.provider),
    stop() {
      for (const url of [...modelServers.keys()]) stopModelServer(url);
      for (const file of agentFiles.keys()) fs.rmSync(file, { force: true });
    },
  };
};
module.exports.CHATTY = CHATTY;
module.exports.bridgeCommand = bridgeCommand;
