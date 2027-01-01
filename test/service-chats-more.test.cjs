const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  net = require("node:net"),
  path = require("node:path");
const { service } = require("./services.cjs"),
  { fakeClaude, fakeLog, until, install } = require("./fakes.cjs");

const TIMEOUT = { timeout: 60000 };
const starts = home => fakeLog(home).filter(l => l.start);
const got = home => fakeLog(home).filter(l => l.got);
const opened = (c, id, chat) => c.must("openChat", { id, ...(chat && { chat }) });
const idle = (c, id, chat) => until(async () => !(await opened(c, id, chat)).transcript.busy);
const add = (c, name = "Vega", model = "opus") => c.must("addAgent", { name, provider: "claude", model });
const saved = s => JSON.parse(fs.readFileSync(path.join(s.data, "workspace.json"), "utf8"));
function ticket(home, words) {
  const pid = got(home).find(l => l.got.includes(words)).pid;
  const args = starts(home).find(l => l.pid === pid).start;
  const config = args[args.indexOf("--mcp-config") + 1];
  const servers = JSON.parse(config.trim().startsWith("{") ? config : fs.readFileSync(config, "utf8")).mcpServers;
  const file = Object.values(servers).flatMap(s => s.args || []).find(a => a.endsWith(".ticket"));
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function tool(auth, name, args) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(auth.socket), chunks = [];
    socket.on("connect", () => socket.write(JSON.stringify({ token: auth.key, name, args }) + "\n"));
    socket.on("data", chunk => chunks.push(chunk)).on("error", reject);
    socket.on("end", () => {
      const reply = JSON.parse(Buffer.concat(chunks).toString("utf8")), text = reply.content.map(p => p.text).join("");
      if (reply.isError) return reject(Error(text));
      try { resolve(JSON.parse(text)); } catch { resolve(text); }
    });
  });
}
function recordingClaude(home) {
  const file = fakeClaude(home);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(
    "log({ start: argv, pid: process.pid, session });",
    'log({ start: argv, pid: process.pid, session, env: Object.fromEntries(["CLAUDE_CODE_AUTO_COMPACT_WINDOW", "BASH_MAX_OUTPUT_LENGTH", "CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS", "ANTHROPIC_AUTH_TOKEN"].map(k => [k, process.env[k]])) });',
  ));
}
async function setup(t, options) {
  const s = service(t, options), c = await s.connect(), { id } = await add(c);
  return { s, c, id };
}

test("concurrent sends and follow-ups use one process and retain title, transcript and session ownership", TIMEOUT, async t => {
  const { s, c, id } = await setup(t);
  const [a, b] = await Promise.all([c.must("send", { id, text: "first slow" }), c.must("send", { id, text: "second" })]);
  assert.equal(a.chat, b.chat);
  await until(() => got(s.home).length === 2);
  await idle(c, id);
  await c.must("send", { id, text: "third" });
  await idle(c, id);
  const now = await opened(c, id), texts = now.transcript.items.filter(i => ["user", "text"].includes(i.kind)).map(i => [i.kind, i.text]);
  assert.deepEqual(texts.filter(([k]) => k === "user"), [["user", "first slow"], ["user", "second"], ["user", "third"]]);
  assert.ok(texts.some(([k, text]) => k === "text" && text === "echo: third"));
  assert.equal(now.chat.id, a.chat);
  assert.equal(now.chat.title, "first slow");
  assert.equal(now.chat.started, true);
  assert.equal(now.chat.current, true);
  assert.equal(starts(s.home).length, 1);
  assert.equal(new Set(fakeLog(s.home).map(l => l.pid)).size, 1);
  assert.equal(saved(s).sessions[starts(s.home)[0].session].agentId, id);
  assert.ok(c.events.some(e => e.event === "finished"));
});

test("failed sign-in turns expose an error and schedule no retry", TIMEOUT, async t => {
  const { s, c, id } = await setup(t);
  await c.must("send", { id, text: "explode" });
  await idle(c, id);
  const now = await opened(c, id);
  assert.ok(now.transcript.items.some(i => i.kind === "error" && /Not logged in/.test(i.text)));
  assert.equal((await c.must("snapshot")).agents.find(a => a.id === id).last.ended, "error");
  assert.equal((saved(s).timers || []).length, 0);
  assert.equal(got(s.home).length, 1);
});

test("chat removal refuses busy chats and deleted destinations, and rename persists normalized titles", TIMEOUT, async t => {
  const { s, id } = await setup(t);
  let c = await s.connect();
  const first = (await c.must("send", { id, text: "slow original" })).chat;
  assert.match((await c.call("removeChat", { id, chat: first })).error, /Stop this conversation/);
  await idle(c, id);
  for (const title of ["  Better   name ", "  "]) {
    const list = await c.must("renameChat", { id, chat: first, title });
    assert.equal(list.find(a => a.id === first).title, "Better name");
  }
  assert.match((await c.call("renameChat", { id, chat: "nope", title: "x" })).error, /gone/);
  await s.kill("SIGTERM");
  c = await s.connect();
  assert.equal((await opened(c, id, first)).chat.title, "Better name");
  const second = (await c.must("newChat", { id })).chat.id;
  assert.notEqual(first, second);
  assert.equal((await opened(c, id)).chat.id, second);
  assert.deepEqual((await c.must("removeChat", { id, chat: second })).map(a => a.id), [first]);
  assert.equal(saved(s).currentChat[id], undefined);
  assert.match((await c.call("send", { id, text: "to nowhere", chat: second })).error, /That conversation is gone/);
  assert.deepEqual((await c.must("removeChat", { id, chat: second })).map(a => a.id), [first]);
  await c.must("removeChat", { id, chat: first });
  assert.deepEqual(saved(s).chats[id] || [], []);
});

test("task modes affect one provider request, hide instructions in chat and roll back", TIMEOUT, async t => {
  const { s, c, id } = await setup(t);
  await c.must("setting", { usagePilot: true });
  await c.must("send", { id, text: "change label slow", mode: "quick" });
  assert.equal((await c.must("snapshot")).taskUsage[0].mode, "quick");
  assert.match((await c.call("askHandoff", { id })).error, /busy/);
  await idle(c, id);
  assert.match(got(s.home)[0].got, /Quick Fix.*150 lines/);
  assert.equal((await opened(c, id)).transcript.items.find(i => i.kind === "user").text, "change label slow");
  await c.must("setting", { usagePilot: false });
  await c.must("send", { id, text: "plain", mode: "quick" });
  await idle(c, id);
  assert.equal(got(s.home).at(-1).got, "plain");
  assert.equal((await c.must("snapshot")).taskUsage[0].mode, undefined);
});

test("coding tools change the next launch and roll back while terminals keep their tools", TIMEOUT, async t => {
  const { s, c, id } = await setup(t), runs = [];
  for (const enabled of [false, true, false]) {
    await c.must("setting", { claudeCodingTools: enabled });
    assert.equal((await c.must("snapshot")).settings.claudeCodingTools, enabled);
    await c.must("send", { id, text: "work" });
    await idle(c, id);
    const args = starts(s.home).at(-1).start;
    assert.ok(args.includes("--mcp-config"));
    runs.push(args.find(a => a.startsWith("--tools=")));
  }
  assert.deepEqual(runs, [undefined, "--tools=Read,Edit,Write,Bash,Glob,Grep,ToolSearch,Agent", undefined]);
  await c.must("setting", { claudeCodingTools: true });
  await c.must("startTerminal", { id, cols: 80, rows: 24 });
  await until(() => starts(s.home).length === 4);
  assert.ok(!starts(s.home).at(-1).start.some(a => a.startsWith("--tools=")));
  await c.must("stop", { id });
});

test("Claude launch bounds context and source reads while honoring custom limits and terminals", TIMEOUT, async t => {
  const inherited = Object.fromEntries(["CLAUDE_CODE_AUTO_COMPACT_WINDOW", "BASH_MAX_OUTPUT_LENGTH", "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"].map(k => [k, process.env[k]]));
  process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "160000";
  process.env.BASH_MAX_OUTPUT_LENGTH = "30000";
  delete process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  t.after(() => { for (const [k, v] of Object.entries(inherited)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const { s, c, id } = await setup(t, { prepare: recordingClaude });
  for (const [model, window] of [["haiku", "250000"], ["claude-opus-5-6", "500000"], ["opus[1m]", "500000"]]) {
    await c.must("model", { id, model });
    await c.must("send", { id, text: "work" });
    await idle(c, id);
    const run = starts(s.home).at(-1);
    assert.equal(run.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, window);
    assert.equal(run.env.BASH_MAX_OUTPUT_LENGTH, "6000");
    assert.equal(run.env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS, "2500");
    assert.match(run.start.join(" "), /80 lines total/);
    await c.must("newChat", { id });
  }
  await c.must("startTerminal", { id, cols: 80, rows: 24 });
  await until(() => starts(s.home).length === 4);
  const terminal = starts(s.home).at(-1);
  assert.equal(terminal.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "160000");
  assert.equal(terminal.env.BASH_MAX_OUTPUT_LENGTH, "30000");
  assert.equal(terminal.env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS, undefined);
  assert.doesNotMatch(terminal.start.join(" "), /80 lines total/);
  await c.must("stop", { id });
  await until(async () => !(await c.must("snapshot")).agents.find(a => a.id === id).running);
  await c.must("setting", { handoffPercent: 60 });
  await c.must("send", { id, text: "custom window" });
  await idle(c, id);
  assert.equal(starts(s.home).at(-1).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
});

test("inline delegation returns once without mail and uses a clean single-turn provider", TIMEOUT, async t => {
  const { s, c, id } = await setup(t);
  await add(c, "Lyra", "haiku");
  await c.must("send", { id, text: "stay busy parent" });
  await until(() => got(s.home).length);
  const auth = ticket(s.home, "stay busy parent"), args = { action: "delegate", inline: true, to: "haiku", message: "Write a poem." };
  assert.equal(auth.delegate, true);
  await c.must("setting", { autoWake: false });
  await assert.rejects(tool(auth, "team", args), /Automatic turns are off/);
  await c.must("setting", { autoWake: true });
  assert.deepEqual(await tool(auth, "team", args), { from: "Lyra", answer: "echo: Write a poem." });
  await c.must("stop", { id });
  await idle(c, id);
  assert.deepEqual((await c.must("snapshot")).mail, []);
  const run = starts(s.home).find(r => r.start.includes("haiku")).start;
  assert.equal(run[run.indexOf("--tools") + 1], "");
  assert.equal(run[run.indexOf("--max-turns") + 1], "1");
  assert.ok(run.includes("--strict-mcp-config") && run.includes("--system-prompt"));
  assert.ok(!run.includes("--resume"));
  assert.equal(got(s.home).length, 2);
});

function historyFixture(home) {
  const cwd = path.join(home, "work"),
    d = {
      claude: path.join(home, ".claude"),
      codex: path.join(home, ".codex"),
    };
  fs.mkdirSync(cwd);
  const cdir = path.join(d.claude, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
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


const historySetup = async t => {
  const state = {};
  let fixture;
  const s = service(t, { state, prepare: home => {
    fakeClaude(home);
    fixture = historyFixture(home);
    Object.assign(state, fixture.state, { panes: [], sessions: { "aaaaaaaa-1111-2222-3333-444444444444": { agent: "Vesper", agentId: "p0" } } });
  } });
  const c = await s.connect(), { id } = await add(c);
  await c.must("send", { id, text: "history reader" });
  await idle(c, id);
  const auth = ticket(s.home, "history reader");
  return { s, c, id, ...fixture, lookup: args => tool(auth, "conversations", args) };
};

test("history lists only workspace sessions and reads visible text, speakers and ranges", TIMEOUT, async t => {
  const { lookup } = await historySetup(t);
  const list = await lookup({ action: "list" });
  assert.equal(list.length, 2);
  const claude = list.find(c => c.provider === "claude");
  assert.equal(claude.title, "Roster");
  assert.equal(claude.messages, 2);
  const r = await lookup({ action: "read", id: claude.id });
  assert.deepEqual(r.messages.map(m => [m.speaker, m.text]), [["user", "Share the roster"], ["Vesper", "| Atlas |"]]);
  assert.doesNotMatch(JSON.stringify(r), /secret|hidden|meta|local-command-stdout/);
  const id = "01a26964-3b8b-72e3-930b-47fb02a8bade";
  const x = await lookup({ action: "read", id });
  assert.equal(x.total, 50);
  assert.equal(x.from, 11);
  assert.equal(x.to, 50);
  assert.equal(x.messages.length, 40);
  assert.ok(x.messages.every(m => !m.note));
  const y = await lookup({ action: "read", id, from: 2, to: 3 });
  assert.deepEqual(y.messages.map(m => [m.n, m.speaker, m.text]), [[2, "unknown", "line 2"], [3, "user", "line 3"]]);
  const full = await lookup({ action: "read", id, from: 1, to: 50 });
  assert.equal(full.messages.length, 50);
  await assert.rejects(lookup({ action: "read", id: "01a26964-3b8b-72e3-930b-47fb02a8bad0" }));
  await assert.rejects(lookup({ action: "read", id: "../etc" }));
});

test("handoff search follows only linked sessions and preserves the active chat and local message numbers", TIMEOUT, async t => {
  const first = "aaaaaaaa-1111-2222-3333-444444444444";
  const next = "bbbbbbbb-1111-2222-3333-444444444444";
  const other = "cccccccc-1111-2222-3333-444444444444";
  const state = {};
  const s = service(t, { state, prepare(home) {
    fakeClaude(home);
    const { d, state: { cwd } } = historyFixture(home);
    const dir = path.join(d.claude, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    for (const session of [next, other]) {
      const item = { type: "user", timestamp: new Date().toISOString(), message: { content: "Roster continuation" } };
      fs.writeFileSync(path.join(dir, session + ".jsonl"), JSON.stringify(item) + "\n");
    }
    const record = (session, id) => ({ session, id, cwd, at: Date.now(), title: "Roster", provider: "claude" });
    Object.assign(state, { cwd, organization: cwd, projects: [], chatsMigrated: true,
      panes: [{ id: "vesper", name: "Vesper", provider: "claude", model: "opus", roles: [], enabled: [], cwd }],
      chats: { vesper: [record(first, "a"), { ...record(next, "b"), handoffFrom: "a" }, record(other, "c")] },
      currentChat: { vesper: "b" },
    });
  } });
  const c = await s.connect(), { id } = await add(c);
  await c.must("send", { id, text: "history scope" });
  await idle(c, id);
  const lookup = args => tool(ticket(s.home, "history scope"), "conversations", args);
  const part = await c.must("earlierChat", { id: "vesper", chat: "b" });
  assert.equal(part.id, "a");
  assert.ok(part.items.some(i => i.text?.includes("Share the roster")));
  assert.equal((await opened(c, "vesper")).chat.id, "b");
  assert.equal((await opened(c, "vesper")).chat.previous, "a");
  await assert.rejects(c.must("earlierChat", { id: "vesper", chat: "c" }));
  await assert.rejects(c.must("earlierChat", { id, chat: "b" }));
  const list = await lookup({ action: "list" });
  assert.ok(!list.some(chat => chat.id === first));
  assert.equal(list.find(chat => chat.id === next).thread.previous, first);
  const hits = await lookup({ action: "search", id: next, query: "roster" });
  assert.deepEqual(new Set(hits.matches.map(m => m.id)), new Set([first, next]));
  assert.ok(hits.matches.every(m => m.thread.root === first && m.n === 1));
  const original = await lookup({ action: "read", id: first, from: 1, to: 1 });
  assert.deepEqual(original.thread.next, [next]);
  assert.equal(original.messages[0].text, "Share the roster");
  await assert.rejects(lookup({ action: "search", id: "../", query: "roster" }));
  const scoped = await lookup({ action: "search", id: other, query: "continuation" });
  assert.deepEqual(scoped.matches.map(m => m.id), [other]);
});

test("history search returns brief case-insensitive visible matches and refreshes same-length edits", TIMEOUT, async t => {
  const { s, d, state, lookup } = await historySetup(t);
  const found = await lookup({ action: "search", query: "LINE 7" });
  assert.ok(found.matches.length >= 1 && found.matches.length <= 3);
  assert.ok(found.matches.every(m => m.id === "01a26964-3b8b-72e3-930b-47fb02a8bade" && /line/.test(m.snippet)));
  for (const query of ["line nowhere", "secret"]) assert.equal((await lookup({ action: "search", query })).matches.length, 0);
  await assert.rejects(lookup({ action: "search", query: "  " }), /words/);
  const find = async query => (await lookup({ action: "search", query })).matches;
  assert.ok((await find("Share the roster")).length);
  const file = path.join(d.claude, "projects", state.cwd.replace(/[^a-zA-Z0-9]/g, "-"), "aaaaaaaa-1111-2222-3333-444444444444.jsonl");
  const time = fs.statSync(file).mtime;
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Share the roster", "Print the roster"));
  fs.utimesSync(file, time, time);
  assert.ok((await find("Print the roster")).length, "same-length transcript edit must invalidate the history index");
  assert.equal((await find("Share the roster")).length, 0);
});

test("deleted history files stop granting search and read access", TIMEOUT, async t => {
  const { d, state, lookup } = await historySetup(t);
  const id = "aaaaaaaa-1111-2222-3333-444444444444";
  assert.ok((await lookup({ action: "search", query: "Share the roster" })).matches.length);
  fs.unlinkSync(path.join(d.claude, "projects", state.cwd.replace(/[^a-zA-Z0-9]/g, "-"), id + ".jsonl"));
  assert.equal((await lookup({ action: "search", query: "Share the roster" })).matches.length, 0);
  await assert.rejects(lookup({ action: "read", id }));
});

test("semantic history ranks rephrased decisions and excludes filtered and live sessions", TIMEOUT, async t => {
  const { s, d, state, c, lookup } = await historySetup(t);
  const id = "aaaaaaaa-1111-2222-3333-444444444444";
  const file = path.join(d.claude, "projects", state.cwd.replace(/[^a-zA-Z0-9]/g, "-"), id + ".jsonl");
  fs.writeFileSync(file, ["We agreed to keep transcripts offline.", "Keep transcripts.", "motor vehicle"].map(content => JSON.stringify({ type: "user", message: { content } })).join("\n"));
  const query = "What storage decision did we make about local chats?";
  const find = async args => (await lookup({ action: "search", query, semantic: true, ...args })).matches;
  assert.equal((await find({ semantic: false })).length, 0);
  assert.match((await find({}))[0].snippet, /agreed/);
  assert.equal((await find({ agent: "Nobody" })).length, 0);
  const live = starts(s.home)[0].session;
  const liveFile = path.join(path.dirname(file), live + ".jsonl");
  fs.writeFileSync(liveFile, JSON.stringify({ type: "user", message: { content: "We agreed to keep transcripts offline." } }));
  await c.must("send", { id: (await c.must("snapshot")).agents[0].id, text: "slow searching own history" });
  assert.ok(!(await find({})).some(m => m.id === live));
  const listing = await lookup({ action: "list" });
  assert.ok(listing.some(m => m.id === live && m.running && m.note === "this is your own conversation"));

});

test("cumulative Claude results stay out of daily spend and Usage prices the linked log", TIMEOUT, async t => {
  const { s, c, id } = await setup(t, { prepare(home) {
    const file = fakeClaude(home);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('result: "ok"', 'result: "ok", total_cost_usd: turn * 12'));
  } });
  for (const text of ["first", "second"]) {
    await c.must("send", { id, text });
    await idle(c, id);
  }
  const { spend } = await c.must("snapshot");
  assert.ok(Object.values(spend).every(day => !day[id]?.cost));
  const dir = path.join(s.home, ".claude", "projects", "demo");
  fs.mkdirSync(dir, { recursive: true });
  const message = { id: "example", model: "claude-opus-5-6", usage: { input_tokens: 1000, output_tokens: 100 } };
  const line = JSON.stringify({ type: "assistant", timestamp: new Date(Date.now() - 1000).toISOString(), message });
  fs.writeFileSync(path.join(dir, starts(s.home)[0].session + ".jsonl"), line + "\n" + line + "\n");
  const { costs } = await c.must("usage");
  assert.equal(costs.agents[id].at(-1).usd, 0.006);
  assert.deepEqual(costs.agents[id], costs.providers.claude);
});

test("a chat reply records docket ownership and shows the exact user and assistant text", TIMEOUT, async t => {
  const { s, c, id } = await setup(t);
  const sent = await c.must("send", { id, text: "hello there slow" });
  await until(() => got(s.home).length);
  const item = await tool(ticket(s.home, "hello there slow"), "docket", { action: "add", start: true, text: "Check task usage" });
  await idle(c, id);
  const [task] = (await c.must("snapshot")).taskUsage;
  assert.equal(task.docket, item.id);
  assert.equal(task.agent, id);
  assert.equal(task.background, false);
  const now = await opened(c, id);
  assert.equal(now.chat.id, sent.chat);
  assert.deepEqual(now.transcript.items.filter(i => ["user", "text"].includes(i.kind)).map(i => [i.kind, i.text]), [["user", "hello there slow"], ["text", "echo: hello there slow"]]);
});

test("user-requested handoffs emit the continuation and carry results still owed", TIMEOUT, async t => {
  const { s, id } = await setup(t);
  let c = await s.connect();
  const first = (await c.must("send", { id, text: "one" })).chat;
  await idle(c, id);
  await s.kill("SIGTERM");
  fs.writeFileSync(path.join(s.data, "mail.json"), JSON.stringify([{ id: "task-1", kind: "task", toId: id, from: "Opus", body: "job", agentRead: true }]));
  c = await s.connect();
  await c.must("askHandoff", { id });
  await until(() => got(s.home).some(l => l.got.includes("time to hand off")));
  await tool(ticket(s.home, "time to hand off"), "team", { action: "handoff", goal: "Ship search", next: "Write tests" });
  const moved = await until(() => c.events.find(e => e.event === "continued"));
  assert.equal(moved.value.from, first);
  assert.equal((await opened(c, id)).chat.id, moved.value.to);
  assert.equal((await opened(c, id)).chat.previous, first);
  await until(() => got(s.home).some(l => l.got.includes("Ship search")));
  const brief = got(s.home).find(l => l.got.includes("Ship search")).got;
  assert.match(brief, /reply_to task-1/);
  assert.match(brief, /Write tests/);
  await idle(c, id);
  assert.ok((await c.must("snapshot")).mail.every(m => !m.held));
});

test("delegated results return to their originating chat after the user changes conversations", TIMEOUT, async t => {
  const { s, c, id } = await setup(t), worker = await add(c, "Lyra", "haiku");
  const earlier = (await c.must("send", { id: worker.id, text: "private thread" })).chat;
  await idle(c, worker.id);
  const original = (await c.must("send", { id, text: "fix reset" })).chat;
  await idle(c, id);
  const task = await tool(ticket(s.home, "fix reset"), "team", { action: "delegate", to: "Lyra", message: "slow edit core/recover.cjs" });
  await until(() => got(s.home).some(l => l.got.includes("slow edit")));
  const next = (await c.must("newChat", { id })).chat.id;
  const results = await until(async () => {
    const mail = (await c.must("snapshot")).mail.filter(m => m.replyTo === task.id);
    return mail.length && mail.every(m => m.agentRead) && mail;
  });
  await until(async () => (await c.must("snapshot")).agents.every(a => !a.running));
  assert.equal(results.length, 1);
  assert.equal(results[0].chat, original);
  assert.equal(results[0].depth, 0);
  assert.equal((await opened(c, id)).chat.id, next);
  assert.equal((await opened(c, worker.id)).chat.id, earlier);
  const job = got(s.home).find(l => l.got.includes("slow edit"));
  const args = starts(s.home).find(l => l.pid === job.pid).start;
  assert.ok(!args.includes("--resume"));
  assert.ok(args.includes("--mcp-config"));
  assert.equal(got(s.home).filter(l => l.got.includes("result of the task")).length, 1);
});

test("manual worker replies and user steering never create duplicate automatic results", TIMEOUT, async t => {
  const { s, c, id } = await setup(t), worker = await add(c, "Lyra", "haiku");
  await c.must("send", { id, text: "build" });
  await idle(c, id);
  const auth = ticket(s.home, "build");
  const delegate = message => tool(auth, "team", { action: "delegate", to: "Lyra", message });
  const task = await delegate("slow edit");
  await until(() => got(s.home).some(l => l.got.includes("slow edit")));
  await tool(ticket(s.home, "slow edit"), "team", { action: "send", to: "Vega", message: "done", reply_to: task.id });
  await until(async () => (await c.must("snapshot")).agents.every(a => !a.running));
  assert.equal((await c.must("snapshot")).mail.filter(m => m.replyTo === task.id).length, 1);
  const failed = await delegate("explode");
  await until(() => got(s.home).some(l => l.got.includes("explode")));
  await until(async () => (await c.must("snapshot")).agents.every(a => !a.running));
  assert.ok(!(await c.must("snapshot")).mail.some(m => m.replyTo === failed.id));
  const steered = await delegate("slow work");
  await until(() => got(s.home).some(l => l.got.includes("slow work")));
  await c.must("send", { id: worker.id, text: "private user input" });
  await until(() => got(s.home).some(l => l.got.includes("private user input")));
  await until(async () => (await c.must("snapshot")).agents.every(a => !a.running));
  assert.ok(!(await c.must("snapshot")).mail.some(m => m.replyTo === steered.id));
});

test("two workers overlap and produce one combined review and three linked usage rows", TIMEOUT, async t => {
  const { s, c, id } = await setup(t, { prepare(home) {
    const file = fakeClaude(home);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(
      "const failing =",
      'log({ finished: text, pid: process.pid, at: Date.now() }); const failing =',
    ));
  } });
  for (const name of ["Lyra", "Cato"]) await add(c, name, "haiku");
  await c.must("send", { id, text: "slow parent" });
  await until(() => got(s.home).length);
  const auth = ticket(s.home, "slow parent");
  for (const to of ["Lyra", "Cato"]) await tool(auth, "team", { action: "delegate", to, message: "slow verify " + to });
  const now = await until(async () => {
    const snap = await c.must("snapshot"), results = snap.mail.filter(m => m.kind === "result");
    return snap.agents.every(a => !a.running) && results.length === 2 && results.every(m => m.landedAt) && snap;
  });
  const results = now.mail.filter(m => m.kind === "result");
  assert.ok(results.every(m => m.landedAt && m.agentRead && m.group));
  const log = fakeLog(s.home);
  const workers = ["Lyra", "Cato"].map(name => {
    const start = log.find(l => l.got?.includes("slow verify " + name));
    const end = log.find(l => l.pid === start.pid && l.finished === start.got);
    return { id: name, start: start.at, end: end.at };
  });
  const { overlap } = await import("../scripts/bench/score.mjs");
  const concurrent = overlap(workers);
  assert.ok(concurrent > 0, "expected concurrent workers");
  t.diagnostic("Two workers overlapped for " + concurrent + " ms");
  const linked = now.taskUsage.filter(row => row.rootId === results[0].group);
  assert.equal(linked.length, 3);
  assert.equal(new Set(linked.map(row => row.agent)).size, 3);
  const reviews = got(s.home).filter(l => l.got.includes("result of the task"));
  assert.equal(reviews.length, 1);
  for (const name of ["Lyra", "Cato"]) assert.match(reviews[0].got, new RegExp(name));
});

test("inherited smaller output limits and custom compaction overrides survive chat launch", TIMEOUT, async t => {
  const keys = ["BASH_MAX_OUTPUT_LENGTH", "CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"];
  const before = keys.map(k => [k, process.env[k]]);
  process.env.BASH_MAX_OUTPUT_LENGTH = "2000";
  process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "160000";
  process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = "65";
  t.after(() => { for (const [k, v] of before) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const { s, c, id } = await setup(t, { prepare: recordingClaude });
  await c.must("send", { id, text: "work" });
  await idle(c, id);
  const env = starts(s.home)[0].env;
  assert.equal(env.BASH_MAX_OUTPUT_LENGTH, "2000");
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
});

function limitCodex(home) {
      install(home, "codex", `#!${process.execPath}
const fs = require("node:fs"), crypto = require("node:crypto");
const file = process.env.HOME + "/fake-codex.log";
const log = value => fs.appendFileSync(file, JSON.stringify(value) + "\\n");
const out = value => process.stdout.write(JSON.stringify(value) + "\\n");
const thread = crypto.randomUUID();
log({start: process.argv.slice(2), key: process.env.BLACKSEAL_ENDPOINT_KEY});
require("node:readline").createInterface({input: process.stdin}).on("line", line => {
  const m = JSON.parse(line);
  log(m);
  if (m.id == null) return;
  const turn = crypto.randomUUID();
  out({id: m.id, result: m.method.startsWith("thread/") ? {thread: {id: thread}, model: m.params.model} : m.method === "turn/start" ? {turn: {id: turn}} : {}});
  if (m.method === "turn/start") setTimeout(() => {
    out({method: "turn/completed", params: {threadId: thread, turn: {id: turn, status: "completed"}}});
  }, 5);
});
process.stdin.on("end", () => process.exit(0));
`);
}

test("handoff warnings scale to provider context capacity and honor custom percentages", TIMEOUT, async t => {
  const cases = [
    ["claude", null, 150000], ["claude", 128000, 96000], ["claude", 1000000, 400000],
    ["claude", 200000, 150000], ["codex", 258400, 193800], ["codex", 475000, 356250],
    ["antigravity", null, 384000],
  ].flatMap(([provider, window, limit]) => [-1, 0].map(delta => ({ provider, window, limit, context: limit + delta })));
  cases.push(...[-1, 0].map(delta => ({ provider: "claude", window: 1000000, limit: 600000, context: 600000 + delta, percent: 60 })));
  const state = { panes: [], chats: {}, currentChat: {} };
  const s = service(t, { state, prepare: home => {
    fakeClaude(home);
    require("./fakes.cjs").fakeAgy(home);
    limitCodex(home);
    for (const [n, item] of cases.entries()) {
      const id = "agent-" + n, chat = require("node:crypto").randomUUID();
      item.id = id;
      state.panes.push({ id, name: "Agent" + n, provider: item.provider, model: "opus", roles: [], enabled: [], cwd: "" });
      state.chats[id] = [{ id: chat, session: null, provider: item.provider, cwd: path.join(home, "data", "Organization"), model: "opus", at: Date.now(), title: "Prepared", context: item.context, contextWindow: item.window }];
      state.currentChat[id] = chat;
    }
  } });
  const c = await s.connect();
  for (const item of cases) {
    if (item.percent) await c.must("setting", { handoffPercent: item.percent });
    const chat = (await c.must("send", { id: item.id, text: "continue" })).chat;
    await idle(c, item.id, chat);
    const notes = (await opened(c, item.id, chat)).transcript.items.filter(i => i.kind === "note" && /hand off/.test(i.text));
    assert.equal(notes.length, item.context >= item.limit ? 1 : 0, JSON.stringify(item));
  }
});

test("explicit handoff token limits take precedence over reported capacity", TIMEOUT, async t => {
  const state = { handoffTokens: 123456, panes: [], chats: {}, currentChat: {} };
  const s = service(t, { state, prepare: home => {
    fakeClaude(home);
    for (const [n, context] of [123455, 123456].entries()) {
      const id = "agent-" + n, chat = require("node:crypto").randomUUID();
      state.panes.push({ id, name: "Agent" + n, provider: "claude", model: "opus", roles: [], enabled: [], cwd: "" });
      state.chats[id] = [{ id: chat, session: null, provider: "claude", cwd: path.join(home, "data", "Organization"), model: "opus", at: Date.now(), title: "Prepared", context, contextWindow: 1000000 }];
      state.currentChat[id] = chat;
    }
  } });
  const c = await s.connect();
  for (const n of [0, 1]) {
    const id = "agent-" + n;
    await c.must("send", { id, text: "continue" });
    await idle(c, id);
    assert.equal((await opened(c, id)).transcript.items.filter(i => i.kind === "note" && /hand off/.test(i.text)).length, n);
  }
});

function receiptClaude(home) {
  const file = fakeClaude(home);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("  setTimeout(() => {", "  if (!/hold for receipt/.test(text)) setTimeout(() => {"));
  fs.appendFileSync(file, `
fs.watch(process.env.HOME, (_, name) => {
  if (name !== "provider-receipt.json") return;
  let packet;
  try { packet = JSON.parse(fs.readFileSync(process.env.HOME + "/provider-receipt.json", "utf8")); } catch { return; }
  if (packet.pid !== process.pid || packet.id === globalThis.lastReceipt) return;
  globalThis.lastReceipt = packet.id;
  if (packet.ack !== false) out({type: "assistant", message: {id: "receipt-use", content: [{type: "tool_use", id: packet.id, name: "mcp__blackseal__delegate", input: {}}]}});
  if (packet.ack !== false) out({type: "user", message: {content: [{type: "tool_result", tool_use_id: packet.id, content: JSON.stringify(packet.reply)}]}});
  out({type: "result", subtype: "success", is_error: false, result: "done"});
});
`);
}
for (const acknowledged of [true, false]) {
  test((acknowledged ? "a waiting caller receives the worker answer once and acknowledges it without another turn" : "an unacknowledged worker receipt falls back to one normal result wake"), TIMEOUT, async t => {
    const { s, c, id } = await setup(t, { prepare: receiptClaude });
    await add(c, "Lyra", "haiku");
    await c.must("send", { id, text: "hold for receipt" });
    await until(() => got(s.home).length);
    const answer = await tool(ticket(s.home, "hold for receipt"), "team", { action: "delegate", wait: true, to: "Lyra", message: "verify" });
    assert.equal(answer.from, "Lyra");
    assert.match(answer.answer, /echo:/);
    assert.ok(answer.receipt);
    assert.equal((await c.must("snapshot")).mail.find(m => m.id === answer.receipt).agentRead, false);
    fs.writeFileSync(path.join(s.home, "provider-receipt.json"), JSON.stringify({ pid: got(s.home).find(l => l.got === "hold for receipt").pid, id: "receipt-1", reply: answer, ack: acknowledged }));
    const now = await until(async () => {
      const snap = await c.must("snapshot"), result = snap.mail.find(m => m.id === answer.receipt);
      return snap.agents.every(a => !a.running) && result?.landedAt && snap;
    });
    const result = now.mail.find(m => m.id === answer.receipt);
    assert.equal(result.agentRead, true);
    assert.equal(now.taskUsage.length, acknowledged ? 2 : 3);
    assert.equal(got(s.home).filter(l => l.got.includes("result of the task")).length, acknowledged ? 0 : 1);
  });
}

test("large user conversations warn without a wake and automatic messages request one handoff", TIMEOUT, async t => {
  const state = { handoffTokens: 100, panes: [{ id: "vega", name: "Vega", provider: "claude", model: "opus", roles: [], enabled: [], cwd: "" }], chats: {}, currentChat: {} };
  const chat = require("node:crypto").randomUUID();
  const s = service(t, { state, prepare: home => {
    fakeClaude(home);
    state.chats.vega = [{ id: chat, session: null, provider: "claude", cwd: path.join(home, "data", "Organization"), model: "opus", at: Date.now(), title: "Prepared", context: 500 }];
    state.currentChat.vega = chat;
  } });
  const c = await s.connect(), id = "vega";
  await c.must("send", { id, text: "again" });
  await idle(c, id);
  assert.equal((await c.must("snapshot")).mail.filter(m => m.kind === "wrapup").length, 0);
  assert.ok((await opened(c, id)).transcript.items.some(i => i.kind === "note" && /hand off/.test(i.text)));
  const mate = await add(c, "Lyra", "haiku");
  await c.must("send", { id: mate.id, text: "hello" });
  await idle(c, mate.id);
  await tool(ticket(s.home, "hello"), "team", { action: "send", to: "Vega", message: "Next job" });
  await until(() => got(s.home).some(l => l.got.startsWith("[Blackseal · time to hand off")));
  await idle(c, id);
  assert.equal((await c.must("snapshot")).mail.filter(m => m.kind === "wrapup").length, 1);
  assert.equal(saved(s).chats[id].length, 1);
});

test("a prepared handoff that cannot launch preserves the original current conversation", TIMEOUT, async t => {
  const { s, id } = await setup(t);
  let c = await s.connect();
  const first = (await c.must("send", { id, text: "one" })).chat;
  await idle(c, id);
  await s.kill("SIGTERM");
  const state = saved(s);
  state.panes.find(p => p.id === id).endpoint = { kind: "openrouter" };
  state.keys = {};
  state.mail = [{ id: "handoff-1", kind: "handoff", startTries: 3, from: "Blackseal", fromId: id, toId: id, toName: "Vega", body: "Goal:\nContinue\n\nNext:\nWrite tests", title: "Handoff", at: Date.now(), read: true, agentRead: false, wake: true, depth: 0 }];
  fs.writeFileSync(path.join(s.data, "workspace.json"), JSON.stringify(state));
  c = await s.connect();
  await until(async () => (await c.must("snapshot")).mail.some(m => m.id === "handoff-1" && m.held));
  assert.equal(saved(s).currentChat[id], first);
  assert.equal(saved(s).chats[id].length, 1);
  assert.equal((await opened(c, id)).chat.id, first);
  assert.equal(starts(s.home).length, 1);
});

test("Gemini rollover preserves both conversations and the earlier transcript after restart", TIMEOUT, async t => {
  const s = service(t, { prepare: home => { fakeClaude(home); require("./fakes.cjs").fakeAgy(home); } });
  let c = await s.connect();
  const { id } = await c.must("addAgent", { name: "Vega", provider: "antigravity" });
  const first = (await c.must("send", { id, text: "start working" })).chat;
  await idle(c, id);
  await s.kill("SIGTERM");
  const state = saved(s), session = state.chats[id][0].session;
  state.agyContext = { [session]: { tokens: 384000, at: Date.now() } };
  state.mail = [{ id: "next-job", kind: "message", toId: id, body: "Next job", title: "Next job", from: "Blackseal", at: Date.now(), wake: true, agentRead: false }];
  fs.writeFileSync(path.join(s.data, "workspace.json"), JSON.stringify(state));
  c = await s.connect();
  await until(() => fakeLog(s.home, "agy").filter(l => l.got).length === 2);
  await idle(c, id);
  const second = (await opened(c, id)).chat.id;
  assert.notEqual(second, first);
  assert.match(fakeLog(s.home, "agy").filter(l => l.got).at(-1).got, /^\[Blackseal · new conversation/);
  await s.kill("SIGTERM");
  c = await s.connect();
  assert.equal((await opened(c, id)).chat.id, second);
  assert.equal((await opened(c, id)).chat.previous, first);
  const previous = await c.must("earlierChat", { id, chat: second });
  assert.equal(previous.id, first);
  assert.ok(previous.items.some(i => i.text === "start working"));
  assert.equal((await opened(c, id)).chat.id, second);
  const old = await opened(c, id, first);
  assert.equal(old.chat.title, "start working");
  assert.equal(old.chat.started, true);
  assert.deepEqual(old.transcript.items.filter(i => ["user", "text"].includes(i.kind)).map(i => i.text), ["start working", "fake reply"]);
});
