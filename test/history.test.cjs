const { test } = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const history = require("../core/history.cjs");

function fixture(context) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bs-hist-")),
    cwd = "/work/Org",
    d = {
      claude: path.join(home, ".claude"),
      codex: path.join(home, ".codex"),
    };
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cdir = path.join(d.claude, "projects", history.slug(cwd));
  fs.mkdirSync(cdir, { recursive: true });
  const at = "2026-12-12T08:00:00.000Z";
  fs.writeFileSync(
    path.join(cdir, "aaaaaaaa-1111-2222-3333-444444444444.jsonl"),
    [
      { type: "user", timestamp: at, message: { content: "Share the roster" } },
      {
        type: "user",
        isMeta: true,
        timestamp: at,
        message: { content: "meta" },
      },
      {
        type: "user",
        timestamp: at,
        message: { content: "<local-command-stdout>x</local-command-stdout>" },
      },
      {
        type: "assistant",
        timestamp: at,
        message: {
          id: "m1",
          content: [{ type: "thinking", thinking: "hidden" }],
        },
      },
      {
        type: "assistant",
        timestamp: at,
        message: { id: "m1", content: [{ type: "text", text: "| Atlas |" }] },
      },
      {
        type: "assistant",
        timestamp: at,
        message: { id: "m1", content: [{ type: "tool_use", name: "x" }] },
      },
      {
        type: "user",
        timestamp: at,
        message: { content: [{ type: "tool_result", content: "secret" }] },
      },
      { type: "ai-title", aiTitle: "Roster" },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n"),
  );
  const t = new Date(),
    xdir = path.join(
      d.codex,
      "sessions",
      String(t.getFullYear()),
      String(t.getMonth() + 1).padStart(2, "0"),
      String(t.getDate()).padStart(2, "0"),
    );
  fs.mkdirSync(xdir, { recursive: true });
  const msg = (role, text, phase) => ({
    type: "response_item",
    timestamp: at,
    payload: {
      type: "message",
      role,
      phase,
      content: [{ type: role === "user" ? "input_text" : "output_text", text }],
    },
  });
  fs.writeFileSync(
    path.join(
      xdir,
      "rollout-2026-12-12T02-35-06-01a26964-3b8b-72e3-930b-47fb02a8bade.jsonl",
    ),
    [
      {
        type: "session_meta",
        payload: { id: "01a26964-3b8b-72e3-930b-47fb02a8bade", cwd },
      },
      msg("user", "<environment_context>x</environment_context>"),
      msg("developer", "rules"),
      ...Array.from({ length: 50 }, (_, i) =>
        msg(i % 2 ? "assistant" : "user", "line " + (i + 1)),
      ),
    ]
      .map((x) => JSON.stringify(x))
      .join("\n"),
  );
  fs.writeFileSync(
    path.join(
      xdir,
      "rollout-2026-12-12T02-36-06-01a26964-3b8b-72e3-930b-47fb02a8bad0.jsonl",
    ),
    JSON.stringify({
      type: "session_meta",
      payload: { id: "other", cwd: "/elsewhere" },
    }),
  );
  const state = {
    cwd,
    organization: cwd,
    projects: [],
    panes: [
      { id: "p0", name: "Vesper", cwd: "" },
      { id: "p1", name: "Orion", cwd: "" },
    ],
  };
  return { d, state };
}

test("lists only sessions in Blackseal folders", (t) => {
  const { d, state } = fixture(t);
  const out = history.list(state, new Map(), "p0", d);
  assert.equal(out.length, 2);
  const claude = out.find((c) => c.provider === "claude");
  assert.equal(claude.title, "Roster");
  assert.equal(claude.messages, 2);
});

test("reads user and assistant text only, with ranges and speaker names", (t) => {
  const { d, state } = fixture(t);
  state.sessions = {
    "aaaaaaaa-1111-2222-3333-444444444444": { agent: "Vesper", agentId: "p0" },
  };
  const r = history.read(
    state,
    new Map(),
    "p1",
    { id: "aaaaaaaa-1111-2222-3333-444444444444" },
    d,
  );
  assert.deepEqual(
    r.messages.map((m) => [m.speaker, m.text]),
    [
      ["user", "Share the roster"],
      ["Vesper", "| Atlas |"],
    ],
  );
  assert.ok(
    !JSON.stringify(r).includes("secret") &&
      !JSON.stringify(r).includes("hidden"),
  );
  const x = history.read(
    state,
    new Map(),
    "p1",
    { id: "01a26964-3b8b-72e3-930b-47fb02a8bade" },
    d,
  );
  assert.equal(x.total, 50);
  assert.equal(x.from, 11);
  assert.equal(x.messages.length, 40);
  const y = history.read(
    state,
    new Map(),
    "p1",
    { id: "01a26964-3b8b-72e3-930b-47fb02a8bade", from: 2, to: 3 },
    d,
  );
  assert.deepEqual(
    y.messages.map((m) => [m.n, m.speaker, m.text]),
    [
      [2, "unknown", "line 2"],
      [3, "user", "line 3"],
    ],
  );
  assert.throws(() =>
    history.read(
      state,
      new Map(),
      "p1",
      { id: "01a26964-3b8b-72e3-930b-47fb02a8bad0" },
      d,
    ),
  );
  assert.throws(() => history.read(state, new Map(), "p1", { id: "../etc" }, d));
});

test("search returns short matches and a default read keeps only messages and final answers", (t) => {
  const { d, state } = fixture(t);
  const id = "01a26964-3b8b-72e3-930b-47fb02a8bade";
  const found = history.search(state, new Map(), "p1", { query: "LINE 7" }, d);
  assert.ok(found.matches.length >= 1 && found.matches.length <= 3);
  assert.ok(found.matches.every((m) => m.id === id && /line/.test(m.snippet)));
  assert.equal(history.search(state, new Map(), "p1", { query: "line nowhere" }, d).matches.length, 0);
  assert.equal(history.search(state, new Map(), "p1", { query: "secret" }, d).matches.length, 0);
  assert.throws(() => history.search(state, new Map(), "p1", { query: "  " }, d), /words/);
  const full = history.read(state, new Map(), "p1", { id, from: 1, to: 50 }, d);
  const brief = history.read(state, new Map(), "p1", { id }, d);
  assert.equal(full.messages.length, 50);
  assert.ok(brief.messages.every((m) => !m.note));
  assert.equal(brief.to, 50);
});

test("history filters refresh same-length edits and cannot grant access", t => {
  const { d, state } = fixture(t);
  d.indexDir = path.join(d.claude, "index");
  const find = query => history.search(state, new Map(), "p1", { query }, d).matches;
  assert.ok(find("Share the roster").length);
  const disk = path.join(d.indexDir, fs.readdirSync(d.indexDir)[0]);
  assert.doesNotMatch(fs.readFileSync(disk, "utf8"), /roster|Share|jsonl/);
  const file = path.join(d.claude, "projects", history.slug("/work/Org"), "aaaaaaaa-1111-2222-3333-444444444444.jsonl");
  const time = fs.statSync(file).mtime;
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Share the roster", "Print the roster"));
  fs.utimesSync(file, time, time);
  assert.ok(find("Print the roster").length);
  assert.equal(find("Share the roster").length, 0);
  fs.unlinkSync(file);
  assert.equal(find("Print the roster").length, 0);
});

test("semantic search ranks rephrased decisions and respects filters and live sessions", t => {
  const { d, state } = fixture(t);
  const id = "aaaaaaaa-1111-2222-3333-444444444444";
  const file = path.join(d.claude, "projects", history.slug(state.cwd), id + ".jsonl");
  fs.writeFileSync(file, ["We agreed to keep transcripts offline.", "Keep transcripts.", "motor vehicle"].map(content => JSON.stringify({ type: "user", message: { content } })).join("\n"));
  d.indexDir = path.join(d.claude, "index");
  const query = "What storage decision did we make about local chats?";
  const find = (args, jobs = new Map()) => history.search(state, jobs, "p1", { query, semantic: true, ...args }, d, { automobile: ["vehicle"] }).matches;
  assert.equal(find({ semantic: false }).length, 0);
  assert.match(find({})[0].snippet, /agreed/);
  assert.equal(find({ agent: "Nobody" }).length, 0);
  assert.equal(find({}, new Map([["p1", { provider: "claude", session: { conversation: id } }]])).length, 0);
  assert.equal(find({ query: "automobile" })[0].snippet, "motor vehicle");
});
