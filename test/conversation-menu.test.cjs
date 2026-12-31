const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

function fixture(file) {
  const actions = {}, calls = [], menus = [], confirmations = [], opened = [];
  const a = { id: "agent", name: "Oberon", kind: "codex", chatty: true };
  const chats = [{ id: "first", title: "Earlier", at: 1 }, { id: "second", title: "Current", at: 2 }];
  const state = { chat: chats[1] };
  const context = {
    WINDOWS: false, document: { addEventListener() {} }, PROVIDERS: { codex: { via: "Codex" } },
    on() {}, setInterval() {},
    ui: { panels: [], agentFolders: [] }, page() {}, act: handlers => Object.assign(actions, handlers),
    folderOfAgent: () => null, moveAgentToFolder() {}, createAgentFolder() {}, promptFolder() {},
    $: () => null, current: () => a, agent: () => a, chatOf: () => ({ chat: state.chat }),
    ago: () => "just now", kbd: () => "", canContinue: () => false, questions: () => [],
    menu: (anchor, items) => menus.push(items.filter(Boolean)),
    confirm: options => confirmations.push(options), toast() {},
    openChat: async (...args) => opened.push(args),
    call: async (op, args) => { calls.push({ op, ...args }); return chats; },
  };
  const source = fs.readFileSync(path.join(__dirname, "../ui/js/views", file), "utf8")
    .replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
  vm.runInNewContext(source, context);
  return { actions, calls, menus, confirmations, opened, state, chats };
}

test("history removes an unopened conversation without navigating away", async () => {
  const f = fixture("agent.js");
  await f.actions.history({});
  const earlier = f.menus[0].find(item => item.label === "Earlier");
  earlier.action.run();
  assert.equal(f.opened.length, 0);
  await f.confirmations[0].actions[0].run();
  assert.deepEqual(f.calls.at(-2), { op: "removeChat", id: "agent", chat: "first" });
  assert.equal(f.opened.length, 0);
  assert.equal(f.state.chat.id, "second");
});

test("removing the open conversation reloads it only if it is still selected", async () => {
  for (const moved of [false, true]) {
    const f = fixture("agent.js");
    await f.actions.history({});
    f.menus[0].find(item => item.label === "Current").action.run();
    if (moved) f.state.chat = f.chats[0];
    await f.confirmations[0].actions[0].run();
    assert.deepEqual(f.opened, moved ? [] : [["agent"]]);
  }
});

test("shift-clicking the trash button removes without confirming", async () => {
  const f = fixture("agent.js");
  await f.actions.history({});
  await f.menus[0].find(item => item.label === "Earlier").action.run({ shiftKey: true });
  assert.equal(f.confirmations.length, 0);
  assert.deepEqual(f.calls.at(-2), { op: "removeChat", id: "agent", chat: "first" });
});

test("history reopens after removing or cancelling", async () => {
  const f = fixture("agent.js");
  await f.actions.history({});
  await f.menus[0].find(item => item.label === "Earlier").action.run({ shiftKey: true });
  assert.equal(f.menus.length, 2);
  f.menus[1].find(item => item.label === "Earlier").action.run();
  await f.confirmations[0].actions[1].run();
  assert.equal(f.menus.length, 3);
});

test("agent menus contain agent actions and leave conversation actions on the conversation", () => {
  const f = fixture("agents.js");
  for (const action of ["agentMenu", "agentMore"]) {
    f.actions[action]({ dataset: { id: "agent" } });
    const labels = f.menus.at(-1).map(item => item.label).filter(Boolean);
    assert.ok(labels.includes("Edit agent"));
    assert.ok(labels.includes("Delete agent"));
    assert.ok(!labels.includes("Agent info"));
    assert.ok(!labels.some(label => /Mac Control/i.test(label)));
    assert.ok(!labels.some(label => /Conversation/i.test(label)));
  }
});
