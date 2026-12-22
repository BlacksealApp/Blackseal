const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const replay = require("../core/replay.cjs");
const { slug } = require("../core/history.cjs");

const T = (s) => "2026-12-12T10:00:" + String(s).padStart(2, "0") + ".000Z";
const ms = (s) => Date.parse(T(s));

test("a Claude transcript comes back with messages, thinking, tools, checklists, turns and times", () => {
  const { events, usage, model } = replay.claudeEvents(
    [
      {
        type: "user",
        timestamp: T(0),
        message: { content: "<command-name>/clear</command-name>" },
      },
      {
        type: "user",
        timestamp: T(1),
        message: { content: "Fix the updater" },
      },
      {
        type: "assistant",
        timestamp: T(5),
        message: {
          id: "m1",
          model: "claude-opus-5-5",
          content: [{ type: "thinking", thinking: "Look at lsappinfo" }],
        },
      },
      {
        type: "assistant",
        timestamp: T(6),
        message: {
          id: "m1",
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "Edit",
              input: { file_path: "/r/a.js", old_string: "a", new_string: "b" },
            },
          ],
        },
      },
      {
        type: "user",
        timestamp: T(7),
        toolUseResult: { structuredPatch: [{ lines: ["-a", "+b", "+c"] }] },
        message: {
          content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
        },
      },
      {
        type: "assistant",
        timestamp: T(8),
        message: {
          id: "m2",
          content: [
            {
              type: "tool_use",
              id: "t2",
              name: "TodoWrite",
              input: { todos: [{ content: "Test", status: "completed" }] },
            },
          ],
        },
      },
      {
        type: "assistant",
        isSidechain: true,
        timestamp: T(9),
        message: { id: "x", content: [{ type: "text", text: "subagent" }] },
      },
      {
        type: "assistant",
        timestamp: T(10),
        message: {
          id: "m3",
          content: [{ type: "text", text: "Fixed." }],
          usage: { input_tokens: 5, cache_read_input_tokens: 995 },
        },
      },
      {
        type: "user",
        timestamp: T(20),
        message: {
          content: [{ type: "text", text: "[Request interrupted by user]" }],
        },
      },
      { type: "user", timestamp: T(30), message: { content: "Thanks" } },
    ],
    { cwd: "/r", model: "opus[1m]" },
  );
  const kinds = events.map((e) => e.kind);
  assert.deepEqual(kinds, [
    "user",
    "think",
    "tool",
    "tool",
    "tool",
    "todos",
    "text",
    "note",
    "turn",
    "user",
    "turn",
  ]);
  assert.deepEqual(events[0], {
    kind: "user",
    value: { text: "Fix the updater" },
    at: ms(1),
  });
  assert.equal(events[1].value.text, "Look at lsappinfo");
  assert.equal(events[1].value.ms, 4000);
  const done = events
    .filter((e) => e.kind === "tool" && e.value.id === "t1")
    .at(-1).value;
  assert.deepEqual(
    [done.status, done.diff.plus, done.diff.minus],
    ["done", 2, 1],
  );
  assert.deepEqual(events[5].value, [{ text: "Test", status: "completed" }]);
  assert.equal(events[6].at, ms(10));
  assert.deepEqual(events[8], {
    kind: "turn",
    value: { ms: 19000 },
    at: ms(20),
  });
  assert.ok(events.every((e) => e.at));
  assert.deepEqual(usage, { request: { id: "m3", uncached: 5, cached: 995, output: undefined }, used: 1000, fresh: 5, window: 1000000 });
  assert.equal(model, "claude-opus-5-5");
});

test("a Codex rollout comes back with commands, patches, reasoning, plans and turn times", () => {
  const ev = (s, payload) => ({ type: "event_msg", timestamp: T(s), payload });
  const item = (s, it) => ev(s, { type: "item_completed", item: it });
  const { events, usage, model } = replay.codexEvents(
    [
      { type: "session_meta", timestamp: T(0), payload: { cwd: "/r" } },
      ev(0, {
        type: "thread_settings_applied",
        thread_settings: { model: "gpt-6.3-astra" },
      }),
      ev(1, { type: "task_started" }),
      item(1, {
        type: "UserMessage",
        content: [
          {
            type: "text",
            text: "<environment_context>x</environment_context>",
          },
        ],
      }),
      item(2, {
        type: "UserMessage",
        content: [{ type: "text", text: "Run the tests" }],
      }),
      item(4, {
        type: "Reasoning",
        id: "r1",
        summary_text: ["**Plan**"],
        raw_content: [],
      }),
      {
        type: "response_item",
        timestamp: T(5),
        payload: {
          type: "function_call",
          name: "update_plan",
          arguments: JSON.stringify({
            plan: [{ step: "Run tests", status: "in_progress" }],
          }),
        },
      },
      item(6, {
        type: "CommandExecution",
        id: "c1",
        command: ["/bin/zsh", "-lc", "npm test"],
        parsed_cmd: [{ type: "unknown", cmd: "npm test" }],
        aggregated_output: "ok\n",
        exit_code: 0,
        status: "completed",
      }),
      item(7, {
        type: "CommandExecution",
        id: "c2",
        command: ["/bin/zsh", "-lc", "cat a.js"],
        parsed_cmd: [
          { type: "read", cmd: "cat a.js", name: "a.js", path: "/r/a.js" },
        ],
        aggregated_output: "x",
        exit_code: 0,
        status: "completed",
      }),
      item(8, {
        type: "FileChange",
        id: "f1",
        status: "completed",
        changes: { "/r/b.js": { type: "add", content: "one\ntwo\n" } },
      }),
      item(9, {
        type: "AgentMessage",
        id: "a1",
        content: [{ type: "Text", text: "All green." }],
        phase: "final_answer",
      }),
      ev(9, {
        type: "token_count",
        info: {
          last_token_usage: { total_tokens: 4200 },
          model_context_window: 475000,
        },
      }),
      ev(9, { type: "token_count", info: { last_token_usage: { total_tokens: 4250 } } }),
      ev(10, { type: "task_complete", duration_ms: 9000 }),
      item(20, {
        type: "UserMessage",
        content: [{ type: "text", text: "Stop" }],
      }),
      ev(21, { type: "turn_aborted", duration_ms: 1000 }),
    ],
    { cwd: "/r" },
  );
  assert.deepEqual(
    events.map((e) => e.kind),
    [
      "user",
      "think",
      "todos",
      "tool",
      "tool",
      "tool",
      "text",
      "turn",
      "user",
      "note",
      "turn",
    ],
  );
  assert.deepEqual(
    [events[1].value.text, events[1].value.ms],
    ["**Plan**", 2000],
  );
  const tools = events.filter((e) => e.kind === "tool").map((e) => e.value);
  assert.deepEqual(
    tools.map((t) => [t.name, t.label]),
    [
      ["Bash", "npm test"],
      ["Read", "a.js"],
      ["Write", "b.js"],
    ],
  );
  assert.equal(tools[2].diff.plus, 2);
  assert.deepEqual(events[7], { kind: "turn", value: { ms: 9000 }, at: ms(9) });
  assert.deepEqual(usage, { used: 4250, window: 475000 });
  assert.equal(model, "gpt-6.3-astra");
});

test("long sessions keep their last turns and say so", () => {
  const many = [];
  for (let n = 0; n < 50; n++)
    many.push(
      { kind: "user", value: { text: "q" + n }, at: n },
      { kind: "turn", value: { ms: 1 }, at: n },
    );
  const kept = replay.trim(many);
  assert.equal(kept.filter((e) => e.kind === "user").length, 40);
  assert.equal(kept[0].kind, "note");
  assert.equal(kept[1].value.text, "q10");
});

test("an agent gets back its own session, never another agent's", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bs-replay-"));
  try {
    const cwd = "/work/brain";
    const dir = path.join(home, ".claude", "projects", slug(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const write = (id, text, age) => {
      const f = path.join(dir, id + ".jsonl");
      fs.writeFileSync(
        f,
        JSON.stringify({
          type: "user",
          timestamp: T(1),
          message: { content: text },
        }) + "\n",
      );
      const t = new Date(Date.now() - age * 1000);
      fs.utimesSync(f, t, t);
    };
    const mine = "11111111-1111-1111-1111-111111111111",
      theirs = "22222222-2222-2222-2222-222222222222",
      stray = "33333333-3333-3333-3333-333333333333";
    write(mine, "my work", 30);
    write(theirs, "their work", 10);
    write(stray, "unknown work", 20);
    const d = {
      claude: path.join(home, ".claude"),
      codex: path.join(home, ".codex"),
    };
    const state = {
      cwd,
      organization: "/work/org",
      focusProject: true,
      panes: [
        { id: "p0", provider: "claude", cwd: "" },
        { id: "p1", provider: "claude", cwd: "" },
        { id: "p2", provider: "codex", cwd: "" },
      ],
      sessions: { [mine]: { agentId: "p0" }, [theirs]: { agentId: "p1" } },
    };
    const load = (agent, extra = {}) =>
      replay.find({
        state: { ...state, ...extra },
        jobs: new Map(),
        agent,
        provider: "claude",
        cwd,
        d,
      });
    const ids = (list) => list.map((c) => c.id);
    assert.deepEqual(ids(load("p0")), [mine]);
    assert.deepEqual(ids(load("p1")), [theirs]);
    assert.deepEqual(load("p0", { sessions: {} }), []);
    assert.equal(
      replay.find({
        state: { cwd, panes: [{ id: "p0", provider: "claude", cwd: "" }], sessions: {} },
        jobs: new Map(),
        agent: "p0",
        provider: "claude",
        cwd,
        d,
      })[0].id,
      theirs,
    );
    assert.equal(
      load("p0", { lastSessionById: { p0: { id: stray, provider: "claude" } } })[0].id,
      stray,
    );
    assert.equal(replay.load({ session: mine, provider: "claude", cwd }, d).events[0].value.text, "my work");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("an agent's saved chats come back in order, without ones whose session is gone", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bs-threads-"));
  try {
    const cwd = "/work/brain";
    const dir = path.join(home, ".claude", "projects", slug(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const write = (id, text) =>
      fs.writeFileSync(
        path.join(dir, id + ".jsonl"),
        JSON.stringify({
          type: "user",
          timestamp: T(1),
          message: { content: text },
        }) + "\n",
      );
    const a = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      b = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      gone = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    write(a, "first chat");
    write(b, "second chat");
    const d = {
      claude: path.join(home, ".claude"),
      codex: path.join(home, ".codex"),
    };
    const got = [b, null, gone, a, b]
      .filter((session, n, all) => session && all.indexOf(session) === n)
      .map((session) => ({ id: session, ...replay.load({ session, provider: "claude", cwd }, d) }))
      .filter((t) => t.events);
    assert.deepEqual(
      got.map((t) => t.id),
      [b, a],
    );
    assert.equal(got[0].events[0].value.text, "second chat");
    assert.equal(got[1].events[0].value.text, "first chat");
    assert.ok(got[0].updated > 0);
    assert.equal(replay.load({ session: a, provider: "codex", cwd }, d), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
