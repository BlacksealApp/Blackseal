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
// Antigravity lists the models your Google plan allows with `agy models`. It's slow and
// needs the network, so it runs in the background and the last list is used meanwhile.
// The last list is kept on disk so agents restored at launch see it straight away.
const agyCache = path.join(home, ".gemini/config/blackseal-models.json");
let agyModels = Array.isArray(load(agyCache)) ? load(agyCache) : [],
  agyAt = 0;
function refreshAntigravity() {
  const exe = [path.join(home, ".local/bin/agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"].find((f) =>
    fs.existsSync(f),
  );
  if (!exe || Date.now() - agyAt < 10 * 60e3) return;
  agyAt = Date.now();
  require("node:child_process").execFile(exe, ["models"], { timeout: 30e3 }, (err, out) => {
    if (err) return (agyAt = 0);
    const list = String(out)
      .split("\n")
      .map((l) => l.split("\t"))
      .filter(([id, label]) => /^[a-z0-9][a-z0-9.-]+$/.test(id || "") && label)
      .map(([id, label]) => ({ id, label: label.trim(), levels: [] }));
    if (!list.length) return;
    agyModels = list;
    try {
      fs.writeFileSync(agyCache, JSON.stringify(list));
    } catch {}
  });
}
function models() {
  refreshAntigravity();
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
  return { codex, claude, antigravity: agyModels, shell: [] };
}
module.exports = { models };
