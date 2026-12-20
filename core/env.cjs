const os = require("node:os"),
  path = require("node:path");
const { WINDOWS, defaultShell, locate, registryFolders, toolFolders, withPath } = require("./platform.cjs");

const PRIVATE = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDECODE",
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_NO_ATTACH_CONSOLE",
  "CODEX_THREAD_ID",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "BLACKSEAL_DATA",
];
const LOOKUP_MS = 10000;
const REGISTRY_MS = 60000;

function environment({ data, home = os.homedir(), env = process.env, windows = WINDOWS, registry = registryFolders }) {
  const own = [
    path.join(data, "runtime/node_modules/.bin"),
    ...toolFolders({ home, env, windows }),
  ];
  let search = own,
    checked = 0;
  const found = new Map();
  function refresh() {
    if (!windows) return;
    checked = Date.now();
    search = [...own, ...registry(env)];
  }
  function recheck() {
    found.clear();
    refresh();
  }
  function binary(name) {
    const hit = found.get(name);
    if (hit && Date.now() - hit.at < LOOKUP_MS) return hit.file;
    let file = locate(name, search, windows);
    if (!file && windows && Date.now() - checked > REGISTRY_MS) {
      refresh();
      file = locate(name, search, windows);
    }
    found.set(name, { file, at: Date.now() });
    return file;
  }
  function cli(extra = {}) {
    const out = { ...withPath(env, [...new Set(search)].join(windows ? ";" : ":")), ...extra };
    delete out.ELECTRON_RUN_AS_NODE;
    delete out.BLACKSEAL_DATA;
    return out;
  }
  function agent(extra = {}) {
    const out = cli();
    for (const k of PRIVATE) delete out[k];
    return {
      ...out,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      TERM_PROGRAM: "Blackseal",
      ...extra,
    };
  }
  return { binary, cli, agent, recheck, home, shell: defaultShell(env, windows) };
}

function claudeConfig(home) {
  return path.join(process.env.CLAUDE_CONFIG_DIR || home, ".claude.json");
}

module.exports = { environment, claudeConfig };
