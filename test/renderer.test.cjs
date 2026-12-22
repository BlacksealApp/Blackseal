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
