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
