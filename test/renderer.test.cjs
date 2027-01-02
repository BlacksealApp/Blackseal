require("../scripts/strip.cjs");
const test = require("node:test"), assert = require("node:assert/strict");
const calls = [];
global.window = {
  addEventListener() {},
  Transcript: require("../ui/js/transcript.js"),
  desk: { action(op, args) {
    const { promise, resolve, reject } = Promise.withResolvers();
    calls.push({ op, args, resolve, reject });
    return promise;
  } },
};
global.document = { addEventListener() {} };
global.addEventListener = () => {};
Object.defineProperty(global, "localStorage", { value: { getItem() {}, setItem() {} } });
const id = "agent";
const snapshot = chat => ({ agent: id, chat: { id: chat }, transcript: {}, seq: 0 });
const next = op => {
  const call = calls.shift();
  assert.equal(call?.op, op);
  return call;
};

test("the last selection wins across all six response orders and early stream events", async () => {
  const { openChat, chatOf } = await import("../ui/js/chats.js");
  const { emit } = await import("../ui/js/store.js");
  for (const order of ["abc", "acb", "bac", "bca", "cab", "cba"]) {
    const work = {};
    for (const chat of "abc") {
      const pending = openChat(id, order + chat);
      work[chat] = { pending, ...next("openChat") };
    }
    for (const chat of "abc") emit("chat", { agent: id, chat: order + chat, seq: 1, kind: "user", value: { text: chat } });
    for (const chat of order) {
      work[chat].resolve(snapshot(order + chat));
      await work[chat].pending;
    }
    assert.equal(chatOf(id).chat.id, order + "c");
    assert.deepEqual(chatOf(id).t.items.map(i => i.text), ["c"]);
  }
  assert.equal(calls.length, 0);
});

test("late acceptance and rejection cannot redirect a different conversation or overwrite its draft", async () => {
  const { openChat, chatOf, draftOf, send } = await import("../ui/js/chats.js");
  for (const accepted of [false, true]) {
    const choose = async chat => {
      const request = openChat(id, chat);
      next("openChat").resolve(snapshot(chat));
      await request;
    };
    await choose("first");
    draftOf(id).text = "outgoing";
    const sending = send(id);
    const call = next("send");
    assert.equal(call.args.chat, "first");
    await choose("second");
    draftOf(id).text = "private";
    if (accepted) {
      call.resolve({ chat: "first" });
      await sending;
    } else {
      call.reject(Error("offline"));
      await assert.rejects(sending, /offline/);
    }
    assert.equal(chatOf(id).chat.id, "second");
    assert.equal(draftOf(id).text, "private");
    assert.equal(calls.length, 0);
    await choose("first");
    assert.equal(draftOf(id).text, accepted ? "" : "outgoing");
  }
});

test("note autosave and navigation share a writer and always use the last confirmed revision", async () => {
  const { saveEdits } = await import("../ui/js/note-save.js");
  for (let changes = 0; changes <= 12; changes++) {
    const edit = { name: "Note", dirty: true, rev: 1, text: "0" };
    let current = 1, stored;
    async function write({ rev, text }) {
      assert.equal(rev, current);
      if (current <= changes) edit.text = String(current);
      await Promise.resolve();
      stored = text;
      return ++current;
    }
    await Promise.all(Array.from({ length: 4 }, () => saveEdits(edit, write)));
    assert.equal(stored, String(changes));
    assert.equal(current, changes + 2);
    assert.equal(edit.dirty, false);
    edit.dirty = true;
    await assert.rejects(saveEdits(edit, async () => { throw Error("conflict"); }), /conflict/);
    assert.equal(edit.dirty, true);
    assert.equal(edit.rev, current);
  }
});

test("docket renders In Progress, Up Next and Done sections with quick-remove buttons under the menu", async () => {
  const { desk, ui } = await import("../ui/js/store.js");
  const { docketPanel } = await import("../ui/js/views/docket.js");
  ui.docket = true;
  desk.docket = [
    { id: 1, text: "Build API", state: "doing", who: null },
    { id: 2, text: "Write docs", state: "open" },
    { id: 3, text: "Ship release", state: "done", doneBy: null, doneAt: Date.now() },
  ];
  const html = docketPanel();
  assert.ok(html.includes("<span>In progress</span>"));
  assert.ok(html.includes("<span>Up next</span>"));
  assert.ok(html.includes("<span>Done</span>"));
  assert.match(html, /class="dk-acts"[\s\S]*data-act="docketMenu" data-id="1"[\s\S]*data-act="docketRemove" data-id="1"/);
  assert.equal((html.match(/data-act="docketRemove"/g) || []).length, 3);
  ui.docket = false;
  desk.docket = [];
});

test("docket groups foldered items, shows empty folders, and tags done items", async () => {
  const { desk, ui } = await import("../ui/js/store.js");
  const { docketPanel } = await import("../ui/js/views/docket.js");
  ui.docket = true;
  desk.docketFolders = [
    { id: "df-1", name: "Bugs", open: true },
    { id: "df-2", name: "Later", open: true },
  ];
  desk.docket = [
    { id: 1, text: "Fix crash", state: "doing", who: null, folder: "df-1" },
    { id: 2, text: "Root task", state: "open" },
    { id: 3, text: "Old bug", state: "done", doneBy: null, doneAt: Date.now(), folder: "df-1" },
  ];
  const html = docketPanel();
  assert.ok(html.includes('data-dk-folder="df-1"'));
  assert.ok(html.includes('<span class="dk-fname">Bugs</span>'));
  assert.ok(html.includes("Drag items here"));
  assert.ok(html.includes("<span>Up next</span>"));
  assert.ok(html.includes("· Bugs</small>"));
  assert.equal(html.includes("<span>In progress</span>"), false);
  ui.docket = false;
  desk.docket = [];
  desk.docketFolders = [];
});

test("modelDisplayName and modelSummary show full model names and effort levels", async () => {
  const { desk } = await import("../ui/js/store.js");
  const { modelDisplayName, modelSummary, formatModelId } = await import("../ui/js/models.js");
  desk.models = {
    claude: [{ id: "claude-opus-5-6", label: "Opus 5.6", levels: ["low", "medium", "high", "xhigh", "max"] }],
    codex: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra", levels: ["low", "medium", "high"] }],
    antigravity: [{ id: "gemini-helium-high", label: "Gemini Helium (High)", levels: ["low", "medium", "high"] }],
    shell: [],
  };
  const claude = { id: "c", chatty: true, kind: "claude", provider: "claude", model: "claude-opus-5-6", effort: "high", label: "Opus H", runs: { model: "claude-opus-5-6", effort: "high" } };
  const codex = { id: "x", chatty: true, kind: "codex", provider: "codex", model: "", effort: "medium", label: "Astra M", runs: { model: "gpt-6.3-astra", effort: "medium" } };
  const gemini = { id: "g", chatty: true, kind: "gemini", provider: "antigravity", model: "gemini-helium-high", effort: "high", label: "Helium H", runs: { model: "gemini-helium-high", effort: "high" } };
  assert.equal(modelDisplayName(claude), "Opus 5.6");
  assert.equal(modelSummary(claude), "Opus 5.6 · High");
  assert.equal(modelDisplayName(codex), "GPT-6.3 Astra");
  assert.equal(modelSummary(codex), "GPT-6.3 Astra · Medium");
  assert.equal(modelDisplayName(gemini), "Helium");
  assert.equal(modelSummary(gemini), "Helium · High");
  assert.equal(formatModelId("claude-opus-5-6[1m]", "claude"), "Opus 5.6 · 1M context");
  assert.equal(formatModelId("gemini-pro-orchestrator-neon", "gemini"), "Orchestrator Neon");
  const { modelChoices } = await import("../ui/js/models.js");
  const grouped = modelChoices([
    { id: "gemini-helium-low", label: "Gemini Helium (Low)", levels: ["low", "medium", "high"] },
    { id: "gemini-helium-medium", label: "Gemini Helium (Medium)", levels: ["low", "medium", "high"] },
    { id: "gemini-helium-high", label: "Gemini Helium (High)", levels: ["low", "medium", "high"] },
    { id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)", levels: ["medium", "high"] },
    { id: "gemini-4-neon-high", label: "Gemini Neon (High)", levels: ["medium", "high"] },
  ], "gemini", "gemini-4-neon-medium", "medium");
  assert.deepEqual(grouped.map((m) => m.label), ["Helium", "Neon"]);
  assert.equal(grouped[0].id, "gemini-helium-medium");
  assert.equal(grouped[0].selected, false);
  assert.equal(grouped[1].selected, true);
});

test("renderDiff numbers hunks and emits line-level comment buttons in review mode", async () => {
  const { renderDiff } = await import("../ui/js/convo.js");
  const patch = "diff --git a/a.ts b/a.ts\nindex 123..456 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -10,2 +10,3 @@\n keep\n-old\n+new\n+extra\n";
  const html = renderDiff(patch, { id: "a1", file: "a.ts" });
  assert.ok(html.includes('data-act="rvLineComment" data-id="a1" data-file="a.ts" data-line="10"'));
  assert.ok(html.includes('data-act="rvLineComment" data-id="a1" data-file="a.ts" data-line="11"'));
  assert.ok(html.includes('data-act="rvLineComment" data-id="a1" data-file="a.ts" data-line="12"'));
  assert.equal(html.includes("diff --git"), false);
  assert.equal(html.includes('data-line="13"'), false);
  const plain = renderDiff(patch);
  assert.equal(plain.includes("rvLineComment"), false);
  assert.ok(plain.includes("diff --git"));
});

test("grow keeps an empty textarea at single-line height even when placeholder wraps", async () => {
  const { grow } = await import("../ui/js/app.js");
  const area = { value: "", dataset: { grow: "220" }, scrollHeight: 92, style: { height: "92px" } };
  grow(area);
  assert.equal(area.style.height, "");
  area.value = "hello\nworld";
  grow(area);
  assert.equal(area.style.height, "92px");
  area.value = "";
  grow(area);
  assert.equal(area.style.height, "");
});

test("worktreeHoldingBranch only matches sibling worktrees from the same repository", async () => {
  const { worktreeHoldingBranch } = await import("../ui/js/review.js");
  const review = {
    repoRoot: "/projects/app",
    commonDir: "/projects/app/.git",
    branch: "feature",
    knownRepos: [
      { name: "other", folder: "game", path: "/projects/game", commonDir: "/projects/game/.git", branch: "main" },
      { name: "legacy", folder: "legacy", path: "/projects/legacy", branch: "main" },
      { name: "app", folder: "app-wt", path: "/worktrees/app-wt", commonDir: "/projects/app/.git", branch: "wt-branch" },
      { name: "app", folder: "app", path: "/projects/app", commonDir: "/projects/app/.git", branch: "feature" },
    ],
  };
  assert.equal(worktreeHoldingBranch(review, "main"), null);
  assert.equal(worktreeHoldingBranch(review, "feature"), null);
  assert.equal(worktreeHoldingBranch(review, "wt-branch")?.path, "/worktrees/app-wt");
  assert.equal(worktreeHoldingBranch({ ...review, commonDir: null }, "wt-branch"), null);
});
