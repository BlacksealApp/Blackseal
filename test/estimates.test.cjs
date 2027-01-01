const test = require("node:test");
const assert = require("node:assert/strict");

test("range totals align sparse days and include only priced requests", async () => {
  const { estimate, estimatedPrice } = await import("../ui/js/estimates.js");
  const day = { usd: 2, tokens: 300, priced: 2, missing: 0, inferred: 0 };
  const missing = { ...day, usd: 0, priced: 0, missing: 1 };
  assert.equal(estimatedPrice(estimate(3, 1, [day])), "—");
  assert.equal(estimatedPrice(estimate(3, 1, [day, day, missing])), "Unpriced");
  assert.equal(estimatedPrice(estimate(3, 2, [day, day, missing], [day, day])), "$4.00 partial");
  assert.equal(estimatedPrice(estimate(3, 3, [day, day], undefined, [day])), "$6.00");
  assert.equal(estimatedPrice({ ...day, usd: 0.0001 }), "<$0.01");
});

test("model rows follow the selected providers and dates without adding agent totals", async () => {
  const { estimate, modelCosts } = await import("../ui/js/estimates.js");
  const charge = { input: 1, reads: 2, writes: 0, output: 1, usd: 4, priced: 1, missing: 0, inferred: 0, tokens: 100 };
  const missing = { ...charge, input: 0, reads: 0, output: 0, usd: 0, priced: 0, missing: 1 };
  const costs = { models: { claude: { old: [charge], current: [charge, charge] }, gemini: { "": [missing, missing] } } };
  const rows = modelCosts(costs, 2, 1, ["claude", "gemini"]);
  assert.deepEqual(rows.map(row => row.model), ["current", "Unknown model"]);
  assert.equal(rows[1].missing, 1);
  assert.equal(rows[0].usd, 4);
  assert.equal(estimate(2, 2, ...Object.values(costs.models.claude)).reads, 6);
  assert.equal(modelCosts(costs, 2, 1, ["claude"]).length, 1);
});
