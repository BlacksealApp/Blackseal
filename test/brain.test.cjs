const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const brain = require("../core/brain.cjs");

function vault(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bs-brain-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "Notes"));
  return dir;
}

test("saving the 601st note returns its name and rev instead of throwing", (t) => {
  const dir = vault(t);
  for (let i = 0; i < 600; i++) fs.writeFileSync(path.join(dir, "Notes", `n${String(i).padStart(3, "0")}.md`), "x");
  const saved = brain.tool(dir, { action: "write", name: "Notes/zzz", text: "hello" });
  assert.equal(saved.saved, true);
  assert.equal(saved.name, "Notes/zzz");
  assert.equal(fs.readFileSync(path.join(dir, "Notes/zzz.md"), "utf8"), "hello");
  assert.match(saved.rev, /^[0-9a-f]{64}$/);
});

test("a taken name past the 600 listed notes is refused, not saved elsewhere", (t) => {
  const dir = vault(t);
  for (let i = 0; i < 600; i++) fs.writeFileSync(path.join(dir, "Notes", `n${String(i).padStart(3, "0")}.md`), "x");
  fs.writeFileSync(path.join(dir, "zeta.md"), "kept");
  assert.throws(() => brain.tool(dir, { action: "write", name: "zeta", text: "other" }));
  assert.equal(fs.readFileSync(path.join(dir, "zeta.md"), "utf8"), "kept");
  assert.equal(fs.existsSync(path.join(dir, "Notes/zeta.md")), false);
});

test("read and brief accept a name with .md", (t) => {
  const dir = vault(t);
  fs.writeFileSync(path.join(dir, "Notes/Foo.md"), "body");
  assert.equal(brain.tool(dir, { action: "read", name: "Notes/Foo.md" }).text, "body");
  assert.match(brain.tool(dir, { action: "brief", name: "Notes/Foo.md" }).text, /body/);
});

test("a note that vanishes during load does not abort the vault", (t) => {
  const dir = vault(t);
  fs.writeFileSync(path.join(dir, "Notes/a.md"), "a");
  fs.symlinkSync(path.join(dir, "missing.md"), path.join(dir, "Notes/b.md"));
  fs.mkdirSync(path.join(dir, "Notes/c.md"));
  assert.deepEqual(brain.load(dir).map((n) => n.name), ["Notes/a"]);
});

test("a note that is not valid UTF-8 can still be saved with the rev load gave", (t) => {
  const dir = vault(t);
  const file = path.join(dir, "Notes/odd.md");
  fs.writeFileSync(file, Buffer.from([0x68, 0xff, 0x69]));
  const note = brain.load(dir)[0];
  brain.write(dir, { name: note.name, text: "fixed", rev: note.rev });
  assert.equal(fs.readFileSync(file, "utf8"), "fixed");
});

test("writing into a folder that does not exist gives the folder message", (t) => {
  const dir = vault(t);
  assert.throws(
    () => brain.write(dir, { name: "Nope/deep/x", text: "t" }),
    /existing folder inside this vault/,
  );
  assert.throws(
    () => brain.write(dir, { name: "Notes/gone", text: "t", rev: "abc" }),
    /changed on disk/,
  );
});
