const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os"),
  toml = require("@iarna/toml");
const home = os.homedir();
function read(p, parse = JSON.parse) {
  try {
    return parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}
function discover() {
  const codex =
    read(
      path.join(
        process.env.CODEX_HOME || path.join(home, ".codex"),
        "config.toml",
      ),
      toml.parse,
    ).mcp_servers || {};
  const claude = read(path.join(home, ".claude.json")).mcpServers || {};
  const desktop =
    read(
      path.join(
        home,
        "Library/Application Support/Claude/claude_desktop_config.json",
      ),
    ).mcpServers || {};
  const found = [];
  for (const [provider, map] of Object.entries({ codex, claude, desktop })) {
    for (const [name, v] of Object.entries(map)) {
      if (
        !/^[\w-]+$/.test(name) ||
        name === "blackseal" ||
        (!v.command && !v.url)
      )
        continue;
      found.push({ name, provider, config: v });
    }
  }
  return found;
}
function valid(v) {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw Error("Enter one MCP server.");
  if (v.url) {
    const url = new URL(v.url);
    if (
      url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      )
    )
      throw Error("Use HTTPS or a local server.");
    if (url.username || url.password)
      throw Error("Remove credentials from the address.");
  } else if (
    !v.command ||
    typeof v.command !== "string" ||
    (v.args &&
      (!Array.isArray(v.args) || !v.args.every((x) => typeof x === "string")))
  )
    throw Error("Set an executable and a list of arguments.");
  for (const field of ["env", "headers", "http_headers"])
    if (
      v[field] &&
      (typeof v[field] !== "object" ||
        Array.isArray(v[field]) ||
        !Object.values(v[field]).every((x) => typeof x === "string"))
    )
      throw Error("Use string values for headers and environment variables.");
  return v;
}
function inline(x) {
  if (Array.isArray(x)) return "[" + x.map(inline).join(",") + "]";
  if (x && typeof x === "object")
    return (
      "{" +
      Object.entries(x)
        .map(([k, v]) => JSON.stringify(k) + "=" + inline(v))
        .join(",") +
      "}"
    );
  return JSON.stringify(x);
}
function launch(
  provider,
  servers,
  enabled,
  bridge,
  model,
  configFile,
  effort,
  statusLine,
) {
  const args = [],
    env = {};
  if (provider === "shell") return { args: ["-l"], env };
  if (provider === "command") return { args: [], env }; // main runs the user's command
  const selected = { blackseal: bridge };
  const native = discover();
  for (const s of servers)
    if (enabled.includes(s.name)) {
      const config = s.source
        ? native.find(
            (d) => d.name === (s.original || s.name) && d.provider === s.source,
          )?.config
        : s.config;
      if (!config) throw Error("Missing MCP configuration for " + s.name);
      selected[s.name] = valid(config);
    }
  // Antigravity takes MCP servers per custom agent; main writes them into the agent file.
  if (provider === "antigravity") {
    const mcp = Object.entries(selected).map(([name, c]) =>
      c.url
        ? { name, serverUrl: c.url, headers: c.headers || c.http_headers || {} }
        : { name, command: c.command, args: c.args || [], env: c.env || {} },
    );
    // "Default" means Neon High when the plan has it; otherwise agy picks.
    const ids = require("./models.cjs").models().antigravity.map((m) => m.id);
    if (!model && ids.includes("gemini-4-neon-high")) model = "gemini-4-neon-high";
    // agy model ids carry a level ("gemini-4-neon-high") and refuse a second one from
    // --effort, so the slider swaps the level when that model offers it.
    if (model && effort) {
      const base = model.replace(/-(low|medium|high|xhigh|max)$/, "");
      if (!ids.length || ids.includes(base + "-" + effort)) model = base;
      else effort = "";
    }
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    return { args, env, mcp };
  }
  // Gemini CLI reads MCP servers from settings files only. Blackseal points it at a
  // launch-scoped settings file through the system-settings override.
  if (provider === "gemini") {
    const mcpServers = {};
    for (const [name, c] of Object.entries(selected))
      mcpServers[name] = c.url
        ? { httpUrl: c.url, headers: c.headers || c.http_headers }
        : { command: c.command, args: c.args || [], env: c.env || {} };
    const file = configFile.replace(/\.json$/, "") + ".gemini.json";
    // Load GEMINI.md from included folders too, where Blackseal puts the agent's role text.
    fs.writeFileSync(
      file,
      JSON.stringify({ mcpServers, context: { loadMemoryFromIncludeDirectories: true } }),
      { mode: 0o600 },
    );
    env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = file;
    if (model) args.push("--model", model);
    return { args, env };
  }
  if (effort) {
    if (provider === "claude") args.push("--effort", effort);
    else args.push("-c", "model_reasoning_effort=" + JSON.stringify(effort));
  }
  if (model) args.push("--model", model);
  if (provider === "claude") {
    const mcpServers = {};
    for (const [name, c] of Object.entries(selected)) {
      mcpServers[name] = c.url
        ? {
            type: c.type === "sse" ? "sse" : "http",
            url: c.url,
            headers: c.headers || c.http_headers,
          }
        : {
            type: "stdio",
            command: c.command,
            args: c.args || [],
            env: c.env || {},
          };
      if (c.bearer_token_env_var && process.env[c.bearer_token_env_var])
        mcpServers[name].headers = {
          ...mcpServers[name].headers,
          Authorization: "Bearer " + process.env[c.bearer_token_env_var],
        };
    }
    fs.writeFileSync(configFile, JSON.stringify({ mcpServers }), {
      mode: 0o600,
    });
    args.push(
      // Timers inside the CLI die with its process; agents use Blackseal's team remind.
      "--disallowedTools=ScheduleWakeup,CronCreate,CronDelete,CronList,RemoteTrigger",
      "--strict-mcp-config",
      "--mcp-config",
      configFile,
      "--append-system-prompt",
      "Use blackseal.deliver for finished files and blackseal.desktop when the user requests Mac control.",
    );
    if (statusLine) {
      const settings = configFile.replace(/\.json$/, "") + ".settings.json";
      fs.writeFileSync(
        settings,
        JSON.stringify({
          statusLine: { type: "command", command: statusLine, padding: 0 },
        }),
        { mode: 0o600 },
      );
      args.push("--settings", settings);
    }
  } else {
    for (const s of native.filter((d) => d.provider === "codex"))
      if (!selected[s.name])
        args.push("-c", "mcp_servers." + s.name + ".enabled=false");
    for (const [name, c] of Object.entries(selected)) {
      if (c.type === "sse")
        throw Error(
          name + " uses legacy SSE. Select a streamable HTTP server for Codex.",
        );
      if (
        native.some(
          (n) => n.provider === "codex" && n.name === name && n.config === c,
        )
      ) {
        args.push("-c", "mcp_servers." + name + ".enabled=true");
        continue;
      }
      const cfg = c.url
        ? { url: c.url }
        : { command: c.command, args: c.args || [] };
      if (c.env) cfg.env = c.env;
      if (c.headers || c.http_headers)
        cfg.http_headers = c.headers || c.http_headers;
      if (c.bearer_token_env_var)
        cfg.bearer_token_env_var = c.bearer_token_env_var;
      args.push(
        "-c",
        "mcp_servers." + name + "=" + inline({ ...cfg, enabled: true }),
      );
    }
  }
  return { args, env };
}
module.exports = { discover, valid, launch, inline };
