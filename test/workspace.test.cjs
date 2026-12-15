const { test } = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process");
const { meter } = require("../core/ledger.cjs"),
  { launch, valid } = require("../core/providers.cjs");
test("counts cached input once and deduplicates repeated provider receipts", () => {
  const m = meter(
      () => {},
      () => {},
    ),
    at = new Date().toISOString(),
    cursor = {};
  const codex = {
    timestamp: at,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: {
          input_tokens: 500,
          cached_input_tokens: 400,
          output_tokens: 55,
        },
        total_token_usage: { total_tokens: 555 },
      },
    },
  };
  const claude = {
    timestamp: at,
    type: "assistant",
    message: {
      id: "one",
      usage: {
        input_tokens: 35,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 600,
        output_tokens: 17,
      },
    },
  };
  const gemini = {
    timestamp: at,
    kind: "gemini_usage",
    provider: "gemini",
    id: "agy:conv:1",
    input: 800,
    cached: 600,
    output: 90,
  };
  for (let i = 0; i < 2; i++) {
    m.ingest("codex", codex, cursor);
    m.ingest("claude", claude, {});
    m.ingest("gemini", gemini, {});
  }
  assert.deepEqual(m.stats.codex, {
    calls: 1,
    input: 500,
    cached: 400,
    output: 55,
  });
  assert.deepEqual(m.stats.claude, {
    calls: 1,
    input: 735,
    cached: 600,
    output: 17,
  });
  assert.deepEqual(m.stats.gemini, {
    calls: 1,
    input: 800,
    cached: 600,
    output: 90,
  });
});
test("per-pane selections produce a strict private Claude config and Codex overrides", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seal-test-")),
    f = path.join(dir, "mcp.json");
  const list = ["one", "two"].map((name) => ({
      name,
      config: { command: "echo", args: ["a b"] },
    })),
    bridge = { command: "demo" };
  launch("claude", list, ["one"], bridge, "", f);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(f)).mcpServers), [
    "blackseal",
    "one",
  ]);
  const args = launch("codex", list, ["two"], bridge, "", f).args;
  assert.ok(args.some((x) => x.startsWith("mcp_servers.two=")));
  assert.ok(!args.some((x) => x.startsWith("mcp_servers.one=")));
  assert.throws(() => valid({ url: "http://example.com" }));
  fs.rmSync(dir, { recursive: true });
});
test("stdio companion exposes team messaging, delivery and direct accessibility", () => {
  const list = (env) =>
    JSON.parse(
      cp.execFileSync(process.execPath, ["core/bridge.cjs"], {
        input: '{"id":1,"jsonrpc":"2.0","method":"tools/list"}\n',
        env: { ...process.env, BLACKSEAL_TICKET: "", ...env },
      }),
    ).result.tools;
  // Outside Blackseal (no launch ticket) the bridge offers nothing.
  assert.deepEqual(list({}), []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seal-test-")),
    ticket = path.join(dir, "ticket.json");
  fs.writeFileSync(ticket, JSON.stringify({ socket: path.join(dir, "none.sock") }));
  const tools = list({ BLACKSEAL_TICKET: ticket });
  fs.rmSync(dir, { recursive: true });
  assert.deepEqual(
    tools.map((t) => t.name),
    ["team", "conversations", "brain", "deliver", "desktop"],
  );
  assert.deepEqual(tools[4].inputSchema.properties.action.enum, [
    "apps",
    "inspect",
    "press",
    "set",
  ]);
});

test("agents exchange messages across projects without starting recipients", () => {
  const { team } = require("../core/team.cjs");
  const state = {
    cwd: "/org",
    panes: [
      { name: "Builder", cwd: "/project-a" },
      { name: "Designer", cwd: "/project-b" },
    ],
    mail: [],
  };
  const jobs = new Map([[0, { cwd: "/project-a" }]]);
  const notify = () => {};
  // Agents know themselves and each other by name; numbers still work as a shortcut.
  assert.equal(team(state, jobs, 0, { action: "list" }, notify).you, "Builder");
  assert.equal(
    team(state, jobs, 1, { action: "send", to: "builder", message: "Ready?", wake: false }, notify).to,
    "Builder",
  );
  state.mail = [];
  assert.equal(
    team(
      state,
      jobs,
      0,
      { action: "send", to: 2, message: "Review the button specification." },
      notify,
    ).queued,
    true,
  );
  assert.equal(jobs.has(1), false);
  assert.equal(team(state, jobs, 0, { action: "inbox" }, notify).length, 0);
  const inbox = team(state, jobs, 1, { action: "inbox" }, notify);
  assert.equal(inbox[0].from, "Builder");
  assert.equal(inbox[0].project, "/project-a");
  assert.equal(inbox[0].body, "Review the button specification.");
  assert.throws(() =>
    team(state, jobs, 0, { action: "send", to: 9, message: "bad" }, notify),
  );
});
