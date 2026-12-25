const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const names = require("../core/names.cjs");

function withCodexConfig(t, toml) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-names-"));
  const saved = process.env.CODEX_HOME;
  const claude = process.env.CLAUDE_CONFIG_DIR;
  process.env.CODEX_HOME = dir;
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, "none");
  t.after(() => {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
    if (claude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = claude;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, "config.toml"), toml);
}

test("Codex defaults read single-quoted strings and ignore keys inside tables", (t) => {
  withCodexConfig(
    t,
    "model = 'gpt-6.3-astra'\nmodel_reasoning_effort = 'high'\n[profiles.x]\nmodel = \"other\"\n",
  );
  const d = names.defaults();
  assert.equal(d.codex.model, "gpt-6.3-astra");
  assert.equal(d.codex.effort, "high");
});

test("a Codex config that is not valid TOML gives no defaults instead of throwing", (t) => {
  withCodexConfig(t, "model = = =\n");
  assert.deepEqual(names.defaults().codex, {});
});

test("an Antigravity agent with no model is named Gemini, not Shell", () => {
  assert.equal(names.modelWord("", "antigravity"), "Gemini");
  assert.equal(names.modelWord("", "shell"), "Shell");
});

test("labels use resolved settings without leaking harness defaults into endpoints", () => {
  const panes = [
    { provider: "claude" },
    { provider: "claude", endpoint: { kind: "local" } },
    { provider: "codex", endpoint: { kind: "openrouter" }, model: "maker/tiny" },
    { provider: "antigravity", model: "gemini-4-neon-high" },
    { provider: "antigravity", model: "gemini-helium-high" },
    { provider: "antigravity", model: "gemini-helium-xhigh" },
    { provider: "antigravity", model: "gemini-helium-low" },
    { provider: "antigravity", model: "gemini-pro-orchestrator-neon" },
    { provider: "command", command: "/bin/example -q" },
    { provider: "shell" },
  ];
  const runs = names.effective(panes, { claude: { model: "claude-opus", effort: "high" } });
  assert.deepEqual(panes.map((p, i) => names.label(p, runs[i])), ["Opus H", "Local", "tiny", "Neon H", "Helium H", "Helium XH", "Helium L", "Orchestrator Neon", "Example", "Shell"]);
});
