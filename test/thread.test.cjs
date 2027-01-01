const test = require("node:test");
const assert = require("node:assert/strict");

test("history groups only linked parts and keeps independent chats", async () => {
  const { heads } = await import("../ui/js/thread.js");
  const chats = [{ id: "new" }, { id: "c", previous: "b" }, { id: "b", previous: "a" }, { id: "a", previous: "gone" }];
  const threads = heads(chats);
  assert.deepEqual(threads.map(x => x.chat.id), ["new", "c"]);
  assert.deepEqual([...threads[1].ids], ["c", "b", "a"]);
  assert.deepEqual(heads(chats.filter(c => c.id !== "b")).map(x => x.chat.id), ["new", "c", "a"]);
});

test("previous parts load on demand, keep unique keys and search only visible messages", async () => {
  const { Thread, findMessages } = await import("../ui/js/thread.js");
  const calls = [];
  const load = async cursor => {
    calls.push(cursor);
    const id = cursor === "c" ? "b" : "a";
    return { id, previous: "a", items: [{ key: "n1", kind: "text", text: "Rollover " + id + " earlier" }] };
  };
  const thread = new Thread({ id: "c", previous: "b" }, load);
  assert.deepEqual(calls, []);
  await Promise.all([thread.earlier(), thread.earlier()]);
  assert.deepEqual(calls, ["c"]);
  await thread.earlier();
  await thread.earlier();
  assert.deepEqual(calls, ["c", "b"]);
  assert.equal(thread.previous, null);
  const items = [...thread.older, { key: "n1", kind: "user", text: "Later <system-reminder>earlier rollover</system-reminder>" },
    { key: "tool", kind: "tool", text: "earlier rollover" }];
  assert.deepEqual(findMessages(items, "earlier ROLLOVER").map(h => h.key), ["b:n1", "a:n1"]);
  assert.equal(findMessages(items, "  ").length, 0);
  assert.equal(findMessages(items, "later")[0].snippet.trim(), "Later");
  assert.equal(thread.older.filter(item => item.kind === "note").length, 2);
});

test("earlier messages cannot come from an unexpected session", async () => {
  const { Thread } = await import("../ui/js/thread.js");
  const thread = new Thread({ id: "b", previous: "a" }, async () => ({ id: "other", items: [] }));
  await assert.rejects(thread.earlier(), /changed/);
  assert.equal(thread.older.length, 0);
});
