const test = require("node:test"),
  assert = require("node:assert/strict");
const chat = require("../core/chat.cjs");
const names = require("../core/names.cjs");
const { PassThrough } = require("node:stream"),
  { EventEmitter } = require("node:events");

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill() {
      this.killed = true;
    },
  });
  const written = [];
  child.stdin.on("data", (d) =>
    String(d)
      .split("\n")
      .filter(Boolean)
      .forEach((l) => written.push(JSON.parse(l))),
  );
  child.feed = (...events) =>
    child.stdout.write(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  child.written = written;
  return child;
}
const tick = () => new Promise((r) => setImmediate(r));

test("claude args stream both ways, route permission prompts to the host and resume by id", () => {
  const args = chat.claudeArgs(["--model", "opus"], {
    session: "8ae26f2e-0ff4-410f-9e75-6697f6ffdec0",
    fast: true,
  });
  for (const flag of [
    "--input-format",
    "--include-partial-messages",
    "--replay-user-messages",
    "--permission-prompts",
  ])
    assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--permission-prompts") + 1], "host");
  assert.equal(args.at(-1), "8ae26f2e-0ff4-410f-9e75-6697f6ffdec0");
  assert.ok(args.includes(JSON.stringify({ fastMode: true })));
});

test("claude stream becomes thinking, streamed text, tool rows with diffs, todos and usage", () => {
  const got = [];
  const parse = chat.claudeParser({
    cwd: "/repo",
    model: "opus[1m]",
    emit: (k, v) => got.push([k, v]),
  });
  parse({
    type: "system",
    subtype: "init",
    session_id: "4ba19a6f-719b-486e-941b-f2e517e5d5c1",
    model: "claude-opus-5-5",
  });
  parse({
    type: "stream_event",
    event: { type: "message_start", message: { id: "m1" } },
  });
  parse({
    type: "stream_event",
    event: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    },
  });
  parse({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: "x" },
    },
  });
  parse({
    type: "stream_event",
    event: { type: "content_block_stop", index: 0 },
  });
  parse({
    type: "assistant",
    message: {
      id: "m1",
      content: [{ type: "thinking", thinking: "", signature: "x" }],
    },
  });
  parse({
    type: "stream_event",
    event: {
      type: "content_block_start",
      index: 1,
      content_block: { type: "text", text: "" },
    },
  });
  parse({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "Hel" },
    },
  });
  parse({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "lo" },
    },
  });
  parse({
    type: "assistant",
    message: {
      id: "m1",
      content: [{ type: "text", text: "Hello" }],
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 90,
      },
    },
  });
  parse({
    type: "assistant",
    message: {
      id: "m2",
      content: [
        {
          type: "tool_use",
          id: "t1",
          name: "Edit",
          input: {
            file_path: "/repo/a.js",
            old_string: "a",
            new_string: "b\nc",
          },
        },
      ],
    },
  });
  parse({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "t1",
          content: "ok",
          is_error: false,
        },
      ],
    },
  });
  parse({
    type: "assistant",
    message: {
      id: "m3",
      content: [
        {
          type: "tool_use",
          id: "t2",
          name: "TodoWrite",
          input: {
            todos: [
              {
                content: "Write tests",
                activeForm: "Writing tests",
                status: "in_progress",
              },
            ],
          },
        },
      ],
    },
  });
  parse({
    type: "assistant",
    message: {
      id: "m4",
      content: [
        {
          type: "tool_use",
          id: "t3",
          name: "mcp__blackseal__deliver",
          input: { title: "Report" },
        },
      ],
    },
  });
  parse({
    type: "user",
    isReplay: true,
    message: { content: [{ type: "text", text: "also do X" }] },
  });
  parse({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Hello",
    total_cost_usd: 0.01,
  });
  const kinds = got.map(([k]) => k);
  assert.deepEqual(got[0], ["session", "4ba19a6f-719b-486e-941b-f2e517e5d5c1"]);
  assert.deepEqual(got[1], ["model", "claude-opus-5-5"]);
  const think = got.find(([k, v]) => k === "think" && v.done)[1];
  assert.equal(think.sealed, true);
  assert.equal(think.id, "m1:thinking:0");
  const texts = got.filter(([k]) => k === "text").map(([, v]) => v);
  assert.deepEqual(
    texts.map((t) => t.id),
    ["m1:text:0", "m1:text:0", "m1:text:0"],
  );
  assert.equal(texts.at(-1).text, "Hello");
  const edit = got
    .filter(([k, v]) => k === "tool" && v.id === "t1")
    .map(([, v]) => v);
  assert.equal(edit[0].label, "a.js");
  assert.deepEqual([edit[0].diff.plus, edit[0].diff.minus], [2, 1]);
  assert.equal(edit.at(-1).status, "done");
  assert.deepEqual(got.find(([k]) => k === "todos")[1], [
    { text: "Writing tests", status: "in_progress" },
  ]);
  assert.equal(
    got.find(([k, v]) => k === "tool" && v.id === "t3")[1].name,
    "blackseal.deliver",
  );
  assert.deepEqual(got.find(([k, v]) => k === "usage" && v.used)[1], {
    request: { id: "m1", uncached: 100, cached: 1000, output: undefined },
    used: 1100,
    fresh: 100,
    window: 1000000,
  });
  assert.deepEqual(got.find(([k]) => k === "landed")[1], { text: "also do X" });
  assert.deepEqual(got.at(-1), ["done", { stopped: false, error: null }]);
  assert.equal(kinds.filter((k) => k === "text").length, 3);
});

test("claude usage repeated across one message's content blocks counts once", () => {
  const got = [];
  const parse = chat.claudeParser({ cwd: "/repo", model: "opus", emit: (k, v) => got.push([k, v]) });
  const usage = { input_tokens: 40, output_tokens: 10, cache_read_input_tokens: 5000 };
  for (const content of [[{ type: "thinking", thinking: "hm" }], [{ type: "text", text: "ok" }], [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/repo/a" } }]])
    parse({ type: "assistant", message: { id: "msg_1", content, usage } });
  parse({ type: "assistant", message: { id: "msg_1", content: [], usage: { ...usage, output_tokens: 25 } } });
  parse({ type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: "done" }], usage } });
  const u = got.filter(([k]) => k === "usage").map(([, v]) => v);
  assert.equal(u.filter((x) => !x.repeat).length, 2, "two model calls");
  assert.equal(u.reduce((a, x) => a + x.fresh, 0), 50 + 15 + 50, "fresh tokens counted once, plus growth");
});

test("claude output counts the finished reply, not the count from when it began", () => {
  const got = [];
  const parse = chat.claudeParser({ cwd: "/repo", model: "opus", emit: (k, v) => got.push([k, v]) });
  const usage = { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 20000, cache_creation_input_tokens: 500 };
  parse({ type: "stream_event", event: { type: "message_start", message: { id: "m1" } } });
  parse({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "ok" }], usage } });
  parse({ type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 400 } } });
  const u = got.filter(([k]) => k === "usage").map(([, v]) => v);
  assert.equal(u.reduce((n, x) => n + x.fresh, 0), 903);
  assert.deepEqual(u.at(-1).request, { id: "m1", uncached: 503, cached: 20000, output: 400 });
  assert.equal(u.filter((x) => !x.repeat).length, 1);
});

test("claude interrupt ends the turn as stopped, not failed", () => {
  const got = [];
  const parse = chat.claudeParser({ emit: (k, v) => got.push([k, v]) });
  parse({ type: "result", subtype: "error_during_execution", is_error: true });
  assert.deepEqual(got.at(-1), ["done", { stopped: true, error: null }]);
});

test("claude session sends mid-turn messages into the running turn and keeps it open until they land", async () => {
  const child = fakeChild(),
    got = [];
  const s = chat.open(
    {
      provider: "claude",
      exe: "claude",
      args: [],
      cwd: "/repo",
      notify: (k, v) => got.push([k, v]),
    },
    () => child,
  );
  assert.deepEqual(s.send({ text: "first" }), { steered: false });
  assert.equal(s.busy, true);
  assert.deepEqual(s.send({ text: "second" }), { steered: true });
  await tick();
  assert.deepEqual(
    child.written.map((w) => w.message.content.at(-1).text),
    ["first", "second"],
  );
  child.feed(
    {
      type: "user",
      isReplay: true,
      message: { content: [{ type: "text", text: "first" }] },
    },
    { type: "result", subtype: "success", is_error: false, result: "a" },
  );
  await tick();
  assert.equal(s.busy, true);
  assert.equal(got.filter(([k]) => k === "done").length, 0);
  child.feed(
    {
      type: "user",
      isReplay: true,
      message: { content: [{ type: "text", text: "second" }] },
    },
    { type: "result", subtype: "success", is_error: false, result: "b" },
  );
  await tick();
  assert.equal(s.busy, false);
  assert.equal(got.filter(([k]) => k === "done").length, 1);
});

test("claude permission prompts are answered through the control protocol", async () => {
  const child = fakeChild(),
    got = [];
  const s = chat.open(
    {
      provider: "claude",
      exe: "claude",
      args: [],
      cwd: "/repo",
      notify: (k, v) => got.push([k, v]),
    },
    () => child,
  );
  s.send({ text: "go" });
  child.feed({
    type: "control_request",
    request_id: "r1",
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      input: { command: "rm -rf build" },
    },
  });
  await tick();
  assert.deepEqual(got.find(([k]) => k === "ask")[1], {
    id: "r1",
    tool: "Bash",
    label: "rm -rf build",
    detail: "",
  });
  s.answer("r1", false);
  s.interrupt();
  await tick();
  const [, answer, interrupt] = child.written;
  assert.deepEqual(answer.response, {
    subtype: "success",
    request_id: "r1",
    response: {
      behavior: "deny",
      message: "The user declined this in Blackseal.",
    },
  });
  assert.equal(interrupt.request.subtype, "interrupt");
  assert.deepEqual(got.at(-1), ["asked", { id: "r1" }]);
});

test("codex items map to the same rows: commands, reads, patches, MCP calls, reasoning", () => {
  const got = [];
  const ctx = {
    cwd: "/repo",
    emit: (k, v) => got.push([k, v]),
    started: new Map(),
  };
  chat.codexItem(
    {
      type: "commandExecution",
      id: "c1",
      command: "npm test",
      commandActions: [],
      status: "completed",
      aggregatedOutput: "ok\nfine\n",
      exitCode: 0,
    },
    "completed",
    ctx,
  );
  chat.codexItem(
    {
      type: "commandExecution",
      id: "c2",
      command: "cat x",
      commandActions: [{ type: "read", path: "/repo/core/a.js" }],
      status: "completed",
      aggregatedOutput: "",
      exitCode: 0,
    },
    "completed",
    ctx,
  );
  chat.codexItem(
    {
      type: "commandExecution",
      id: "c3",
      command: "false",
      commandActions: [],
      status: "failed",
      aggregatedOutput: "",
      exitCode: 1,
    },
    "completed",
    ctx,
  );
  chat.codexItem(
    {
      type: "fileChange",
      id: "f1",
      status: "completed",
      changes: [
        {
          path: "/repo/b.js",
          kind: { type: "update" },
          diff: "@@ -1 +1 @@\n-old\n+new\n+more",
        },
      ],
    },
    "completed",
    ctx,
  );
  chat.codexItem(
    {
      type: "mcpToolCall",
      id: "m1",
      server: "blackseal",
      tool: "deliver",
      arguments: { title: "Report" },
      status: "completed",
      result: { content: [{ type: "text", text: "Delivered" }] },
    },
    "completed",
    ctx,
  );
  chat.codexItem(
    {
      type: "reasoning",
      id: "r1",
      summary: ["**Plan** the change"],
      content: [],
    },
    "completed",
    ctx,
  );
  chat.codexItem(
    {
      type: "userMessage",
      id: "u1",
      content: [{ type: "text", text: "steer" }],
    },
    "started",
    ctx,
  );
  const tool = (id) => got.find(([k, v]) => k === "tool" && v.id === id)[1];
  assert.deepEqual(
    {
      name: tool("c1").name,
      label: tool("c1").label,
      lines: tool("c1").lines,
      status: tool("c1").status,
    },
    { name: "Bash", label: "npm test", lines: 2, status: "done" },
  );
  assert.deepEqual([tool("c2").name, tool("c2").label], ["Read", "core/a.js"]);
  assert.deepEqual([tool("c3").status, tool("c3").error], ["error", "exit 1"]);
  assert.deepEqual(
    [
      tool("f1").name,
      tool("f1").label,
      tool("f1").diff.plus,
      tool("f1").diff.minus,
    ],
    ["Edit", "b.js", 2, 1],
  );
  assert.deepEqual(
    [tool("m1").name, tool("m1").label, tool("m1").output],
    ["blackseal.deliver", "Report", "Delivered"],
  );
  assert.equal(got.find(([k]) => k === "think")[1].text, "**Plan** the change");
  assert.deepEqual(got.find(([k]) => k === "landed")[1], { text: "steer" });
});

test("codex launch overrides become thread config", () => {
  const { config, model } = chat.codexOverrides([
    "-c",
    'model_reasoning_effort="high"',
    "--model",
    "gpt-6.3-astra",
    "-c",
    "mcp_servers.zoho.enabled=false",
    "-c",
    'mcp_servers.blackseal={ command = "/x", args = ["/y"], enabled = true }',
  ]);
  assert.equal(model, "gpt-6.3-astra");
  assert.deepEqual(config, {
    model_reasoning_effort: "high",
    "mcp_servers.zoho.enabled": false,
    "mcp_servers.blackseal": { command: "/x", args: ["/y"], enabled: true },
  });
});

test("codex session starts a thread, steers the running turn and interrupts it", async () => {
  const child = fakeChild(),
    got = [];
  const s = chat.open(
    {
      provider: "codex",
      exe: "codex",
      args: ["--model", "gpt-6-luna"],
      cwd: "/repo",
      effort: "low",
      notify: (k, v) => got.push([k, v]),
    },
    () => child,
  );
  const reply = async (method, result) => {
    await tick();
    const req = child.written.find((w) => w.method === method && w.id != null);
    assert.ok(req, method);
    child.feed({ id: req.id, result });
    await tick();
    return req;
  };
  await reply("initialize", {});
  const start = await reply("thread/start", {
    thread: { id: "th1" },
    model: "gpt-6-luna",
  });
  assert.equal(start.params.model, "gpt-6-luna");
  assert.ok(got.some(([k, v]) => k === "session" && v === "th1"));
  s.send({ text: "run it" });
  const turn = await reply("turn/start", { turn: { id: "tu1" } });
  assert.equal(turn.params.effort, "low");
  assert.deepEqual(s.send({ text: "and then this" }), { steered: true });
  await tick();
  const steer = child.written.find((w) => w.method === "turn/steer");
  assert.deepEqual(
    [
      steer.params.threadId,
      steer.params.expectedTurnId,
      steer.params.input[0].text,
    ],
    ["th1", "tu1", "and then this"],
  );
  s.interrupt();
  await tick();
  assert.deepEqual(
    child.written.find((w) => w.method === "turn/interrupt").params,
    { threadId: "th1", turnId: "tu1" },
  );
  child.feed({
    method: "turn/completed",
    params: { threadId: "th1", turn: { id: "tu1", status: "interrupted" } },
  });
  await tick();
  assert.deepEqual(got.at(-1), ["done", { stopped: true, error: null }]);
  assert.equal(s.busy, false);
});

test("codex approval requests come back as prompts and answers", async () => {
  const child = fakeChild(),
    got = [];
  const s = chat.open(
    {
      provider: "codex",
      exe: "codex",
      args: [],
      cwd: "/repo",
      notify: (k, v) => got.push([k, v]),
    },
    () => child,
  );
  child.feed({
    id: 99,
    method: "item/commandExecution/requestApproval",
    params: {
      itemId: "c1",
      command: "rm -rf build",
      threadId: "th1",
      turnId: "tu1",
      startedAtMs: 0,
    },
  });
  child.feed({ id: 100, method: "item/tool/requestUserInput", params: {} });
  await tick();
  assert.deepEqual(got.find(([k]) => k === "ask")[1], {
    id: 99,
    tool: "Bash",
    label: "rm -rf build",
    detail: "",
  });
  s.answer(99, true);
  await tick();
  assert.deepEqual(child.written.find((w) => w.id === 99 && !w.method).result, {
    decision: "accept",
  });
  assert.ok(child.written.find((w) => w.id === 100 && !w.method).error);
});

test("a session that dies mid-turn reports why and ends the turn", async () => {
  const child = fakeChild(),
    got = [];
  chat
    .open(
      {
        provider: "claude",
        exe: "claude",
        args: [],
        cwd: "/repo",
        notify: (k, v) => got.push([k, v]),
      },
      () => child,
    )
    .send({ text: "hi" });
  child.stderr.write("Not logged in");
  await tick();
  child.emit("close", 1);
  assert.deepEqual(got.slice(-2), [
    ["error", "Not logged in"],
    ["done", { stopped: false, error: null }],
  ]);
});

test("agents are named after their model and level, numbered only when a model repeats", () => {
  const d = {
    codex: { model: "gpt-6.1-sol", effort: "medium" },
    claude: { model: "opus[1m]", perModel: { "claude-opus-5-5": "medium" } },
  };
  assert.deepEqual(
    names.names(
      [
        { provider: "codex", model: "gpt-6.3-astra", effort: "high" },
        { provider: "codex", model: "", effort: "" },
        { provider: "codex", model: "gpt-6.2-sol", effort: "high" },
        { provider: "claude", model: "claude-fable-5-2[1m]", effort: "max" },
        { provider: "claude" },
        { provider: "claude", model: "sonnet" },
        { provider: "shell" },
      ],
      d,
    ),
    [
      "Astra - H",
      "Sol - M1",
      "Sol - H2",
      "Fable - Mx",
      "Opus - M",
      "Sonnet",
      "Shell",
    ],
  );
  const panes = [{ provider: "codex", name: "Atlas" }];
  assert.equal(names.apply(panes, d), true);
  assert.equal(panes[0].name, "Sol - M");
  assert.equal(names.apply(panes, d), false);
});

test("claude chats pass plan-usage events on, since they have no status line", () => {
  const got = [];
  const parse = chat.claudeParser({ emit: (k, v) => got.push([k, v]) });
  const info = {
    status: "allowed",
    rateLimitType: "five_hour",
    utilization: 0.4,
    unifiedWindows: {
      five_hour: { utilization: 0.4, resetsAt: 1797154800, status: "allowed" },
      seven_day: {
        utilization: 0.85,
        resetsAt: 1797271200,
        status: "allowed_warning",
      },
    },
  };
  parse({ type: "rate_limit_event", rate_limit_info: info });
  assert.deepEqual(got, [["limits", info]]);
});

test("Codex keeps the last reported window through partial updates until rerouted", async () => {
  const child = fakeChild(), windows = [];
  chat.open({ provider: "codex", exe: "codex", args: [], cwd: "/repo", notify: (kind, value) => {
    if (kind === "usage") windows.push(value.window);
  } }, () => child);
  const update = modelContextWindow => ({
    method: "thread/tokenUsage/updated",
    params: { tokenUsage: { last: { totalTokens: 180000 }, modelContextWindow } },
  });
  child.feed(update(258400), update(), update(null), update(0),
    { method: "model/rerouted", params: { toModel: "sol" } }, update(), update(475000));
  await tick();
  assert.deepEqual(windows, [258400, 258400, 258400, 258400, null, 475000]);
});

test("codex usage re-sent with the same running total counts once", async () => {
  const child = fakeChild(),
    got = [];
  chat.open(
    { provider: "codex", exe: "codex", args: [], cwd: "/repo", notify: (k, v) => got.push([k, v]) },
    () => child,
  );
  const ev = (last, total) => ({
    method: "thread/tokenUsage/updated",
    params: { tokenUsage: { last, total: { totalTokens: total }, modelContextWindow: 200000 } },
  });
  const call1 = { inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 80, totalTokens: 1280 };
  const call2 = { inputTokens: 1500, cachedInputTokens: 1400, outputTokens: 50, totalTokens: 1550 };
  child.feed(ev(call1, 1280), ev(call1, 1280), ev(call2, 2830));
  await tick();
  const u = got.filter(([k]) => k === "usage").map(([, v]) => v);
  assert.equal(u.length, 3);
  assert.equal(u.filter((x) => !x.repeat).length, 2);
  assert.equal(u[1].repeat, true);
  assert.equal(u.reduce((a, x) => a + x.fresh, 0), 280 + 150);
});

test("antigravity DONE reported twice for one step counts once", async () => {
  const child = fakeChild(),
    got = [];
  const s = chat.open(
    { provider: "antigravity", exe: "agy", args: [], cwd: "/repo", notify: (k, v) => got.push([k, v]) },
    () => child,
  );
  const step = (step_index, output_tokens) => ({
    event: "step_update",
    step_update: {
      conversation_id: "c1",
      step_index,
      step_type: "agent_response",
      state: "DONE",
      usage: { input_tokens: 500, cache_read_tokens: 400, output_tokens, total_tokens: 500 + output_tokens },
    },
  });
  s.send?.({ text: "go" });
  await tick();
  child.feed(step(2, 40), step(2, 40), step(2, 55), step(4, 30));
  await tick();
  const u = got.filter(([k]) => k === "usage").map(([, v]) => v);
  assert.deepEqual(
    u.map((x) => [x.fresh, !!x.repeat]),
    [[140, false], [0, true], [15, true], [130, false]],
  );
});

const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const open = (provider, child, got = [], extra = {}) =>
  chat.open(
    { provider, exe: provider, args: [], cwd: "/repo", notify: (k, v) => got.push([k, v]), ...extra },
    () => child,
  );

test("sending to a session that has ended throws instead of hanging in busy", () => {
  for (const provider of ["claude", "codex", "antigravity"]) {
    const child = fakeChild();
    const s = open(provider, child);
    child.emit("close", 0);
    assert.equal(s.ended, true);
    assert.throws(() => s.send({ text: "hello" }), /session has ended/, provider);
    assert.equal(s.busy, false, provider);
  }
});

test("only Claude and Codex chats can switch plan mode; Antigravity reports none", () => {
  assert.equal(typeof open("claude", fakeChild()).setPlan, "function");
  assert.equal(typeof open("codex", fakeChild()).setPlan, "function");
  assert.equal(open("antigravity", fakeChild()).setPlan, null);
});

test("claude context window follows the model reported at init and never shrinks", () => {
  const usage = (parse, got) => {
    parse({ type: "assistant", message: { id: "m" + got.length, content: [], usage: { input_tokens: 10, output_tokens: 5 } } });
    return got.filter(([k]) => k === "usage").at(-1)[1].window;
  };
  const a = [];
  const pa = chat.claudeParser({ cwd: "/repo", model: "", emit: (k, v) => a.push([k, v]) });
  assert.equal(usage(pa, a), 200000);
  pa({ type: "system", subtype: "init", model: "claude-opus-5-5[1m]" });
  assert.equal(usage(pa, a), 1000000);
  const b = [];
  const pb = chat.claudeParser({ cwd: "/repo", model: "opus[1m]", emit: (k, v) => b.push([k, v]) });
  pb({ type: "system", subtype: "init", model: "claude-opus-5-5" });
  assert.equal(usage(pb, b), 1000000);
});

test("claude parser forgets a turn's blocks, tools and ids when the turn ends", () => {
  const parse = chat.claudeParser({ cwd: "/repo", model: "", emit: () => {} });
  const big = "x".repeat(100000);
  parse({ type: "stream_event", event: { type: "message_start", message: { id: "m1" } } });
  parse({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } });
  parse({
    type: "assistant",
    message: {
      id: "m1",
      content: [
        { type: "text", text: "hi" },
        { type: "tool_use", id: "t1", name: "Write", input: { file_path: "/repo/a", content: big } },
        { type: "tool_use", id: "t2", name: "Bash", input: { command: "ls" } },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  assert.equal(parse.sizes().tools, 2);
  parse({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
  assert.equal(parse.sizes().tools, 1);
  parse({ type: "result", subtype: "success", result: "done" });
  assert.deepEqual(parse.sizes(), { blocks: 0, counts: 0, finals: 0, tools: 0, seen: 0 });
});

test("images are size-checked before they are read, and folders are skipped", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-img-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const huge = path.join(dir, "huge.png"),
    folder = path.join(dir, "folder.png"),
    small = path.join(dir, "small.png");
  fs.writeFileSync(huge, "");
  fs.truncateSync(huge, 6e6);
  fs.mkdirSync(folder);
  fs.writeFileSync(small, "png");
  const reads = [];
  const real = fs.readFileSync;
  fs.readFileSync = (f, ...rest) => {
    reads.push(String(f));
    return real(f, ...rest);
  };
  t.after(() => (fs.readFileSync = real));
  const child = fakeChild();
  const s = open("claude", child);
  s.send({ text: "look", images: [huge, folder, small] });
  await tick();
  fs.readFileSync = real;
  assert.deepEqual(reads.filter((f) => f.startsWith(dir)), [small]);
  const content = child.written[0].message.content;
  assert.deepEqual(
    content.map((c) => c.type),
    ["image", "text"],
  );
});

test("a cancelled permission request is forgotten and cannot be answered later", async () => {
  const child = fakeChild(),
    got = [];
  const s = open("claude", child, got);
  child.feed({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } });
  await tick();
  child.feed({ type: "control_cancel_request", request_id: "r1" });
  await tick();
  s.answer("r1", true);
  assert.equal(child.written.length, 0);
});

async function codexReady(child, got = []) {
  const s = open("codex", child, got);
  const reply = async (method, result) => {
    await tick();
    const req = child.written.find((w) => w.method === method && w.id != null && !w.done);
    assert.ok(req, method);
    req.done = true;
    child.feed({ id: req.id, result });
    await tick();
    return req;
  };
  await reply("initialize", {});
  await reply("thread/start", { thread: { id: "th1" } });
  return { s, reply };
}

test("codex rejects calls still waiting when the process closes", async () => {
  const child = fakeChild();
  const { s } = await codexReady(child);
  s.send({ text: "run" });
  await tick();
  assert.equal(s.calls(), 1);
  child.emit("close", 1);
  await tick();
  assert.equal(s.calls(), 0);
});

test("codex keeps a rejected steer for the end of the turn instead of starting an overlapping one", async () => {
  const child = fakeChild(),
    got = [];
  const { s, reply } = await codexReady(child, got);
  s.send({ text: "first" });
  await reply("turn/start", { turn: { id: "tu1" } });
  s.send({ text: "second" });
  await tick();
  const steer = child.written.find((w) => w.method === "turn/steer");
  child.feed({ id: steer.id, error: { message: "turn is not steerable" } });
  await tick();
  assert.equal(child.written.filter((w) => w.method === "turn/start").length, 1);
  child.feed({ method: "turn/completed", params: { threadId: "th1", turn: { id: "tu1", status: "completed" } } });
  await tick();
  const starts = child.written.filter((w) => w.method === "turn/start");
  assert.equal(starts.length, 2);
  assert.equal(starts[1].params.input[0].text, "second");
});

test("codex starts messages held before the turn id arrived when that turn ends first", async () => {
  const child = fakeChild(),
    got = [];
  const { s } = await codexReady(child, got);
  s.send({ text: "first" });
  await tick();
  assert.deepEqual(s.send({ text: "late" }), { steered: true });
  child.feed({ method: "turn/completed", params: { threadId: "th1", turn: { id: "tu1", status: "completed" } } });
  await tick();
  const starts = child.written.filter((w) => w.method === "turn/start");
  assert.equal(starts.length, 2);
  assert.equal(starts[1].params.input[0].text, "late");
});

test("antigravity lands each queued message once, so Stop returns only the unlanded one", async () => {
  const child = fakeChild(),
    got = [];
  const s = open("antigravity", child, got);
  s.send({ text: "M1" });
  s.send({ text: "M2" });
  child.feed({ event: "step_update", step_update: { conversation_id: "c1", step_index: 0, step_type: "user_input" } });
  child.feed({ event: "result", result: { status: "SUCCESS" } });
  await tick();
  assert.deepEqual(
    got.filter(([k]) => k === "landed").map(([, v]) => v.text),
    ["M1"],
  );
  child.feed({ event: "step_update", step_update: { conversation_id: "c1", step_index: 3, step_type: "user_input" } });
  child.feed({ event: "result", result: { status: "SUCCESS" } });
  await tick();
  assert.deepEqual(
    got.filter(([k]) => k === "landed").map(([, v]) => v.text),
    ["M1", "M2"],
  );
  assert.equal(got.at(-1)[0], "done");
});

test("Claude counts final output once across partial blocks, deltas and single-turn results", () => {
  const seen = [];
  const parse = chat.claudeParser({ emit: (kind, value) => { if (kind === "usage") seen.push(value); } });
  const stream = event => parse({ type: "stream_event", event });
  stream({ type: "message_start", message: { id: "one" } });
  const usage = { input_tokens: 2, cache_read_input_tokens: 720, output_tokens: 3 };
  parse({ type: "assistant", message: { id: "one", content: [], usage } });
  stream({ type: "message_delta", usage: { output_tokens: 72 } });
  parse({ type: "assistant", message: { id: "one", content: [], usage } });
  parse({ type: "result", num_turns: 1, usage: { ...usage, output_tokens: 83 } });
  assert.equal(seen.reduce((sum, r) => sum + r.fresh, 0), 85);
  assert.equal(seen.filter(r => !r.repeat).length, 1);
  assert.deepEqual(seen.at(-1).request, { id: "one", uncached: 2, cached: 720, output: 83 });
});

test("only successful compact delegate tool replies acknowledge delivery", () => {
  const receipts = [];
  const parse = chat.claudeParser({cwd: "/repo", emit(kind, value) { if (kind === "receipt") receipts.push(value); }});
  for (const [id, name, error] of [["a", "Bash", false], ["b", "mcp__blackseal__delegate", true], ["c", "mcp__blackseal__delegate", false]]) {
    parse({type:"assistant",message:{id,content:[{type:"tool_use",id,name,input:{}}]}});
    parse({type:"user",message:{content:[{type:"tool_result",tool_use_id:id,is_error:error,content:[{type:"text",text:JSON.stringify({receipt:id})}]}]}});
  }
  assert.deepEqual(receipts, ["c"]);
});

test("Codex acknowledges only completed Blackseal delegate results", () => {
  const receipts = [];
  const ctx = { cwd: "/repo", started: new Map(), emit: (k,v) => { if (k === "receipt") receipts.push(v); } };
  const item = {type:"mcpToolCall", server:"blackseal", tool:"delegate", id:"m", status:"completed",
    result:{content:[{type:"text",text:JSON.stringify({receipt:"ok"})}]}};
  for (const change of [{server:"other"}, {tool:"team"}, {status:"failed"}, {result:{...item.result, isError:true}}, {}])
    chat.codexItem({...item,...change}, "completed", ctx);
  assert.deepEqual(receipts, ["ok"]);
});

test("Antigravity handles plain and wrapped delegate receipts and ignores failed tools", async () => {
  const child = fakeChild(), got = [];
  const s = open("antigravity", child, got);
  s.send({text:"work"});
  const step = (index, name, output, state="DONE", parameters={}) => ({event:"step_update",step_update:{
    conversation_id:"c",step_index:index,step_type:"tool",state,tool_name:name,tool_info:{output,parameters}
  }});
  const raw = JSON.stringify({receipt:"one"});
  child.feed(step(1,"mcp__blackseal__delegate",raw),step(2,"blackseal.delegate",{content:[{type:"text",text:JSON.stringify({receipt:"two"})}]}),
    step(3,"mcp_blackseal_delegate",raw,"ERROR"),step(4,"run_command",raw),step(5,"blackseal.delegate","not json"),
    step(6,"call_mcp_tool",raw,"DONE",{ServerName:"other",ToolName:"delegate"}),
    step(7,"call_mcp_tool",JSON.stringify({receipt:"three"}),"DONE",{ServerName:"blackseal",ToolName:"delegate"}));
  await tick();
  assert.deepEqual(got.filter(([k])=>k==="receipt").map(([,v])=>v),["one","two","three"]);
});

test("every message sent to codex is either given to it once or returned, never both", async () => {
  for (let seed = 1; seed <= 300; seed++) {
    let x = seed * 2654435761 >>> 0;
    const below = (n) => ((x = Math.imul(x ^ (x >>> 15), 2246822519) + 3266489917 >>> 0) >>> 8) % n;
    const child = fakeChild(),
      waiting = new Set(),
      given = [],
      returned = [];
    const s = open("codex", child, {
      push([kind, value]) {
        if (kind === "landed") {
          assert.ok(waiting.delete(value.text), "seed " + seed + ": " + value.text + " was not waiting");
          given.push(value.text);
        }
        if (kind === "done") {
          returned.push(...waiting);
          waiting.clear();
        }
      },
    });
    let read = 0,
      active = null,
      turns = 0,
      sent = 0;
    const land = (input) =>
      child.feed({ method: "item/started", params: { item: { type: "userMessage", id: "u" + read, content: input } } });
    const end = (status) => {
      child.feed({ method: "turn/completed", params: { turn: { id: active, status } } });
      active = null;
    };
    const serve = () => {
      const { id, method, params } = child.written[read++];
      if (id == null) return;
      const refuse = () => child.feed({ id, error: { message: "no" } });
      if (method === "thread/start") return child.feed({ id, result: { thread: { id: "th" } } });
      if (method === "turn/start") {
        if (active || !below(8)) return refuse();
        active = "t" + ++turns;
        const events = [{ id, result: { turn: { id: active } } }, { method: "turn/started", params: { turn: { id: active } } }];
        child.feed(...(below(2) ? events : events.reverse()));
        return land(params.input);
      }
      if (method === "turn/steer") {
        if (params.expectedTurnId !== active || !below(4)) return refuse();
        child.feed({ id, result: {} });
        return land(params.input);
      }
      if (method === "turn/interrupt" && active) end("interrupted");
      child.feed({ id, result: {} });
    };
    for (let step = 0; step < 60; step++) {
      const what = below(10);
      if (what < 3) {
        const text = "m" + ++sent;
        waiting.add(text);
        s.send({ text });
      } else if (what < 8) {
        if (read < child.written.length) serve();
      } else if (what === 8) {
        if (active) end("completed");
      } else if (!below(3)) s.interrupt();
      if (below(3)) await tick();
    }
    for (let turn = 0; s.busy && turn < 200; turn++) {
      await tick();
      while (read < child.written.length) serve();
      if (active) end("completed");
    }
    await tick();
    assert.equal(s.busy, false, "seed " + seed + " never finished");
    assert.equal(waiting.size, 0);
    assert.equal(new Set([...given, ...returned]).size, sent);
    assert.equal(given.length + returned.length, sent);
    s.kill();
  }
});

test("shortened text never ends inside an emoji", () => {
  const label = chat.describe("Bash", { command: "a".repeat(138) + "😀" + "b".repeat(9) });
  assert.equal(label, "a".repeat(138) + "…");
});

test("Claude uses the active model's reported window without counting usage twice", () => {
  const events = [];
  const parse = chat.claudeParser({ cwd: "/repo", model: "opus", emit: (k, v) => {
    if (k === "usage") events.push(v);
  } });
  const model = "claude-opus-5-6";
  const request = (id) => parse({ type: "assistant", message: { id, model, usage: { input_tokens: 110883 } } });
  request("first");
  assert.equal(events[0].window, 1000000);
  parse({ type: "result", modelUsage: {
    helper: { contextWindow: 200000 }, [model]: { contextWindow: 500000 }
  } });
  assert.deepEqual(events[1], { window: 500000 });
  parse({ type: "system", subtype: "init", model });
  request("second");
  assert.equal(events[2].window, 500000);
  parse({ type: "result", modelUsage: { helper: { contextWindow: 200000 } } });
  parse({ type: "result", modelUsage: { [model]: { contextWindow: -1 } } });
  assert.equal(events.length, 3);
});

test("antigravity chat skips interactive permission prompts without duplicating the flag", () => {
  const seen = [];
  const capture = (exe, args) => {
    seen.push(args);
    return fakeChild();
  };
  chat.open({ provider: "antigravity", exe: "agy", args: ["--model", "m"], cwd: "/repo", notify() {} }, capture);
  chat.open(
    {
      provider: "antigravity",
      exe: "agy",
      args: ["--dangerously-skip-permissions", "--model", "m"],
      cwd: "/repo",
      notify() {},
    },
    capture,
  );
  assert.deepEqual(
    seen.map((a) => a.filter((x) => x === "--dangerously-skip-permissions").length),
    [1, 1],
  );
});
