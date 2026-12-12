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
    codex.unshift({
      id: "gpt-6.3-astra",
      label: "GPT-6.3 Astra",
      levels: ["low", "medium", "high"],
    });
  const options =
    load(path.join(home, ".claude.json")).additionalModelOptionsCache || [];
  const defaults = [
    ["fable", "Fable 5.2 · latest"],
    ["opus", "Opus 5.5 · latest"],
    ["sonnet", "Sonnet 5.5 · latest"],
    ["haiku", "Haiku 5.5 · latest"],
  ];
  const entries = [
    ...defaults,
    ...(Array.isArray(options) ? options : [])
      .filter((o) => o && typeof o.value === "string" && o.value.trim())
      .map((o) => [
        o.value,
        (o.description?.split(" · ")[0] || o.label || o.value) +
          (o.value.endsWith("[1m]") ? " · 1M context" : ""),
      ]),
  ];
  const claude = [
    ...new Map(
      entries.map(([id, label]) => [
        id,
        {
          id,
          label,
          levels:
            /^(fable|opus|sonnet|haiku)$|^claude-(fable-5|opus-5|sonnet-5|haiku-5-5)/.test(
              id,
            )
              ? ["low", "medium", "high", "xhigh", "max"]
              : [],
        },
      ]),
    ).values(),
  ];
  return { codex, claude, shell: [] };
}
module.exports = { models };
