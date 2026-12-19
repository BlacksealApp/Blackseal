const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const { launch } = require("../core/providers.cjs");

test("a bearer token from the environment is never written into the Claude launch file", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-prov-"));
  process.env.BS_TEST_BEARER = "super-secret-value";
  t.after(() => {
    delete process.env.BS_TEST_BEARER;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "mcp.json");
  const servers = [
    {
      name: "remote",
      config: { url: "https://example.com/mcp", bearer_token_env_var: "BS_TEST_BEARER" },
    },
  ];
  launch("claude", servers, ["remote"], { command: "demo" }, "", file);
  const text = fs.readFileSync(file, "utf8");
  assert.ok(!text.includes("super-secret-value"));
  assert.equal(
    JSON.parse(text).mcpServers.remote.headers.Authorization,
    "Bearer ${BS_TEST_BEARER}",
  );
});
