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

test("configured Claude directory scopes discovery and model options", (t) => {
  const dir = require("./fakes.cjs").fakeHome(t);
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, "override");
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR);
  fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"), JSON.stringify({
    mcpServers: { configured: { command: "demo" } },
    additionalModelOptionsCache: [{ value: "synthetic" }],
  }));
  assert.ok(require("../core/providers.cjs").discover().some(s => s.name === "configured"));
  assert.ok(require("../core/models.cjs").models().claude.some(m => m.id === "synthetic"));
});

test("a damaged MCP config costs only its damaged servers", (t) => {
  const dir = require("./fakes.cjs").fakeHome(t);
  process.env.CLAUDE_CONFIG_DIR = process.env.CODEX_HOME = dir;
  const file = path.join(dir, ".claude.json");
  const found = (text) => {
    fs.writeFileSync(file, text);
    return require("../core/providers.cjs").discover().filter(s => s.provider === "claude").map(s => s.name);
  };
  assert.deepEqual(found("null"), []);
  assert.deepEqual(found('{"mcpServers":{"a":null,"b":{"command":"demo"},"c":3}}'), ["b"]);
});
