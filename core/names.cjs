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
  if (!effort) return "";
  return LEVELS[effort] || effort.charAt(0).toUpperCase();
}

// The model and level each agent actually runs with, after the CLI's own defaults.
function effective(panes, fallback = defaults()) {
  return panes.map((p) => {
    if (p.provider === "shell") return { model: "", effort: "" };
    const d = fallback[p.provider] || {};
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
    p.provider === "shell" ? "Shell" : modelWord(runs[i].model, p.provider),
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
    const level = p.provider === "shell" ? "" : levelLetter(runs[i].effort);
    return level ? w + " - " + level + n : w + (n ? " " + n : "");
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
  apply,
  defaults,
  effective,
  modelWord,
  levelLetter,
  LEVELS,
};
