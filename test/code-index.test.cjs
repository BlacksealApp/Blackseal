const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { lookup } = require("../core/code-index.cjs");
const { prompt, select, charge } = require("../core/scope.cjs");
const summary = require("../core/test-summary.cjs");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "index-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, text) => fs.writeFileSync(path.join(root, file), text);
  const git = (...args) => execFileSync("git", args, { cwd: root });
  git("init", "-q");
  fs.mkdirSync(path.join(root, "test"));
  fs.mkdirSync(path.join(root, "dist"));
  put("a.js", "function apple() {\n  return 2;\n}");
  put("test/a.test.js", "const verify = true;");
  for (const f of ["b.js", "c.js", "d.js", "dist/z.js", ".env.js", "x.generated.js"]) put(f, "const value = 1;");
  put("binary.js", "a\0b");
  fs.symlinkSync(__filename, path.join(root, "link.js"));
  put("ignored.js", "const ignored = 1;");
  git("add", ".");
  put(".gitignore", "ignored.js");
  put("untracked.js", "const privateName = 1;");
  const turn = { task: { mode: "quick", id: "a" } };
  const call = args => lookup(root, turn, args);
  return { root, put, turn, call, read: (file, options) => call({ action: "read", file, ...options }) };
}

test("project boundaries, symbol refresh, tests, bounded reads and changed lines", async t => {
  const { put, turn, call, read } = fixture(t);
  const search = query => call({ action: "search", query });
  assert.equal((await search("apple")).hits[0].line, 1);
  assert.deepEqual((await call({ action: "tests", file: "a.js" })).tests, ["test/a.test.js"]);
  for (const f of ["../a.js", "link.js", "binary.js", "untracked.js", "ignored.js", ".env.js", "dist/z.js", "x.generated.js"]) await assert.rejects(read(f));
  assert.equal((await read("a.js")).lines, 3);
  assert.equal((await read("a.js")).unchanged, true);
  put("a.js", "function pear() {\n  return 2;\n}");
  assert.deepEqual((await read("a.js")).changed, [{ line: 1, text: "function pear() {" }]);
  assert.equal((await search("apple")).hits.length, 0);
  assert.equal((await search("pear")).hits[0].file, "a.js");
  assert.match((await read("a.js", { reread: true })).text, /pear/);
  turn.task = { mode: "deep", id: "b" };
  assert.match((await read("a.js")).text, /pear/);
  put("a.js", "x\n".repeat(130));
  assert.equal((await read("a.js", { count: 1000 })).lines, 100);
  put("a.js", "x".repeat(30000));
  assert.equal((await read("a.js")).text.length, 10000);
});

test("scope is opt-in and a fourth file can be justified without storing arbitrary content", async t => {
  const { read, turn } = fixture(t);
  assert.equal(prompt(select(false, "quick")), "");
  assert.equal(select(true, "unknown"), null);
  for (const f of ["a.js", "b.js", "c.js"]) await read(f);
  await assert.rejects(read("d.js", { reason: "private details" }), /reason/);
  assert.ok((await read("d.js", { reason: "dependency" })).text);
  assert.equal(turn.task.reason, "dependency");
  assert.equal(turn.task.readFiles, 4);
  assert.throws(() => charge({ task: { mode: "standard" } }, "a", 501), /reason/);
  assert.doesNotThrow(() => charge({ task: { mode: "deep" } }, "a", 999));
});

test("test totals include first failure even beyond display clipping", () => {
  const output = "pass\n".repeat(3000) + "not ok 9 - stale content\n# tests 10\n# pass 9\n# fail 1";
  assert.match(summary(output, 1), /pass 9.*fail 1.*exit 1.*stale content/);
  assert.match(summary("ℹ tests 1\nℹ pass 1\nℹ fail 0", 0), /pass 1.*exit 0/);
  assert.equal(summary("Some other output", 0), undefined);
});

test("daemon lookup uses the calling worktree, stores only scope counters and stops on rollback", async t => {
  const { root, turn } = fixture(t);
  const state = { usagePilot: true, taskUsage: [turn.task] };
  const jobs = new Map([["agent", { key: "session", cwd: root, session: { turn } }]]);
  const desk = { jobs, state, chats: { sessions: new Map() }, save() {}, sync() {} };
  const tools = require("../core/tools.cjs")(desk);
  const read = token => tools.call({ token, name: "code", args: { action: "read", file: "a.js", cwd: "/other" } });
  await assert.rejects(read("wrong"), /Inactive session/);
  assert.match((await read("session")).text, /apple/);
  assert.equal((await read("session")).unchanged, true);
  assert.deepEqual(state.taskUsage, [{ id: "a", mode: "quick", readFiles: 1, readLines: 3 }]);
  state.usagePilot = false;
  await assert.rejects(read("session"), /active pilot/);
});

test("a name that only ends in min or bundle is searched, a minified file is not", async t => {
  const f = fixture(t);
  for (const name of ["admin.js", "unbundle.js", "app.min.js", "min.js", "app-bundle.js"]) f.put(name, "const marker = 1;");
  execFileSync("git", ["add", "."], { cwd: f.root });
  const { hits } = await f.call({ action: "literal", query: "marker" });
  assert.deepEqual(hits.map(hit => hit.file).sort(), ["admin.js", "unbundle.js"]);
});

test("literal search preserves punctuation and bounds results within tracked sources", async t => {
  const { put, call } = fixture(t);
  const search = query => call({ action: "literal", query });
  for (const file of ["ignored.js", "untracked.js", "dist/z.js"]) put(file, "a.*[X]");
  put("a.js", "aXX\n" + ("z".repeat(500) + "a.*[X]\n").repeat(17));
  const { hits, partial } = await search("a.*[X]");
  assert.equal(hits.length, 16);
  assert.ok(partial);
  assert.equal(hits[0].line, 2);
  assert.equal(hits[0].column, 501);
  assert.ok(hits.every(h => h.file === "a.js" && h.text.length <= 240 && h.text.includes("a.*[X]")));
  assert.deepEqual((await search("a.*[x]")).hits, []);
  await assert.rejects(search(""));
});

test("private disk filters reuse unchanged files and isolate roots and exclusions", async t => {
  const a = fixture(t), b = fixture(t);
  const dir = path.join(a.root, ".index");
  const find = (f, query) => lookup(f.root, f.turn, { action: "literal", query }, dir);
  a.put("a.js", "distinctive phrase");
  assert.equal((await find(a, "distinctive")).hits.length, 1);
  const disk = path.join(dir, fs.readdirSync(dir)[0]);
  assert.equal(fs.statSync(disk).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(disk, "utf8"), /distinctive|a\.js/);
  const ino = fs.statSync(disk).ino;
  assert.equal((await find(a, "missing")).hits.length, 0);
  assert.equal(fs.statSync(disk).ino, ino);
  assert.equal((await find(b, "distinctive")).hits.length, 0);
  assert.equal(fs.readdirSync(dir).length, 2);
  a.put("a.js", "replacement phrase");
  assert.equal((await find(a, "replacement")).hits.length, 1);
  a.put(".gitignore", "a.js");
  assert.equal((await find(a, "replacement")).hits.length, 0);
});

test("search cursors resume across both tools, enforce a shared allowance and reset per task", async t => {
  const { root, put, turn } = fixture(t);
  const transcripts = { claude: path.join(root, ".claude"), codex: path.join(root, ".codex") };
  const dir = path.join(transcripts.claude, "projects", require("../core/history.cjs").slug(root));
  fs.mkdirSync(dir, { recursive: true });
  const id = "aaaaaaaa-1111-2222-3333-444444444444";
  fs.writeFileSync(path.join(dir, id + ".jsonl"), Array.from({ length: 5 }, (_, i) =>
    JSON.stringify({ type: "user", message: { content: "decision " + i + "x".repeat(6500) } })).join("\n"));
  const state = { usagePilot: true, cwd: root, panes: [{ id: "a", name: "A" }] };
  const jobs = new Map([["a", { key: "ticket", cwd: root, session: { turn } }]]);
  const tools = require("../core/tools.cjs")({ jobs, state, transcripts, save() {}, sync() {} });
  const call = (name, args) => tools.call({ token: "ticket", name, args });
  const code = args => call("code", args);
  const chat = args => call("conversations", args);
  put("a.js", "needle\n".repeat(18));
  const literal = { action: "literal", query: "needle" };
  const first = await code(literal);
  assert.equal(first.hits.length, 16);
  await assert.rejects(code({ ...literal, cursor: first.cursor, query: "other" }), /Invalid continuation/);
  const rest = await code({ ...literal, cursor: first.cursor });
  assert.deepEqual(rest.hits.map(h => h.line), [17, 18]);
  await assert.rejects(code({ ...literal, cursor: first.cursor }), /Invalid continuation/);
  const query = { action: "search", query: "decision" };
  const found = await chat(query);
  assert.deepEqual(found.matches.map(m => m.n), [5,4,3]);
  assert.deepEqual((await chat({ ...query, cursor: found.cursor })).matches.map(m => m.n), [2,1]);
  turn.task = { id: "b", mode: "quick" };
  put("a.js", "z".repeat(9900));
  const read = { action: "read", file: "a.js" };
  const history = { action: "read", id, from: 1, to: 2 };
  const [excerpt, paused] = await Promise.all([code(read), chat(history)]);
  assert.equal(excerpt.text.length, 9900);
  assert.ok(paused.paused);
  const resumed = await chat({ ...history, cursor: paused.cursor });
  assert.equal(resumed.messages.length, 2);
  put("a.js", "w".repeat(9900));
  const blocked = await code(read);
  assert.ok(blocked.paused);
  assert.equal(turn.task.readLines, 1);
  assert.equal((await code({ ...read, cursor: blocked.cursor })).text[0], "w");
  const pending = await chat(history);
  turn.task = { id: "c", mode: "deep" };
  await assert.rejects(chat({ ...history, cursor: pending.cursor }), /Invalid continuation/);
  assert.equal((await chat(history)).messages.length, 2);
});

test("pilot bridge publishes literal, semantic and continuation arguments", t => {
  const { root } = fixture(t);
  const ticket = path.join(root, "ticket.json");
  fs.writeFileSync(ticket, JSON.stringify({ usagePilot: true, socket: path.join(root, "none.sock") }));
  const { result } = JSON.parse(execFileSync(process.execPath, ["core/bridge.cjs", ticket], {
    input: '{"id":1,"jsonrpc":"2.0","method":"tools/list"}\n',
  }));
  const properties = name => result.tools.find(tool => tool.name === name).inputSchema.properties;
  assert.ok(properties("code").action.enum.includes("literal"));
  assert.equal(properties("conversations").semantic.type, "boolean");
  for (const name of ["code", "conversations"]) assert.equal(properties(name).cursor.type, "string");
});

test("inspect combines a bounded literal excerpt and test paths without duplicate charges", async t => {
  const { turn, call, put, read } = fixture(t);
  put("a.js", "one\ntwo\nthree\nfour\nfive\nfunction apple() {}\nend");
  const args = {action:"inspect", file:"a.js", query:"apple", count:4};
  const first = await call(args);
  assert.equal(first.start,3);
  assert.equal(first.text,"three\nfour\nfive\nfunction apple() {}");
  assert.deepEqual(first.related,["test/a.test.js"]);
  assert.equal((await read("a.js",{start:3,count:4})).unchanged,true);
  assert.equal(turn.task.readLines,4);
  assert.equal((await call({...args,count:1})).text,"function apple() {}");
  await assert.rejects(call({...args,query:"absent"}), /not found/);
  await assert.rejects(call({...args,file:"ignored.js"}), /tracked/);
  await assert.rejects(call({...args,file:"link.js"}), /unavailable/);
});

test("another worktree of the project can be read, and no other folder", async t => {
  const { root, call } = fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: root });
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "one");
  const other = root + "-other";
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  git("worktree", "add", "-q", other);
  fs.writeFileSync(path.join(other, "a.js"), "function plum() {}");
  assert.equal((await call({ action: "search", query: "plum", folder: other })).hits[0].file, "a.js");
  assert.equal((await call({ action: "search", query: "plum" })).hits.length, 0);
  for (const folder of [path.dirname(root), path.join(other, "test"), "test", 3])
    await assert.rejects(call({ action: "search", query: "plum", folder }), /worktree of this project/);
});
