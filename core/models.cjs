const fs = require("node:fs"),
  cp = require("node:child_process"),
  crypto = require("node:crypto"),
  path = require("node:path"),
  home = require("node:os").homedir();
function load(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}
const LEVELS = ["low", "medium", "high", "xhigh", "max"];
const LEVEL_SUFFIX = /-(low|medium|high|xhigh|max)$/;

function withLevels(list) {
  const families = new Map();
  for (const m of list) {
    const level = m.id.match(LEVEL_SUFFIX)?.[1];
    if (!level) continue;
    const base = m.id.replace(LEVEL_SUFFIX, "");
    if (!families.has(base)) families.set(base, new Set());
    families.get(base).add(level);
  }
  return list.map((m) => {
    const base = m.id.replace(LEVEL_SUFFIX, "");
    const found = families.get(base);
    return {
      ...m,
      levels: found && found.size > 1 && LEVEL_SUFFIX.test(m.id) ? LEVELS.filter((l) => found.has(l)) : [],
    };
  });
}

const agyCache = path.join(home, ".gemini/config/blackseal-models.json");
const cached = load(agyCache);
let agyModels = Array.isArray(cached) ? withLevels(cached) : [],
  agyAt = 0;

function findAgy() {
  const dirs = [
    path.join(home, ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(process.env.PATH || "").split(path.delimiter).filter(Boolean),
  ];
  return dirs.map((d) => path.join(d, "agy")).find((f) => fs.existsSync(f));
}

function saveCache(list) {
  const tmp = `${agyCache}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(agyCache), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(list), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, agyCache);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
  }
}

function refreshAntigravity(changed) {
  const exe = findAgy();
  if (!exe || Date.now() - agyAt < 10 * 60e3) return;
  agyAt = Date.now();
  cp.execFile(exe, ["models"], { timeout: 30e3 }, (err, out) => {
    if (err) return (agyAt = 0);
    const list = String(out)
      .split("\n")
      .map((l) => l.split("\t"))
      .filter(([id, label]) => /^[a-z0-9][a-z0-9.-]+$/.test(id || "") && label)
      .map(([id, label]) => ({ id, label: label.trim() }));
    if (!list.length) return (agyAt = 0);
    agyModels = withLevels(list);
    saveCache(list);
    changed?.();
  });
}
function models(changed) {
  refreshAntigravity(changed);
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
    load(require("./env.cjs").claudeConfig(home)).additionalModelOptionsCache || [];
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
module.exports = { models, withLevels };
