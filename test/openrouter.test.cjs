const { test } = require("node:test"),
  assert = require("node:assert/strict");
const openrouter = require("../core/openrouter.cjs");

test("validBudget normalizes valid caps and rejects invalid values", () => {
  assert.deepEqual(openrouter.validBudget({ amount: "25.5", period: "weekly" }), {
    amount: 25.5,
    period: "weekly",
  });
  assert.deepEqual(openrouter.validBudget({ amount: "", period: "daily" }), {
    amount: null,
    period: "daily",
  });
  assert.deepEqual(openrouter.validBudget({ amount: 10, period: "bogus" }), {
    amount: 10,
    period: "monthly",
  });
  assert.throws(() => openrouter.validBudget({ amount: 0, period: "monthly" }));
  assert.throws(() => openrouter.validBudget({ amount: -5, period: "monthly" }));
  assert.throws(() => openrouter.validBudget({ amount: "abc", period: "monthly" }));
  assert.throws(() => openrouter.validBudget({ amount: true }));
  assert.throws(() => openrouter.validBudget({ amount: [7] }));
});

test("fetchStatus reads OpenRouter /key and optional /credits", async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, auth: opts.headers.Authorization });
    if (url.endsWith("/key")) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data: {
              label: "Blackseal",
              limit: 50,
              limit_remaining: 37.5,
              limit_reset: "monthly",
              usage: 12.5,
              usage_daily: 1.25,
              usage_weekly: 4.5,
              usage_monthly: 12.5,
              is_free_tier: false,
            },
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ data: { total_credits: 100, total_usage: 40 } }),
    };
  };
  const st = await openrouter.fetchStatus("sk-or-test", fakeFetch);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].auth, "Bearer sk-or-test");
  assert.equal(st.label, "Blackseal");
  assert.equal(st.limit, 50);
  assert.equal(st.limitRemaining, 37.5);
  assert.equal(st.usageDaily, 1.25);
  assert.equal(st.usageWeekly, 4.5);
  assert.equal(st.usageMonthly, 12.5);
  assert.deepEqual(st.credits, { total: 100, used: 40, remaining: 60 });
});

test("fetchStatus tolerates 403 on /credits and rejects 401 on /key", async () => {
  const noCredits = async (url) => {
    if (url.endsWith("/key")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: { usage: 3, usage_monthly: 2 } }),
      };
    }
    return { ok: false, status: 403, text: async () => "{}" };
  };
  const st = await openrouter.fetchStatus("sk-or-test", noCredits);
  assert.equal(st.credits, null);
  assert.equal(st.usageMonthly, 2);

  const rejected = async () => ({ ok: false, status: 401, text: async () => "{}" });
  await assert.rejects(() => openrouter.fetchStatus("bad", rejected), /rejected/i);
});

test("summarize tracks custom budget, key limit, account credits and over-budget", () => {
  const base = {
    limit: 50,
    limitRemaining: 35,
    limitReset: "monthly",
    usage: 15,
    usageDaily: 2,
    usageWeekly: 9,
    usageMonthly: 15,
    credits: { total: 100, used: 20, remaining: 80 },
  };
  const custom = openrouter.summarize(base, { amount: 20, period: "monthly" });
  assert.equal(custom.source, "custom");
  assert.equal(custom.cap, 20);
  assert.equal(custom.spent, 15);
  assert.equal(custom.remaining, 5);
  assert.equal(custom.pctLeft, 25);
  assert.equal(custom.low, false);
  assert.equal(custom.over, false);

  const over = openrouter.summarize(base, { amount: 10, period: "monthly" });
  assert.equal(over.over, true);
  assert.equal(over.low, true);
  assert.equal(over.remaining, -5);
  assert.equal(over.pctLeft, 0);

  const keyLim = openrouter.summarize(base, null);
  assert.equal(keyLim.source, "key");
  assert.equal(keyLim.cap, 50);
  assert.equal(keyLim.remaining, 35);
  assert.equal(keyLim.pctLeft, 70);

  const cred = openrouter.summarize({ ...base, limit: null, limitRemaining: null }, null);
  assert.equal(cred.source, "credits");
  assert.equal(cred.remaining, 80);
  assert.equal(cred.pctLeft, 80);

  const open = openrouter.summarize(
    { ...base, limit: null, limitRemaining: null, credits: null },
    null,
  );
  assert.equal(open.source, "none");
  assert.equal(open.cap, null);
  assert.equal(open.spent, 15);
});

test("budgets under a cent are rejected instead of rounding to no cap", () => {
  assert.throws(() => openrouter.validBudget({ amount: 0.001 }), /\$0\.01/);
  assert.equal(openrouter.validBudget({ amount: 0.01 }).amount, 0.01);
});

test("null or blank credits are not reported as a zero balance", async () => {
  for (const total of [null, "", false]) {
    const fakeFetch = async (url) => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify(
          url.endsWith("/key")
            ? { data: { usage: 1 } }
            : { data: { total_credits: total, total_usage: 0 } },
        ),
    });
    assert.equal((await openrouter.fetchStatus("k", fakeFetch)).credits, null);
  }
});

test("spending the whole budget counts as over", () => {
  const s = openrouter.summarize({ usageMonthly: 10 }, { amount: 10, period: "monthly" });
  assert.equal(s.remaining, 0);
  assert.equal(s.over, true);
});
