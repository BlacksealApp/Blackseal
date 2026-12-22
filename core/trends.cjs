const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os"),
  crypto = require("node:crypto"),
  { linesOf } = require("./wire.cjs"),
  { ask } = require("./native.cjs");

const HOUR = 3600000,
  DAY = 24 * HOUR,
  QUARTER = HOUR / 4;
const PROVIDERS = ["claude", "codex", "gemini"];
const MAX_ROWS = 20000;

function dirs(env = process.env, home = os.homedir(), extra = {}) {
  const gemini = [path.join(home, ".gemini", "tmp")];
  if (extra.geminiUsage) gemini.unshift(extra.geminiUsage);
  return {
    claude: path.join(
      env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
      "projects",
    ),
    codex: path.join(env.CODEX_HOME || path.join(home, ".codex"), "sessions"),
    gemini,
  };
}
function list(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch {
    return [];
  }
}
function logs(root, since, depth = 4) {
  if (!root) return [];
  if (Array.isArray(root)) return root.flatMap((r) => logs(r, since, depth));
  const out = [];
  try {
    const st = fs.statSync(root);
    if (st.isFile()) {
      if (root.endsWith(".jsonl") && st.mtimeMs >= since) out.push(root);
      return out;
    }
  } catch {
    return out;
  }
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
const count = (n) => (typeof n === "number" ? n : 0);
function tokens(provider, d, seen) {
  if (provider === "claude") {
    const m = d.message,
      u = m?.usage;
    if (d.type !== "assistant" || !u || !m.id || seen.has(m.id)) return null;
    seen.add(m.id);
    return (
      count(u.input_tokens) +
      count(u.cache_read_input_tokens) +
      count(u.cache_creation_input_tokens) +
      count(u.output_tokens)
    );
  }
  if (provider === "gemini") {
    const id = d.id || null;
    if (id && seen.has(id)) return null;
    let total = 0;
    if (d.type === "gemini" && d.tokens && typeof d.tokens === "object")
      total =
        (Number(d.tokens.input) || 0) +
        (Number(d.tokens.output) || 0) +
        (Number(d.tokens.thoughts) || 0);
    else if (d.provider === "gemini" || d.kind === "gemini_usage")
      total = (Number(d.input) || 0) + (Number(d.output) || 0);
    else return null;
    if (!total) return null;
    if (id) seen.add(id);
    return total;
  }
  const p = d.payload;
  if (d.type !== "event_msg" || p?.type !== "token_count") return null;
  const u = p.info?.last_token_usage,
    total = p.info?.total_token_usage?.total_tokens;
  if (!u || (total != null && total === seen.last)) return null;
  seen.last = total;
  return count(u.input_tokens) + count(u.output_tokens);
}
function cachedTokens(provider, d) {
  if (provider === "claude") return count(d.message.usage.cache_read_input_tokens);
  if (provider === "gemini") return Number(d.tokens?.cached ?? d.cached) || 0;
  return count(d.payload.info.last_token_usage.cached_input_tokens);
}
function parseGeminiLimits(payload, now = Date.now()) {
  const groups = payload?.command?.data?.groups;
  if (!Array.isArray(groups) || !groups.length) return null;
  const group =
    groups.find((g) => /gemini/i.test(String(g?.name || ""))) || groups[0];
  const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
  const pick = (match, minutes) => {
    const b = buckets.find((x) => match(x));
    if (!b) return null;
    const rem = Number(b.remaining_fraction);
    if (!Number.isFinite(rem)) return null;
    const clamped = Math.max(0, Math.min(1, rem));
    let reset =
      typeof b.reset_time === "string"
        ? Date.parse(b.reset_time) / 1000
        : Number(b.reset_time);
    const hasReset = Number.isFinite(reset);
    const fresh = hasReset && reset * 1000 < now;
    return {
      window_minutes: minutes,
      used_percent: fresh ? 0 : Math.round((1 - clamped) * 1000) / 10,
      resets_at: hasReset && !fresh ? reset : null,
    };
  };
  const primary = pick(
    (b) => b?.window === "5h" || /5h/i.test(String(b?.id || "")),
    300,
  );
  const secondary = pick(
    (b) =>
      b?.window === "weekly" ||
      b?.window === "7d" ||
      /week/i.test(String(b?.id || "")),
    10080,
  );
  return primary || secondary ? { primary, secondary, at: now } : null;
}
async function readLogs({ start, end, ...dir }) {
  const match = {
    claude: (line) => line.includes('"usage"'),
    codex: (line) => line.includes('"token_count"'),
    gemini: (line) => line.includes('"timestamp"'),
  };
  const totals = {};
  for (const provider of PROVIDERS) {
    const seen = provider === "codex" ? {} : new Set(),
      quarters = new Map();
    for (const file of logs(dir[provider], start)) {
      delete seen.last;
      try {
        for await (const line of linesOf(fs.createReadStream(file))) {
          if (!match[provider](line)) continue;
          let d;
          try {
            d = JSON.parse(line);
          } catch {
            continue;
          }
          const t = Date.parse(d?.timestamp);
          if (!Number.isFinite(t)) continue;
          const k = tokens(provider, d, seen);
          if (!k || t < start || t > end) continue;
          const u = provider === "claude" ? d.message.usage : {},
            quarter = Math.floor(t / QUARTER);
          if (!quarters.has(quarter)) quarters.set(quarter, [0, 0, 0, 0, 0, 0]);
          const sums = quarters.get(quarter);
          [
            k,
            Math.min(k, cachedTokens(provider, d)),
            u.input_tokens,
            u.cache_creation_input_tokens,
            u.cache_read_input_tokens,
            u.output_tokens,
          ].forEach((part, i) => (sums[i] += count(part)));
        }
      } catch {}
    }
    totals[provider] = [...quarters];
  }
  return totals;
}
async function scan({ days = 28, now = Date.now(), dir = dirs(), program = null, cache } = {}) {
  const today = new Date(now),
    start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1)).getTime(),
    request = { start, end: now, ...dir },
    zeros = () => new Array(days * 24).fill(0),
    each = () => ({ claude: zeros(), codex: zeros(), gemini: zeros() }),
    hours = each(),
    reread = each(),
    claudeUsage = { input: zeros(), writes: zeros(), reads: zeros(), output: zeros() };
  const totals =
    (program &&
      (await ask(program, "usage", { ...request, cache }).catch((error) => {
        console.error("The Rust usage scan failed, so the JavaScript one is running: " + error.message);
      }))) ||
    (await readLogs(request));
  for (const provider of PROVIDERS)
    for (const [quarter, [total, again, input, writes, reads, output]] of totals[provider]) {
      const at = new Date(quarter * QUARTER),
        day = Math.round((new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime() - start) / DAY),
        index = day * 24 + at.getHours();
      if (index < 0 || index >= days * 24) continue;
      hours[provider][index] += total;
      reread[provider][index] += again;
      if (provider !== "claude") continue;
      claudeUsage.input[index] += input;
      claudeUsage.writes[index] += writes;
      claudeUsage.reads[index] += reads;
      claudeUsage.output[index] += output;
    }
  return { start, days, hours, claudeUsage, reread };
}

function limitLog(file, { keepDays = 14 } = {}) {
  let rows = [];
  try {
    rows = JSON.parse(fs.readFileSync(file, "utf8"));
    rows = Array.isArray(rows) ? rows.filter((r) => r && typeof r === "object") : [];
  } catch {}
  let dirty = false;
  function record(stats, now = Date.now()) {
    for (const provider of PROVIDERS) {
      const l = stats?.[provider]?.limits;
      for (const w of [l?.primary, l?.secondary]) {
        const used = Number(w?.used_percent),
          window = Number(w?.window_minutes);
        if (!Number.isFinite(used) || !window) continue;
        const last = rows.findLast(
          (r) => r.provider === provider && r.window === window,
        );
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
    if (rows.length > MAX_ROWS) {
      rows = rows.slice(-MAX_ROWS);
      dirty = true;
    }
  }
  function save() {
    if (!dirty) return;
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
    dirty = false;
  }
  return { record, save, rows: () => rows };
}

function summarize(trend, samples = [], stats, now = Date.now()) {
  const heatmap = [],
    daily = [],
    labels = [];
  for (let d = 0; d < trend.days; d++) {
    const row = [];
    for (let h = 0; h < 24; h++) {
      const i = d * 24 + h;
      row.push(
        (trend.hours.claude?.[i] || 0) +
          (trend.hours.codex?.[i] || 0) +
          (trend.hours.gemini?.[i] || 0),
      );
    }
    heatmap.push(row);
    daily.push(row.reduce((a, b) => a + b, 0));
    const first = new Date(trend.start);
    const t = new Date(first.getFullYear(), first.getMonth(), first.getDate() + d, 12);
    labels.push(
      [t.getFullYear(), t.getMonth() + 1, t.getDate()]
        .map((n) => String(n).padStart(2, "0"))
        .join("-"),
    );
  }
  const limits = [];
  for (const provider of PROVIDERS) {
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

module.exports = { scan, limitLog, summarize, dirs, tokens, parseGeminiLimits };
