// Agent names come from what each agent runs: "<Model> - <level>", e.g. "Sol - M".
// When two or more agents run the same model they are numbered in pane order:
// "Sol - M1", "Sol - H2". The level is left out when it can't be known.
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
    // Claude Code also keeps a level per model: modelSettings["claude-opus-5-5"].
    const per = s.modelSettings;
    if (per && typeof per === "object")
      out.claude.perModel = Object.fromEntries(
        Object.entries(per)
          .filter(([, v]) => typeof v?.effortLevel === "string")
          .map(([k, v]) => [k.toLowerCase(), v.effortLevel]),
      );
  } catch {}
  return out;
}

// "gpt-6.3-astra" → Astra, "claude-opus-5-5[1m]" → Opus, "opus[1m]" → Opus.
function modelWord(model, provider) {
  const id = String(model || "")
    .replace(/\[1m\]$/i, "")
    .toLowerCase();
  if (!id)
    return (
      { codex: "Codex", claude: "Claude", gemini: "Gemini", openrouter: "OpenRouter", local: "Local" }[
        provider
      ] || "Shell"
    );
  const claude = /(?:^|-)(fable|opus|sonnet|haiku)(?:-|$)/.exec(id);
  if (claude) return cap(claude[1]);
  const words = id
    .split(/[-_/:]+/)
    .filter((w) => /[a-z]/.test(w) && w !== "gpt" && w !== "claude");
  return cap(words.at(-1) || id);
}
const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1);

function levelLetter(effort) {
  if (!effort) return "";
  return LEVELS[effort] || effort.charAt(0).toUpperCase();
}

// The model and level each agent actually runs with, after the CLI's own defaults.
function effective(panes, fallback = defaults()) {
  return panes.map((p) => {
    if (["shell", "command"].includes(p.provider)) return { model: "", effort: "" };
    // An endpoint agent runs its own model, not the Claude account's defaults.
    const d = p.endpoint ? {} : fallback[p.provider] || {};
    const model = p.model || d.model || "";
    let effort = p.effort || "";
    if (!effort && d.perModel) {
      // Match the exact id, or an alias like "opus[1m]" to "claude-opus-5-5".
      const id = model.replace(/\[1m\]$/i, "").toLowerCase();
      const word = modelWord(model, p.provider).toLowerCase();
      effort =
        d.perModel[id] ||
        Object.entries(d.perModel).find(([k]) =>
          k.split(/[-_]/).includes(word),
        )?.[1] ||
        "";
    }
    return { model, effort: effort || d.effort || "" };
  });
}

function names(panes, fallback = defaults()) {
  const runs = effective(panes, fallback);
  const words = panes.map((p, i) =>
    p.provider === "shell"
      ? "Shell"
      : p.provider === "command"
        ? cap(path.basename(String(p.command || "command").trim().split(/\s+/)[0]))
        : modelWord(runs[i].model, p.endpoint?.kind || p.provider),
  );
  const total = new Map(),
    seen = new Map();
  for (const w of words) total.set(w, (total.get(w) || 0) + 1);
  return panes.map((p, i) => {
    const w = words[i];
    const n =
      total.get(w) > 1
        ? (seen.set(w, (seen.get(w) || 0) + 1), seen.get(w))
        : "";
    const level = ["shell", "command"].includes(p.provider)
      ? ""
      : levelLetter(runs[i].effort);
    return level ? w + " - " + level + n : w + (n ? " " + n : "");
  });
}

// What each agent runs, shown beside its name: "Opus H", "Astra M", "Shell".
function labels(panes, fallback = defaults()) {
  const runs = effective(panes, fallback);
  return panes.map((p, i) => {
    if (p.provider === "shell") return "Shell";
    if (p.provider === "command")
      return cap(path.basename(String(p.command || "command").trim().split(/\s+/)[0]));
    // A local or OpenRouter model shows its own id ("qwen3-coder", "kimi-k2"), not one word.
    if (p.endpoint && runs[i].model) return runs[i].model.split("/").pop().slice(0, 28);
    // Antigravity: "gemini-4-hydrogen-high" reads as "Hydrogen H".
    if (p.provider === "antigravity" && !/^claude-/.test(p.model || "")) {
      const m = /gemini-\d+(?:\.\d+)?-([a-z]+)(?:-([a-z]+))?/.exec(p.model || "gemini-4-neon-high");
      if (!m) return "Gemini";
      const lvl = { low: "L", medium: "M", high: "H", xhigh: "XH", max: "Max" }[m[2]];
      return cap(m[1]) + (lvl ? " " + lvl : "");
    }
    const level = levelLetter(runs[i].effort);
    return modelWord(runs[i].model, p.endpoint?.kind || p.provider) + (level ? " " + level : "");
  });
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

module.exports = {
  names,
  labels,
  apply,
  defaults,
  effective,
  modelWord,
  levelLetter,
  LEVELS,
};
