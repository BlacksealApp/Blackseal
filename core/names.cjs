// Agent names come from what each agent runs: "<Model> - <level><n>", e.g. "Sol - M1".
// The number counts agents that share the same model and level, in pane order.
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");

const LEVELS = {
  minimal: "N",
  low: "L",
  medium: "M",
  high: "H",
  xhigh: "X",
  max: "Mx",
  ultra: "U",
  persistent: "P",
};

// Defaults the CLIs fall back to when an agent leaves model or effort unset.
function defaults(home = os.homedir()) {
  const out = { codex: {}, claude: {} };
  try {
    const toml = fs.readFileSync(
      path.join(
        process.env.CODEX_HOME || path.join(home, ".codex"),
        "config.toml",
      ),
      "utf8",
    );
    // Only top-level keys: stop at the first table header.
    const top = toml.split(/^\s*\[/m)[0];
    const read = (k) =>
      new RegExp("^\\s*" + k + '\\s*=\\s*"([^"]*)"', "m").exec(top)?.[1];
    out.codex.model = read("model");
    out.codex.effort = read("model_reasoning_effort");
  } catch {}
  try {
    const s = JSON.parse(
      fs.readFileSync(
        path.join(
          process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
          "settings.json",
        ),
        "utf8",
      ),
    );
    if (typeof s.model === "string") out.claude.model = s.model;
    if (typeof s.effortLevel === "string") out.claude.effort = s.effortLevel;
  } catch {}
  return out;
}

// "gpt-6.3-astra" → Astra, "claude-opus-5-5[1m]" → Opus, "opus[1m]" → Opus.
function modelWord(model, provider) {
  const id = String(model || "")
    .replace(/\[1m\]$/i, "")
    .toLowerCase();
  if (!id)
    return provider === "codex"
      ? "Codex"
      : provider === "claude"
        ? "Claude"
        : "Shell";
  const claude = /(?:^|-)(fable|opus|sonnet|haiku)(?:-|$)/.exec(id);
  if (claude) return cap(claude[1]);
  const words = id
    .split(/[-_/:]+/)
    .filter((w) => /[a-z]/.test(w) && w !== "gpt" && w !== "claude");
  return cap(words.at(-1) || id);
}
const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1);

function levelLetter(effort) {
  if (!effort) return "A";
  return LEVELS[effort] || effort.charAt(0).toUpperCase();
}

function names(panes, fallback = defaults()) {
  const counts = new Map();
  return panes.map((p) => {
    if (p.provider === "shell") return "Shell" + bump(counts, "Shell");
    const d = fallback[p.provider] || {};
    const base =
      modelWord(p.model || d.model, p.provider) +
      " - " +
      levelLetter(p.effort || d.effort);
    return base + bump(counts, base);
  });
}
function bump(counts, key) {
  const n = (counts.get(key) || 0) + 1;
  counts.set(key, n);
  return n;
}

// Renames panes in place; returns true when anything changed.
function apply(panes, fallback) {
  const next = names(panes, fallback);
  let changed = false;
  panes.forEach((p, i) => {
    if (p.name !== next[i]) {
      p.name = next[i];
      changed = true;
    }
  });
  return changed;
}

module.exports = { names, apply, defaults, modelWord, levelLetter, LEVELS };
