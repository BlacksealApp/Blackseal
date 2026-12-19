const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto"),
  { execFile } = require("node:child_process");
const trends = require("./trends.cjs"),
  openrouterApi = require("./openrouter.cjs"),
  { meter } = require("./ledger.cjs"),
  { writeAtomic, readJson } = require("./store.cjs");

const TICK_MS = 4500;
const GEMINI_EVERY_MS = 180000;
const GEMINI_MIN_MS = 120000;
const OPENROUTER_FRESH_MS = 60000;
const SCAN_FRESH_MS = 300000;
const TREND_DAYS = 28;
const SPEND_DAYS = 35;

const dayKey = (t = new Date()) =>
  [t.getFullYear(), t.getMonth() + 1, t.getDate()].map((n) => String(n).padStart(2, "0")).join("-");

function claudeWindow(w, minutes, now) {
  if (!w) return null;
  const used = Number(w.used_percentage ?? w.utilization ?? w.used_percent);
  if (!Number.isFinite(used)) return null;
  const reset = typeof w.resets_at === "string" ? Date.parse(w.resets_at) / 1000 : w.resets_at;
  const passed = Number.isFinite(reset) && reset * 1000 < now;
  return {
    window_minutes: minutes,
    used_percent: passed ? 0 : Math.round(used),
    resets_at: Number.isFinite(reset) && !passed ? reset : null,
  };
}
function geminiWindow(w, now) {
  const used = Number(w?.used_percent);
  if (!w || !Number.isFinite(used)) return null;
  const reset = Number(w.resets_at),
    known = Number.isFinite(reset) && reset > 0,
    passed = known && reset * 1000 < now;
  return {
    window_minutes: Number(w.window_minutes),
    used_percent: passed ? 0 : used,
    resets_at: known && !passed ? reset : null,
  };
}

module.exports = function usage(desk) {
  const { state, data, env, emit, save } = desk;
  const files = {
    claude: desk.files.claudeLimits,
    gemini: path.join(data, "gemini-limits.json"),
    geminiUsage: path.join(data, "gemini-usage.jsonl"),
    openrouter: path.join(data, "openrouter-budget.json"),
  };
  const limitsLog = trends.limitLog(path.join(data, "limit-history.json"));
  let stats = null,
    sent = "",
    geminiRun = null,
    geminiAt = 0,
    orRun = null,
    orStatus = null,
    scan = null,
    scannedAt = 0;

  function claudeLimits(info) {
    const windows = { ...info.unifiedWindows };
    if (info.rateLimitType) windows[info.rateLimitType] ??= info;
    const saved = { ...readJson(files.claude)?.rate_limits };
    let changed = false;
    for (const name of ["five_hour", "seven_day"]) {
      const w = windows[name];
      const used = w?.status === "rejected" ? 100 : Math.round(Number(w?.utilization) * 100);
      if (!w || !Number.isFinite(used)) continue;
      saved[name] = { used_percentage: used, resets_at: w.resetsAt ?? null };
      changed = true;
    }
    if (changed) writeAtomic(files.claude, JSON.stringify({ at: Date.now(), rate_limits: saved }));
  }
  function readClaude(now = Date.now()) {
    const saved = readJson(files.claude);
    const primary = claudeWindow(saved?.rate_limits?.five_hour, 300, now),
      secondary = claudeWindow(saved?.rate_limits?.seven_day, 10080, now);
    return primary || secondary ? { primary, secondary, at: saved.at } : null;
  }
  function readGemini(now = Date.now()) {
    const saved = readJson(files.gemini);
    const primary = geminiWindow(saved?.primary, now),
      secondary = geminiWindow(saved?.secondary, now);
    return primary || secondary ? { primary, secondary, at: saved.at || now } : null;
  }
  function recordGemini(u) {
    const input = Number(u?.input) || 0,
      output = Number(u?.output) || 0;
    if (!input && !output) return;
    fs.appendFile(
      files.geminiUsage,
      JSON.stringify({
        timestamp: new Date().toISOString(),
        kind: "gemini_usage",
        provider: "gemini",
        id: u.id || crypto.randomUUID(),
        input,
        cached: Math.min(Number(u.cached) || 0, input),
        output,
      }) + "\n",
      { mode: 0o600 },
      () => {},
    );
  }
  function refreshGemini(force = false) {
    const exe = env.binary("agy");
    if (!exe) return Promise.resolve(null);
    if (geminiRun) return geminiRun;
    if (!force && Date.now() - geminiAt < GEMINI_MIN_MS) return Promise.resolve(readGemini());
    geminiAt = Date.now();
    geminiRun = new Promise((resolve) => {
      execFile(
        exe,
        ["usage", "--json"],
        { env: env.cli(), timeout: 20000, maxBuffer: 1024 * 1024 },
        (error, out) => {
          geminiRun = null;
          let parsed = null;
          try {
            parsed = error ? null : trends.parseGeminiLimits(JSON.parse(String(out)));
            if (parsed) writeAtomic(files.gemini, JSON.stringify(parsed));
          } catch {}
          if (error) geminiAt = 0;
          resolve(parsed);
        },
      );
    });
    return geminiRun;
  }

  async function openrouter(force = false) {
    const budget = state.openrouterBudget || null,
      sealed = state.keys?.openrouter;
    if (!sealed) return { configured: false, budget, status: null, summary: null, error: null };
    let key;
    try {
      key = desk.secrets.open(sealed, "your OpenRouter key");
    } catch (e) {
      return { configured: true, budget, status: null, summary: null, error: e.message };
    }
    orStatus ??= readJson(files.openrouter) || null;
    let error = null;
    if (force || !orStatus || Date.now() - orStatus.at > OPENROUTER_FRESH_MS) {
      orRun ??= openrouterApi
        .fetchStatus(key)
        .then((status) => {
          orStatus = status;
          writeAtomic(files.openrouter, JSON.stringify(status));
        })
        .finally(() => (orRun = null));
      await orRun.catch((e) => (error = e.message));
    }
    return {
      configured: true,
      budget,
      status: orStatus,
      summary: orStatus ? openrouterApi.summarize(orStatus, budget) : null,
      error,
    };
  }
  function forgetOpenrouter() {
    orStatus = null;
    fs.rmSync(files.openrouter, { force: true });
  }

  function spend(p, u) {
    if (!u.fresh && !u.cost) return;
    state.spend ??= {};
    const today = (state.spend[dayKey()] ??= {}),
      mine = (today[p.id] ??= { fresh: 0, calls: 0, cost: 0 });
    mine.fresh += u.fresh || 0;
    if (u.fresh !== undefined && !u.repeat) mine.calls++;
    const oldest = dayKey(new Date(Date.now() - SPEND_DAYS * 86400000));
    for (const day of Object.keys(state.spend)) if (day < oldest) delete state.spend[day];
    save();
  }

  const limitsOf = (p) => {
    if (p.endpoint) return null;
    if (p.provider === "claude") return readClaude();
    if (p.provider === "antigravity") return readGemini();
    return p.provider === "codex" ? stats?.codex?.limits : null;
  };
  const planUsed = (p) => Number(limitsOf(p)?.primary?.used_percent) || 0;
  function planResets(p) {
    const reset = Number(limitsOf(p)?.primary?.resets_at);
    return reset ? reset * 1000 + 60000 : Date.now() + 15 * 60000;
  }
  function overBudget(p) {
    if (p.endpoint?.kind !== "openrouter") return false;
    orStatus ??= readJson(files.openrouter) || null;
    return !!orStatus && openrouterApi.summarize(orStatus, state.openrouterBudget || null).over;
  }

  async function trend() {
    const pending = refreshGemini();
    if (!readGemini())
      await Promise.race([pending, new Promise((r) => setTimeout(r, 4000))]);
    if (!scan || Date.now() - scannedAt > SCAN_FRESH_MS) {
      scannedAt = Date.now();
      scan = trends
        .scan({
          days: TREND_DAYS,
          dir: trends.dirs(process.env, env.home, { geminiUsage: files.geminiUsage }),
        })
        .catch((error) => {
          scan = null;
          throw error;
        });
    }
    const result = await scan;
    return {
      ...trends.summarize(result, limitsLog.rows(), stats),
      hours: result.hours,
      days: result.days,
    };
  }

  const ledger = meter(
    () => {},
    (v) => {
      const claude = readClaude(),
        gemini = readGemini();
      if (claude) v.claude.limits = claude;
      if (gemini) v.gemini.limits = gemini;
      stats = v;
      limitsLog.record(v);
      try {
        limitsLog.save();
      } catch {}
      const text = JSON.stringify(v);
      if (text === sent) return;
      sent = text;
      emit("usage", v);
    },
    { geminiFile: files.geminiUsage },
  );
  const timers = [];
  return {
    claudeLimits,
    recordGemini,
    refreshGemini,
    openrouter,
    forgetOpenrouter,
    spend,
    planUsed,
    claudeFull: () => readClaude()?.primary?.used_percent >= 100,
    planResets,
    overBudget,
    trend,
    stats: () => stats,
    begin() {
      ledger.tick();
      refreshGemini(true);
      timers.push(setInterval(() => ledger.tick(), TICK_MS));
      timers.push(setInterval(() => refreshGemini(), GEMINI_EVERY_MS));
    },
    stop: () => timers.forEach(clearInterval),
  };
};
