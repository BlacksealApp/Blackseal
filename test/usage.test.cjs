const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const usage = require("../core/usage.cjs");
const trends = require("../core/trends.cjs");

test("an agent's total matches the whole-computer total for the same requests", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bs-usage-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = {};
  const { spend } = usage({
    state, data: home, env: { home, binary: () => null, cli: () => ({}) }, emit() {}, save() {},
    files: { claudeLimits: path.join(home, "limits.json") },
  });
  const agent = { id: "kepler", provider: "claude" };
  const request = (id, output) => ({ id, uncached: 500, cached: 20000, output });
  spend(agent, { request: request("m1", 1), fresh: 4 });
  spend(agent, { request: request("m1", 400), fresh: 399, repeat: true });
  spend(agent, { request: request("m2", 100), fresh: 103 });
  spend(agent, { cost: 0.2 });
  const mine = Object.values(state.spend)[0].kepler;
  assert.equal(mine.total, 20900 + 20600);
  assert.equal(mine.calls, 2);
  const dir = path.join(home, "claude", "p");
  fs.mkdirSync(dir, { recursive: true });
  const line = (id, output) => JSON.stringify({ type: "assistant", timestamp: new Date(Date.now() - 1000).toISOString(), message: { id, usage: { input_tokens: 3, cache_creation_input_tokens: 497, cache_read_input_tokens: 20000, output_tokens: output } } });
  fs.writeFileSync(path.join(dir, "s.jsonl"), line("m1", 400) + "\n" + line("m2", 100) + "\n");
  const { hours, reread } = await trends.scan({ dir: { claude: path.join(home, "claude") } });
  const sum = (list) => list.reduce((a, b) => a + b, 0);
  assert.equal(sum(hours.claude), mine.total);
  assert.equal(sum(reread.claude), 40000);
});
