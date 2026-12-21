const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const { openStore, loadState, writeAtomic } = require("../core/store.cjs"),
  { fakeHome } = require("./fakes.cjs");

const dir = (t) => {
  const d = path.join(fakeHome(t), "data");
  fs.mkdirSync(d, { recursive: true });
  return d;
};

test("a damaged workspace file is set aside and the backup is used", (t) => {
  const data = dir(t),
    file = path.join(data, "workspace.json");
  fs.writeFileSync(file, JSON.stringify({ panes: [{ id: "a1", name: "Vega" }] }));
  loadState(file);
  assert.ok(fs.existsSync(file + ".backup"));
  fs.writeFileSync(file, '{"panes": [ {"id"');
  const { state, recovered } = loadState(file);
  assert.equal(state.panes[0].name, "Vega");
  assert.match(path.basename(recovered), /^workspace\.damaged-\d+\.json$/);
  assert.equal(fs.readFileSync(recovered, "utf8"), '{"panes": [ {"id"');
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).panes[0].name, "Vega");
  assert.equal(openStore(data).state.panes[0].name, "Vega");
});

test("a saved file that cannot be read stops the start and is left in place", (t) => {
  for (const [name, unreadable] of [
    ["workspace.json", "workspace.json"],
    ["workspace.json", "workspace.json.backup"],
    ["mail.json", "mail.json.backup"],
  ]) {
    const data = dir(t),
      file = path.join(data, name);
    if (name !== unreadable) fs.writeFileSync(file, "[broken");
    fs.mkdirSync(path.join(data, unreadable));
    const before = fs.readdirSync(data);
    assert.throws(() => openStore(data), { code: "EISDIR" });
    assert.deepEqual(fs.readdirSync(data), before);
  }
});

test("a damaged file with no usable backup starts empty but keeps the damaged copy", (t) => {
  const data = dir(t),
    file = path.join(data, "workspace.json");
  fs.writeFileSync(file, "not json");
  fs.writeFileSync(file + ".backup", JSON.stringify({ nope: true }));
  const { state, recovered } = loadState(file);
  assert.equal(state, null);
  assert.ok(fs.existsSync(recovered));
  const store = openStore(data);
  assert.equal(store.fresh, true);
  assert.deepEqual(store.state.panes, []);
});

test("a missing file is a fresh start with nothing recovered", (t) => {
  assert.deepEqual(loadState(path.join(dir(t), "workspace.json")), { state: null, recovered: null });
});

test("the first load keeps a before-daemon copy and later loads leave it alone", (t) => {
  const data = dir(t),
    file = path.join(data, "workspace.json");
  fs.writeFileSync(file, JSON.stringify({ panes: [{ id: "a1" }], marker: 1 }));
  loadState(file);
  assert.equal(JSON.parse(fs.readFileSync(file + ".before-daemon", "utf8")).marker, 1);
  fs.writeFileSync(file, JSON.stringify({ panes: [{ id: "a1" }], marker: 2 }));
  loadState(file);
  assert.equal(JSON.parse(fs.readFileSync(file + ".before-daemon", "utf8")).marker, 1);
  assert.equal(JSON.parse(fs.readFileSync(file + ".backup", "utf8")).marker, 2);
});

test("no before-daemon copy for an empty workspace or one already moved to chats", (t) => {
  const a = path.join(dir(t), "workspace.json");
  fs.writeFileSync(a, JSON.stringify({ panes: [] }));
  loadState(a);
  assert.equal(fs.existsSync(a + ".before-daemon"), false);
  const b = path.join(dir(t), "workspace.json");
  fs.writeFileSync(b, JSON.stringify({ panes: [{ id: "x" }], chatsMigrated: true }));
  loadState(b);
  assert.equal(fs.existsSync(b + ".before-daemon"), false);
});

test("writes replace the file whole and leave no temporary files, even when they fail", (t) => {
  const data = dir(t),
    file = path.join(data, "a.json");
  writeAtomic(file, "one");
  writeAtomic(file, "two");
  assert.equal(fs.readFileSync(file, "utf8"), "two");
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), "600");
  assert.deepEqual(fs.readdirSync(data), ["a.json"]);
  assert.throws(() => writeAtomic(path.join(data, "missing", "b.json"), "x"));
  assert.deepEqual(fs.readdirSync(data), ["a.json"]);
  fs.mkdirSync(path.join(data, "folder"));
  assert.throws(() => writeAtomic(path.join(data, "folder"), "x"));
  assert.deepEqual(fs.readdirSync(data).sort(), ["a.json", "folder"]);
});

test("flush writes the workspace and mail separately and only when something changed", (t) => {
  const data = dir(t);
  const store = openStore(data);
  store.state.panes.push({ id: "a1", name: "Vega" });
  store.state.mail.unshift({ id: "m1", body: "hi" });
  store.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(data, "workspace.json"), "utf8"));
  assert.equal(saved.panes[0].name, "Vega");
  assert.equal(saved.mail, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, "mail.json"), "utf8"))[0].id, "m1");
  const before = fs.statSync(path.join(data, "workspace.json")).mtimeMs;
  store.flush();
  assert.equal(fs.statSync(path.join(data, "workspace.json")).mtimeMs, before);
  const again = openStore(data);
  assert.equal(again.state.mail[0].id, "m1");
  assert.equal(again.fresh, false);
});

test("mail is capped on disk", (t) => {
  const data = dir(t);
  const store = openStore(data);
  for (let n = 0; n < 350; n++) store.state.mail.push({ id: "m" + n });
  store.flush();
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, "mail.json"), "utf8")).length, 300);
});

test("damaged mail is preserved, backup survives and uncertain deliveries wait for review", t => {
  for (const damage of ["[", "null", "{}", "[null]", '[{"id":3}]']) {
    const data = dir(t), file = path.join(data, "mail.json");
    const store = openStore(data);
    store.state.mail = [{ id: "one", body: "saved" }];
    store.flush();
    store.state.mail.unshift({ id: "two", wake: true, heldUntil: 1 });
    store.flush();
    assert.equal(fs.statSync(file + ".backup").mode & 0o777, 0o600);
    fs.writeFileSync(file, damage);
    const restored = openStore(data);
    assert.deepEqual(restored.state.mail.map(m => m.id), ["two", "one"]);
    assert.match(restored.state.mail[0].held, /review/i);
    assert.equal(restored.state.mail[0].heldUntil, undefined);
    restored.flush();
    assert.equal(fs.readFileSync(restored.mailDamage, "utf8"), damage);
    assert.deepEqual(openStore(data).state.mail, restored.state.mail);
  }
});

test("first launch preserves unreadable mail bytes and refuses to replace a directory", t => {
  const data = dir(t), file = path.join(data, "mail.json");
  fs.writeFileSync(file, "[broken");
  const store = openStore(data);
  store.flush();
  assert.equal(fs.readFileSync(store.mailDamage, "utf8"), "[broken");
  assert.deepEqual(store.state.mail, []);
  fs.renameSync(file, file + ".old");
  fs.mkdirSync(file);
  assert.throws(() => openStore(data), /EISDIR|regular file/);
});
