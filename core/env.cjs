const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");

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

function environment({ data, home = os.homedir(), env = process.env }) {
  const search = [
    path.join(data, "runtime/node_modules/.bin"),
    home + "/.local/bin",
    home + "/.npm-global/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(env.PATH || "").split(":").filter(Boolean),
    "/usr/bin",
    "/bin",
  ];
  const found = new Map();
  const executable = (file) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  function binary(name) {
    const hit = found.get(name);
    if (hit && Date.now() - hit.at < LOOKUP_MS) return hit.file;
    const file = search.map((d) => path.join(d, name)).find(executable);
    found.set(name, { file, at: Date.now() });
    return file;
  }
  function cli(extra = {}) {
    const out = { ...env, PATH: [...new Set(search)].join(":"), ...extra };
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
  return { binary, cli, agent, home, shell: env.SHELL || "/bin/zsh" };
}

function claudeConfig(home) {
  return path.join(process.env.CLAUDE_CONFIG_DIR || home, ".claude.json");
}

module.exports = { environment, claudeConfig };
