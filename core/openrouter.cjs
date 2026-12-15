// OpenRouter budget and spend tracker. Queries OpenRouter's /api/v1/key and
// optional /api/v1/credits endpoints from the main process using the saved key
// (never exposing the key to the renderer), and combines live spend with an
// optional user-configured USD budget cap.
const PERIODS = ["daily", "weekly", "monthly", "total"];
const PERIOD_LABELS = {
  daily: "Daily budget",
  weekly: "Weekly budget",
  monthly: "Monthly budget",
  total: "Total budget",
};

const num = (x) => {
  const n = Number(x);
  return Number.isFinite(n) ? n : 0;
};
const numOrNull = (x) => {
  if (x === null || x === undefined || x === "") return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};

function validBudget(input) {
  if (!input || typeof input !== "object") return { amount: null, period: "monthly" };
  const period = PERIODS.includes(input.period) ? input.period : "monthly";
  if (input.amount === null || input.amount === undefined || String(input.amount).trim() === "")
    return { amount: null, period };
  const n = Number(input.amount);
  if (!Number.isFinite(n) || n <= 0 || n > 1000000)
    throw Error("Enter a budget between $0.01 and $1,000,000, or leave blank.");
  return { amount: Math.round(n * 100) / 100, period };
}

async function fetchStatus(apiKey, fetchFn = globalThis.fetch) {
  if (!apiKey || typeof apiKey !== "string")
    throw Error("Add an OpenRouter API key first.");
  const headers = { Authorization: "Bearer " + apiKey };
  const get = async (url) => {
    const res = await fetchFn(url, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {}
    return { ok: res.ok, status: res.status, body };
  };

  const [keyRes, creditsRes] = await Promise.all([
    get("https://openrouter.ai/api/v1/key"),
    get("https://openrouter.ai/api/v1/credits").catch(() => null),
  ]);

  if (!keyRes.ok) {
    if (keyRes.status === 401 || keyRes.status === 403)
      throw Error("OpenRouter rejected this API key.");
    throw Error(
      keyRes.body?.error?.message ||
        "OpenRouter returned HTTP " + keyRes.status + ".",
    );
  }
  const d = keyRes.body?.data || keyRes.body;
  if (!d || typeof d !== "object")
    throw Error("Unexpected reply from OpenRouter.");

  let credits = null;
  const c = creditsRes?.ok ? creditsRes.body?.data || creditsRes.body : null;
  if (c && Number.isFinite(Number(c.total_credits))) {
    const total = num(c.total_credits),
      used = num(c.total_usage);
    credits = { total, used, remaining: total - used };
  }

  return {
    at: Date.now(),
    label: typeof d.label === "string" && d.label.trim() ? d.label.trim() : null,
    isFreeTier: !!d.is_free_tier,
    limit: numOrNull(d.limit),
    limitRemaining: numOrNull(d.limit_remaining),
    limitReset: typeof d.limit_reset === "string" && d.limit_reset ? d.limit_reset : null,
    usage: num(d.usage),
    usageDaily: num(d.usage_daily),
    usageWeekly: num(d.usage_weekly),
    usageMonthly: num(d.usage_monthly),
    credits,
  };
}

function summarize(status, budget = null) {
  if (!status || typeof status !== "object") return null;
  const amount = numOrNull(budget?.amount);
  const period = PERIODS.includes(budget?.period) ? budget.period : "monthly";
  const spendFor = (p) =>
    p === "daily"
      ? num(status.usageDaily)
      : p === "weekly"
        ? num(status.usageWeekly)
        : p === "monthly"
          ? num(status.usageMonthly)
          : num(status.usage);

  let cap = null,
    spent = 0,
    remaining = null,
    source = "none",
    label = "Monthly spend";

  if (amount != null && amount > 0) {
    cap = amount;
    spent = spendFor(period);
    remaining = cap - spent;
    source = "custom";
    label = PERIOD_LABELS[period];
  } else if (status.limit != null && status.limit > 0) {
    cap = status.limit;
    remaining =
      status.limitRemaining != null
        ? status.limitRemaining
        : cap - num(status.usage);
    spent = Math.max(0, cap - remaining);
    source = "key";
    label = status.limitReset ? "Key limit · " + status.limitReset : "Key limit";
  } else if (status.credits && status.credits.total > 0) {
    cap = status.credits.total;
    spent = status.credits.used;
    remaining = status.credits.remaining;
    source = "credits";
    label = "Account credits";
  } else {
    spent = num(status.usageMonthly);
    source = "none";
    label = "Monthly spend";
  }

  const pctUsed =
    cap != null && cap > 0
      ? Math.round(Math.max(0, Math.min(100, (spent / cap) * 100)) * 10) / 10
      : null;
  const pctLeft =
    cap != null && cap > 0
      ? Math.round(Math.max(0, Math.min(100, (remaining / cap) * 100)) * 10) / 10
      : null;
  const over = cap != null && remaining < 0;
  const low = cap != null && (over || pctLeft <= 20);

  return {
    cap,
    spent,
    remaining,
    pctUsed,
    pctLeft,
    over,
    low,
    source,
    label,
  };
}

module.exports = { PERIODS, validBudget, fetchStatus, summarize };
