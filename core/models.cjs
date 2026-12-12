const fs = require("node:fs"),
  path = require("node:path"),
  home = require("node:os").homedir();
function load(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}
function models() {
  const codex = (
    load(
      path.join(
        process.env.CODEX_HOME || path.join(home, ".codex"),
        "models_cache.json",
      ),
    ).models || []
  )
    .filter((m) => m.visibility === "list")
    .map((m) => ({
      id: m.slug,
      label: m.display_name || m.slug,
      levels: (m.supported_reasoning_levels || []).map((l) => l.effort),
    }));
  if (!codex.some((m) => m.id === "gpt-6.3-astra"))
    codex.unshift({ id: "gpt-6.3-astra", label: "GPT-6.3 Astra", levels: [] });
  const options =
    load(path.join(home, ".claude.json")).additionalModelOptionsCache || [];
  const claude = [
    ["opus", "Opus"],
    ["sonnet", "Sonnet"],
    ["haiku", "Haiku"],
    ...options.map((o) => [o.value, o.label]),
  ].map(([id, label]) => ({
    id,
    label,
    levels: id === "haiku" ? [] : ["low", "medium", "high", "xhigh", "max"],
  }));
  return { codex, claude, shell: [] };
}
module.exports = { models };
