// Usage trends for the dither charts. Reads only timestamps and token counts
// from local Claude Code / Codex logs (lines without usage data are skipped
// before parsing), and keeps a small log of rate-limit samples over time.
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os"),
  readline = require("node:readline");

const HOUR = 3600000,
  DAY = 24 * HOUR;

function dirs(env = process.env, home = os.homedir()) {
  return {
    claude: path.join(
      env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
      "projects",
    ),
    codex: path.join(env.CODEX_HOME || path.join(home, ".codex"), "sessions"),
  };
}
function list(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true });
  } catch {
    return [];
  }
}
// Every .jsonl under root (one or more levels deep) modified after `since`.
function logs(root, since, depth = 4) {
  const out = [];
  for (const e of list(root)) {
    const p = path.join(root, e.name);
    if (e.isDirectory() && depth > 0) out.push(...logs(p, since, depth - 1));
    else if (e.isFile() && e.name.endsWith(".jsonl"))
      try {
        if (fs.statSync(p).mtimeMs >= since) out.push(p);
      } catch {}
  }
  return out;
}
// Token count of one log line, or null. Same rules as ledger.cjs.
function tokens(provider, d, seen) {
  if (provider === "claude") {
    const m = d.message,
      u = m?.usage;
    if (d.type !== "assistant" || !u || !m.id || seen.has(m.id)) return null;
    seen.add(m.id);
    return (
      (u.input_tokens || 0) +
      (u.cache_read_input_tokens || 0) +
      (u.cache_creation_input_tokens || 0) +
      (u.output_tokens || 0)
    );
  }
  const p = d.payload;
  if (d.type !== "event_msg" || p?.type !== "token_count") return null;
  const u = p.info?.last_token_usage,
    total = p.info?.total_token_usage?.total_tokens;
  if (!u || (total != null && total === seen.last)) return null;
  seen.last = total;
  return (u.input_tokens || 0) + (u.output_tokens || 0);
}
// Hourly token totals per provider for the last `days` days (local time),
// as { start, hours: { claude: number[], codex: number[] } }.
async function scan({ days = 28, now = Date.now(), dir = dirs() } = {}) {
  const startDay = new Date(now);
  startDay.setHours(0, 0, 0, 0);
  const start = startDay.getTime() - (days - 1) * DAY,
    n = days * 24,
    hours = { claude: new Array(n).fill(0), codex: new Array(n).fill(0) },
    claudeIds = new Set();
  const needle = { claude: '"usage"', codex: '"token_count"' };
  for (const provider of ["claude", "codex"])
    for (const file of logs(dir[provider], start)) {
      const seen = provider === "claude" ? claudeIds : {};
      const rl = readline.createInterface({
        input: fs.createReadStream(file, { encoding: "utf8" }),
        crlfDelay: Infinity,
      });
      try {
        for await (const line of rl) {
          if (!line.includes(needle[provider])) continue;
          let d;
          try {
            d = JSON.parse(line);
          } catch {
            continue;
          }
          const t = Date.parse(d.timestamp);
          if (!Number.isFinite(t) || t < start || t > now) continue;
          const k = tokens(provider, d, seen);
          if (k) hours[provider][Math.floor((t - start) / HOUR)] += k;
        }
      } catch {}
    }
  return { start, days, hours };
}

// Rate-limit samples: [{ t, provider, window, used }] kept for `keepDays`.
function limitLog(file, { keepDays = 14 } = {}) {
  let rows = [];
  try {
    rows = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(rows)) rows = [];
  } catch {}
  let dirty = false;
  function record(stats, now = Date.now()) {
    for (const provider of ["claude", "codex"]) {
      const l = stats?.[provider]?.limits;
      for (const w of [l?.primary, l?.secondary]) {
        const used = Number(w?.used_percent),
          window = Number(w?.window_minutes);
        if (!Number.isFinite(used) || !window) continue;
        const last = rows.findLast(
          (r) => r.provider === provider && r.window === window,
        );
        // Skip unchanged readings unless 15 minutes have passed.
        if (last && last.used === used && now - last.t < 15 * 60000) continue;
        rows.push({ t: now, provider, window, used, resets: w.resets_at ?? null });
        dirty = true;
      }
    }
    const cut = now - keepDays * DAY;
    if (rows.length && rows[0].t < cut) {
      rows = rows.filter((r) => r.t >= cut);
      dirty = true;
    }
  }
  function save() {
    if (!dirty) return;
    fs.writeFileSync(file + ".tmp", JSON.stringify(rows), { mode: 0o600 });
    fs.renameSync(file + ".tmp", file);
    dirty = false;
  }
  return { record, save, rows: () => rows };
}

// Shapes data for ui/dither.js.
// heatmap: rows = days (oldest first), cols = 24 hours, values = tokens.
// daily: tokens per day. limits: per provider+window series and % left now.
function summarize(trend, samples = [], stats, now = Date.now()) {
  const heatmap = [],
    daily = [],
    labels = [];
  for (let d = 0; d < trend.days; d++) {
    const row = [];
    for (let h = 0; h < 24; h++) {
      const i = d * 24 + h;
      row.push(trend.hours.claude[i] + trend.hours.codex[i]);
    }
    heatmap.push(row);
    daily.push(row.reduce((a, b) => a + b, 0));
    const t = new Date(trend.start + d * DAY + 12 * HOUR);
    labels.push(
      [t.getFullYear(), t.getMonth() + 1, t.getDate()]
        .map((n) => String(n).padStart(2, "0"))
        .join("-"),
    );
  }
  const limits = [];
  for (const provider of ["claude", "codex"]) {
    const l = stats?.[provider]?.limits;
    for (const w of [l?.primary, l?.secondary]) {
      if (!w) continue;
      const window = w.window_minutes;
      const series = samples
        .filter((r) => r.provider === provider && r.window === window)
        .map((r) => [r.t, r.used]);
      limits.push({
        provider,
        window,
        label: window >= 1440 ? Math.round(window / 1440) + "-day" : window / 60 + "h",
        used: Number(w.used_percent) || 0,
        left: Math.max(0, 100 - (Number(w.used_percent) || 0)),
        resets: w.resets_at ?? null,
        series,
      });
    }
  }
  return { start: trend.start, heatmap, daily, labels, limits, at: now };
}

module.exports = { scan, limitLog, summarize, dirs, tokens };
