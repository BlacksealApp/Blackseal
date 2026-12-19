const test = require("node:test"),
  assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const { frames, send } = require("../core/wire.cjs");

function socket() {
  const s = new PassThrough();
  s.written = [];
  return s;
}

test("messages split across chunks arrive whole and in order", () => {
  const s = socket(),
    got = [];
  frames(s, (m) => got.push(m));
  const text = JSON.stringify({ a: 1 }) + "\n" + JSON.stringify({ b: "two" }) + "\n";
  for (const c of text.match(/[^]{1,3}/g)) s.write(c);
  assert.deepEqual(got, [{ a: 1 }, { b: "two" }]);
});

test("several messages in one chunk and blank lines", () => {
  const s = socket(),
    got = [];
  frames(s, (m) => got.push(m));
  s.write('{"n":1}\n\n{"n":2}\n{"n"');
  assert.deepEqual(got, [{ n: 1 }, { n: 2 }]);
  s.write(":3}\n");
  assert.deepEqual(got, [{ n: 1 }, { n: 2 }, { n: 3 }]);
});

test("a multi-byte character cut between chunks is not corrupted", () => {
  const s = socket(),
    got = [];
  frames(s, (m) => got.push(m));
  const bytes = Buffer.from(JSON.stringify({ text: "héllo 😀 日本" }) + "\n");
  for (let n = 0; n < bytes.length; n++) s.write(bytes.subarray(n, n + 1));
  assert.deepEqual(got, [{ text: "héllo 😀 日本" }]);
});

test("a line that is not JSON closes the connection", () => {
  const s = socket(),
    got = [];
  frames(s, (m) => got.push(m));
  s.write('{"ok":1}\nnot json\n{"after":1}\n');
  assert.deepEqual(got, [{ ok: 1 }]);
  assert.equal(s.destroyed, true);
});

test("a frame over the limit closes the connection, one under it does not", () => {
  const ok = socket(),
    big = socket(),
    got = [];
  frames(ok, (m) => got.push(m), 100);
  ok.write('{"x":"' + "a".repeat(60) + '"}\n');
  assert.equal(got.length, 1);
  assert.equal(ok.destroyed, false);
  frames(big, (m) => got.push(m), 100);
  big.write('{"x":"' + "a".repeat(60));
  assert.equal(big.destroyed, false);
  big.write("b".repeat(60));
  assert.equal(big.destroyed, true);
  assert.equal(got.length, 1);
});

test("send writes one line per message and ignores closed sockets", () => {
  const s = socket(),
    chunks = [];
  s.on("data", (c) => chunks.push(String(c)));
  send(s, { a: 1 });
  send(s, { b: 2 });
  assert.equal(chunks.join(""), '{"a":1}\n{"b":2}\n');
  s.destroy();
  assert.doesNotThrow(() => send(s, { c: 3 }));
});
