const test = require("node:test"),
  assert = require("node:assert/strict");
const chat = require("../core/chat.cjs");
const names = require("../core/names.cjs");
const { PassThrough } = require("node:stream"),
  { EventEmitter } = require("node:events");

// A stand-in child process whose stdin we can read and stdout we can feed.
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
  // Sealed thinking keeps its duration but has no text.
  const think = got.find(([k, v]) => k === "think" && v.done)[1];
  assert.equal(think.sealed, true);
  assert.equal(think.id, "m1:thinking:0");
  // Streamed deltas and the final text share one id, so the final replaces the stream.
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
    used: 1100,
    fresh: 10,
    window: 1000000,
  });
  assert.deepEqual(got.find(([k]) => k === "landed")[1], { text: "also do X" });
  assert.deepEqual(got.at(-1), ["done", { stopped: false, error: null }]);
  // The final result text is not repeated when the reply already streamed.
  assert.equal(kinds.filter((k) => k === "text").length, 3);
});

test("claude usage repeated across one message's content blocks counts once", () => {
  const got = [];
  const parse = chat.claudeParser({ cwd: "/repo", model: "opus", emit: (k, v) => got.push([k, v]) });
  const usage = { input_tokens: 40, output_tokens: 10, cache_read_input_tokens: 5000 };
  // One model message streamed as thinking, text and a tool call: same id, same usage.
  for (const content of [[{ type: "thinking", thinking: "hm" }], [{ type: "text", text: "ok" }], [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/repo/a" } }]])
    parse({ type: "assistant", message: { id: "msg_1", content, usage } });
  // The same message reports more output later; only the growth is new.
  parse({ type: "assistant", message: { id: "msg_1", content: [], usage: { ...usage, output_tokens: 25 } } });
  // A second model call.
  parse({ type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: "done" }], usage } });
  const u = got.filter(([k]) => k === "usage").map(([, v]) => v);
  assert.equal(u.filter((x) => !x.repeat).length, 2, "two model calls");
  assert.equal(u.reduce((a, x) => a + x.fresh, 0), 50 + 15 + 50, "fresh tokens counted once, plus growth");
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
  // "second" missed that turn; the CLI runs it next, so the turn stays open.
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
