const { readJson, writeAtomic } = require("./store.cjs");

function resetSeconds(w) {
  const raw = w?.resets_at ?? w?.resetsAt;
  const value = typeof raw === "string" && !Number.isFinite(Number(raw)) ? Date.parse(raw) / 1000 : Number(raw);
  const seconds = value >= 1e12 ? value / 1000 : value;
  return seconds > 0 && Number.isFinite(new Date(seconds * 1000).getTime()) ? seconds : null;
}

function saveLimits(file, updates, now = Date.now()) {
  const prior = readJson(file)?.rate_limits;
  const saved = { ...prior, ...updates };
  for (const name of ["five_hour", "seven_day"]) {
    const update = updates[name];
    if (!update || typeof update !== "object") continue;
    const previous = resetSeconds(prior?.[name]);
    const reset = resetSeconds(update);
    if (!reset && previous * 1000 > now)
      saved[name] = { ...update, resets_at: previous };
    if (reset && update.used_percentage == null && update.used_percent == null && update.utilization == null) {
      const last = claudeWindow(prior?.[name], 0, now);
      if (last) saved[name] = { ...update, used_percentage: last.used_percent };
    }
  }
  writeAtomic(file, JSON.stringify({ at: now, rate_limits: saved }));
}

function claudeWindow(w, minutes, now) {
  if (!w) return null;
  const used = Number(w.used_percentage ?? w.utilization ?? w.used_percent);
  if (!Number.isFinite(used)) return null;
  const reset = resetSeconds(w);
  const passed = reset !== null && reset * 1000 <= now;
  return {
    window_minutes: minutes,
    used_percent: passed ? 0 : Math.round(used),
    resets_at: passed ? null : reset,
    last_reset_at: passed ? reset : null,
  };
}

module.exports = { claudeWindow, resetSeconds, saveLimits };
