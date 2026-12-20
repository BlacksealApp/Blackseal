const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const { fakeClaude, fakeAgy, fakeLog, until, makeDesk } = require("./fakes.cjs");

async function setup(t, provider = "claude") {
  const made = makeDesk(t, provider === "claude" ? fakeClaude : fakeAgy);
  made.desk.begin();
  const { id } = await made.desk.ops.run("addAgent", { name: "Vega", provider });
  return { ...made, id, ops: made.desk.ops };
}
const finished = (events, count = 1) => events.filter((e) => e.event === "finished").length >= count;
const starts = (home, which) =>
  fakeLog(home, which).filter((l) => l.start && (which !== "agy" || l.start.some((a) => /^blackseal-a[0-9a-f]{8}$/.test(a))));

test("a message starts the agent's process, replies, and the chat is listed with its title", async (t) => {
  const { desk, events, home, id, ops } = await setup(t);
  const sent = await ops.run("send", { id, text: "hello there" });
  const item = desk.docket.tool(id, { action: "add", start: true, text: "Check task usage" });
  await until(() => finished(events));
  const [chat] = desk.chats.list(id);
  const [task] = desk.snapshot().taskUsage;
  assert.equal(task.docket, item.id);
  assert.equal(task.agent, id);
  assert.equal(task.background, false);
  assert.equal(chat.id, sent.chat);
  assert.equal(chat.title, "hello there");
  assert.equal(chat.started, true);
  assert.equal(chat.current, true);
  const t1 = desk.chats.transcriptOf(id);
  assert.deepEqual(
    t1.items.filter((i) => i.kind === "user" || i.kind === "text").map((i) => [i.kind, i.text]),
    [
      ["user", "hello there"],
      ["text", "echo: hello there"],
    ],
  );
  assert.equal(t1.busy, false);
  assert.equal(starts(home).length, 1);
  assert.equal(desk.state.sessions[starts(home)[0].session].agentId, id);
});

test("two sends at once start one process, and both messages reach it", async (t) => {
  const { desk, events, home, id, ops } = await setup(t);
  const [a, b] = await Promise.all([
    ops.run("send", { id, text: "first slow" }),
    ops.run("send", { id, text: "second" }),
  ]);
  assert.equal(a.chat, b.chat);
  await until(() => fakeLog(home).filter((l) => l.got).length === 2);
  await until(() => desk.chats.transcriptOf(id)?.busy === false);
  assert.equal(starts(home).length, 1);
  const pids = new Set(fakeLog(home).map((l) => l.pid));
  assert.equal(pids.size, 1);
  assert.equal(desk.chats.list(id).length, 1);
  assert.ok(events.some((e) => e.event === "finished"));
});

test("a follow-up in the same chat resumes the same process", async (t) => {
  const { desk, events, home, id, ops } = await setup(t);
  await ops.run("send", { id, text: "one" });
  await until(() => finished(events));
  await ops.run("send", { id, text: "two" });
  await until(() => finished(events, 2));
  assert.equal(starts(home).length, 1);
  assert.equal(desk.chats.list(id).length, 1);
});

test("a failed turn is marked as an error and a sign-in problem is not retried", async (t) => {
  const { desk, events, id, ops } = await setup(t);
  await ops.run("send", { id, text: "explode" });
  await until(() => finished(events));
  assert.equal(desk.state.panes[0].last.ended, "error");
  assert.ok(desk.chats.transcriptOf(id).items.some((i) => i.kind === "error" && /Not logged in/.test(i.text)));
  assert.equal((desk.state.timers || []).length, 0);
});

test("a removed chat is gone from the list, and sending to it is refused", async (t) => {
  const { desk, events, id, ops } = await setup(t);
  const first = (await ops.run("send", { id, text: "keep" })).chat;
  await until(() => finished(events));
  const second = (await ops.run("newChat", { id })).chat.id;
  assert.notEqual(first, second);
  assert.equal(desk.chats.list(id).length, 2);
  assert.equal(desk.chats.list(id).find((c) => c.current).id, second);
  const after = await ops.run("removeChat", { id, chat: second });
  assert.deepEqual(after.map((c) => c.id), [first]);
  assert.equal(desk.state.currentChat[id], undefined);
  await assert.rejects(ops.run("send", { id, text: "to nowhere", chat: second }), /That conversation is gone/);
  assert.deepEqual((await ops.run("removeChat", { id, chat: second })).map((c) => c.id), [first]);
  assert.equal(desk.chats.list(id).length, 1);
});

test("a chat that is replying cannot be removed", async (t) => {
  const { desk, events, id, ops } = await setup(t);
  const chat = (await ops.run("send", { id, text: "slow one" })).chat;
  await assert.rejects(ops.run("removeChat", { id, chat }), /Stop this conversation/);
  await until(() => finished(events));
  await ops.run("removeChat", { id, chat });
  assert.equal(desk.chats.list(id).length, 0);
});

test("a rename sticks and an empty title keeps the old one", async (t) => {
  const { id, ops, desk, events } = await setup(t);
  const chat = (await ops.run("send", { id, text: "original" })).chat;
  await until(() => finished(events));
  assert.equal((await ops.run("renameChat", { id, chat, title: "  Better   name " })).find((c) => c.id === chat).title, "Better name");
  assert.equal((await ops.run("renameChat", { id, chat, title: "  " })).find((c) => c.id === chat).title, "Better name");
  await assert.rejects(ops.run("renameChat", { id, chat: "nope", title: "x" }), /gone/);
  assert.equal(desk.chats.list(id).length, 1);
});

test("Gemini rollover keeps the earlier session readable by tool and after restart", async (t) => {
  const { desk, events, home, id, ops, restart } = await setup(t, "antigravity");
  const first = (await ops.run("send", { id, text: "start working" })).chat;
  await until(() => finished(events));
  const old = desk.chats.list(id).find((c) => c.id === first);
  const session = desk.state.chats[id].find((c) => c.id === first).session;
  assert.ok(session);
  desk.state.agyContext = { [session]: { tokens: 200000, at: Date.now() } };
  const wake = { id: "w1", user: false, kind: "message", label: "Message from Opus", from: null, body: "Next job" };
  const result = await desk.chats.send(id, { text: "[Blackseal team message]\n\nNext job", wake });
  await until(() => finished(events, 2));
  assert.notEqual(result.chat, first);
  const list = desk.chats.list(id);
  assert.equal(list.length, 2);
  assert.equal(list.find((c) => c.current).id, result.chat);
  const kept = list.find((c) => c.id === first);
  assert.equal(kept.title, old.title);
  assert.equal(kept.started, true);
  const next = desk.state.chats[id].find((c) => c.id === result.chat);
  assert.notEqual(next.session, session);
  const prompts = fakeLog(home, "agy").filter((l) => l.got);
  assert.match(prompts.at(-1).got, /^\[Blackseal · new conversation\. Your previous one \(id /);
  assert.equal(starts(home, "agy").length, 2);
  const token = desk.chats.sessions.get(id).key;
  const lookup = args => desk.tools.call({ token, name: "conversations", args });
  const listed = await lookup({ action: "list" });
  assert.ok(listed.some(c => c.id === session && c.provider === "antigravity"));
  const earlier = await lookup({ action: "read", id: session });
  assert.deepEqual(earlier.messages.map(m => m.text), ["start working", "fake reply"]);
  const restored = restart();
  assert.equal(restored.chats.list(id).find(c => c.current).id, result.chat);
  const opened = await restored.ops.run("openChat", { id, chat: first });
  assert.equal(opened.chat.id, first);
  const texts = opened.transcript.items.filter(i => i.kind === "user" || i.kind === "text").map(i => i.text);
  assert.deepEqual(texts, ["start working", "fake reply"]);
});

test("a message from the user never rolls the conversation over", async (t) => {
  const { desk, events, id, ops } = await setup(t, "antigravity");
  const first = (await ops.run("send", { id, text: "start" })).chat;
  await until(() => finished(events));
  const session = desk.state.chats[id][0].session;
  desk.state.agyContext = { [session]: { tokens: 900000, at: Date.now() } };
  const again = await ops.run("send", { id, text: "keep going" });
  assert.equal(again.chat, first);
  assert.equal(desk.chats.list(id).length, 1);
});

test("a synchronous provider launch failure releases the ticket", async t => {
  const {desk,id,ops}=await setup(t);
  t.mock.method(require("../core/chat.cjs"),"open",()=>{ throw Error("fixture open failure"); });
  await assert.rejects(ops.run("send",{id,text:"try"}),/fixture open failure/);
  assert.deepEqual(fs.readdirSync(desk.temp).filter(name=>name.endsWith(".ticket")),[]);
});

test("a handoff continues in a new conversation that carries the brief and owed results", async (t) => {
  const { desk, events, home, id, ops } = await setup(t);
  const first = (await ops.run("send", { id, text: "build it slow" })).chat;
  const token = desk.chats.sessions.get(id).key;
  desk.state.mail.unshift({ id: "task-1", kind: "task", toId: id, from: "Opus", body: "job", agentRead: true });
  const team = (args) => desk.tools.call({ token, name: "team", args });
  await assert.rejects(team({ action: "handoff", goal: "only a goal" }), /next step/);
  await team({ action: "handoff", goal: "Ship search", done: "Parser", paths: "parser.js", checks: "Syntax passed", next: "Write tests" });
  await until(() => finished(events, 2));
  const chats = desk.chats.list(id);
  assert.equal(chats.length, 2);
  assert.notEqual(chats.find((c) => c.current).id, first);
  assert.equal(starts(home).length, 2);
  assert.equal(chats.find((c) => c.current).title, "Ship search");
  const got = fakeLog(home).filter((l) => l.got).at(-1).got;
  assert.match(got, /^\[Blackseal · handoff from your previous conversation/);
  for (const part of ["Ship search", "Parser", "parser.js", "Syntax passed", "Write tests", "reply_to task-1", "Earlier conversation id: "])
    assert.ok(got.includes(part), part);
});

test("the user can ask an idle agent to continue in a new conversation", async (t) => {
  const { desk, events, home, id, ops } = await setup(t);
  await assert.rejects(async () => ops.run("askHandoff", { id }), /Nothing to hand off/);
  const first = (await ops.run("send", { id, text: "one slow" })).chat;
  await assert.rejects(async () => ops.run("askHandoff", { id }), /is busy/);
  await until(() => finished(events));
  desk.wakes.setAutomatic(false);
  const { claimed } = desk.wakes;
  t.mock.method(desk.wakes, "claimed", (...args) => {
    claimed(...args);
    if (!desk.chats.sessions.get(id).record.fromHandoff)
      desk.chats.handoff(id, { goal: "Ship search", next: "Write tests" });
  });
  await ops.run("askHandoff", { id });
  await until(() => events.some((e) => e.event === "continued"));
  const moved = events.find((e) => e.event === "continued").value;
  assert.equal(moved.from, first);
  assert.equal(desk.chats.list(id).find((c) => c.current).id, moved.to);
  await until(() => finished(events, 3));
  assert.match(fakeLog(home).filter((l) => l.got).at(-1).got, /Ship search/);
  assert.ok(desk.state.mail.every((m) => !m.held));
});

test("a conversation started by a handoff cannot hand off before doing any work", async (t) => {
  const { desk, id, ops } = await setup(t);
  await ops.run("send", { id, text: "slow" });
  desk.state.chats[id][0].fromHandoff = true;
  assert.throws(() => desk.chats.handoff(id, { goal: "g", next: "n" }), /just started/);
});

test("automatic handoffs scale to reported context capacity", async t => {
  const { desk, ops } = await setup(t);
  assert.equal(desk.chats.sizeLimit({}), 150000);
  assert.equal(desk.chats.sizeLimit({ contextWindow: 128000 }), 96000);
  await ops.run("setting", { handoffPercent: 60 });
  assert.equal(desk.chats.sizeLimit({ contextWindow: 1000000 }), 600000);
});

test("a large automatic conversation is asked for a handoff once, and never one the user is typing in", async (t) => {
  const { desk, events, home, id, ops } = await setup(t);
  desk.state.handoffTokens = 100;
  await ops.run("send", { id, text: "hello" });
  await until(() => finished(events));
  const record = desk.state.chats[id][0];
  record.context = 500;
  await ops.run("send", { id, text: "again" });
  await until(() => finished(events, 2));
  assert.equal(desk.state.mail.filter((m) => m.kind === "wrapup").length, 0);
  assert.ok(desk.chats.transcriptOf(id).items.some((i) => i.kind === "note" && /hand off/.test(i.text)));
  record.context = 500;
  const wake = { id: "w1", user: false, kind: "message", label: "Message", from: null, body: "Next job" };
  desk.state.mail.unshift({ id: "w1", kind: "message", toId: id, body: "Next job" });
  await desk.chats.send(id, { text: "Next job", wake });
  await until(() => fakeLog(home).some((l) => l.got?.startsWith("[Blackseal · time to hand off")));
  await until(() => desk.chats.transcriptOf(id)?.busy === false);
  assert.equal(desk.state.mail.filter((m) => m.kind === "wrapup").length, 1);
  assert.equal(desk.chats.list(id).length, 1);
});

test("a handoff that cannot start keeps the old conversation current", async (t) => {
  const { desk, events, id, ops } = await setup(t);
  const first = (await ops.run("send", { id, text: "one" })).chat;
  await until(() => finished(events));
  t.mock.method(require("../core/chat.cjs"), "open", () => { throw Error("fixture open failure"); });
  const wake = { id: "h1", user: false, kind: "handoff", label: "Handoff", from: null, body: "Goal: x" };
  await assert.rejects(desk.chats.send(id, { text: "Goal: x", wake }), /fixture open failure/);
  const chats = desk.chats.list(id);
  assert.equal(chats.length, 1);
  assert.equal(chats[0].id, first);
  assert.equal(chats[0].current, true);
});

test("task modes reach a single provider request, hide the prompt in chat and roll back", async t => {
  const { desk, id, ops, events, home } = await setup(t);
  await ops.run("setting", { usagePilot: true });
  await ops.run("send", { id, text: "change label slow", mode: "quick" });
  assert.throws(() => desk.chats.askHandoff(id), /busy/);
  assert.equal(desk.snapshot().taskUsage[0].mode, "quick");
  await until(() => finished(events));
  assert.match(fakeLog(home).find(l => l.got).got, /Quick Fix.*150 lines/);
  assert.equal(desk.chats.transcriptOf(id).items.find(i => i.kind === "user").text, "change label slow");
  await ops.run("setting", { usagePilot: false });
  await ops.run("send", { id, text: "plain", mode: "quick" });
  await until(() => finished(events, 2));
  assert.equal(fakeLog(home).filter(l => l.got).at(-1).got, "plain");
  assert.equal(desk.snapshot().taskUsage[0].mode, undefined);
});
