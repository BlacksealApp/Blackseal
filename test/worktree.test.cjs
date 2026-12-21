const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process");
const worktree = require("../core/worktree.cjs");

const sh = (cwd, ...args) =>
  cp.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bs-wt-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo"),
    data = path.join(dir, "data");
  fs.mkdirSync(repo);
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "user.email", "t@example.com");
  sh(repo, "config", "user.name", "T");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-qm", "first");
  return { repo, data };
}

test("agents whose names slug the same get separate branches and folders", async (t) => {
  const { repo, data } = fixture(t);
  const a = await worktree.create(data, repo, "Opus - H1", "id-aaaa");
  const b = await worktree.create(data, repo, "Opus H1", "id-bbbb");
  assert.notEqual(a.path, b.path);
  assert.notEqual(a.branch, b.branch);
  assert.match(a.branch, /id-aaaa/);
  assert.match(path.basename(a.path), /id-aaaa/);
  const again = await worktree.create(data, repo, "Opus - H1", "id-aaaa");
  assert.equal(again.path, a.path);
  await assert.rejects(worktree.create(data, repo, "x"), /agent id/);
});

test("an existing folder that is not the agent's worktree is refused", async (t) => {
  const { repo, data } = fixture(t);
  const a = await worktree.create(data, repo, "Vega", "v1");
  fs.rmSync(a.path, { recursive: true, force: true });
  fs.mkdirSync(a.path);
  await assert.rejects(worktree.create(data, repo, "Vega", "v1"), /not this agent's worktree/);
});

test("a worktree whose folder was deleted comes back with its work", async (t) => {
  const { repo, data } = fixture(t);
  const a = await worktree.create(data, repo, "Vega", "v1");
  fs.writeFileSync(path.join(a.path, "b.txt"), "agent\n");
  sh(a.path, "add", ".");
  sh(a.path, "commit", "-qm", "agent work");
  fs.rmSync(a.path, { recursive: true, force: true });
  const again = await worktree.create(data, repo, "Vega", "v1");
  assert.equal(again.path, a.path);
  assert.equal(fs.existsSync(path.join(again.path, "b.txt")), true);
});

test("a merge only takes the commit that was checked on the agent's branch", async (t) => {
  const { repo, data } = fixture(t);
  const w = await worktree.create(data, repo, "Vega", "v1");
  sh(w.path, "checkout", "-qb", "side");
  await assert.rejects(worktree.merge(w, "true"), /not its branch/);
  sh(w.path, "checkout", "-q", w.branch);
  const sneak = "echo x > late.txt && git add . && git commit -qm late";
  await assert.rejects(worktree.merge(w, sneak), /changed during the merge/);
  await assert.rejects(worktree.merge(w, sneak + "r --allow-empty; exit 3"), /Check failed/);
  assert.equal(sh(w.path, "log", "-1", "--format=%s"), "later");
  assert.equal(fs.existsSync(path.join(repo, "late.txt")), false);
});

test("a failed check after a rebase puts the branch back where it was", async (t) => {
  const { repo, data } = fixture(t);
  const w = await worktree.create(data, repo, "Vega", "v1");
  fs.writeFileSync(path.join(w.path, "b.txt"), "agent\n");
  sh(w.path, "add", ".");
  sh(w.path, "commit", "-qm", "agent work");
  fs.writeFileSync(path.join(repo, "c.txt"), "base\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-qm", "base moved");
  const before = sh(w.path, "rev-parse", "HEAD");
  await assert.rejects(worktree.merge(w, "exit 3"), /Check failed/);
  assert.equal(sh(w.path, "rev-parse", "HEAD"), before);
  assert.equal(fs.existsSync(path.join(w.path, "c.txt")), false);
  const done = await worktree.merge(w, "true");
  assert.ok(done.commit);
});

test("diff lists committed, uncommitted and new files against where the branch left the base", async (t) => {
  const { repo, data } = fixture(t);
  const w = await worktree.create(data, repo, "Vega", "v1");
  fs.writeFileSync(path.join(w.path, "a.txt"), "one\ntwo\nthree\n");
  fs.writeFileSync(path.join(w.path, "b.txt"), "new\n");
  sh(w.path, "add", ".");
  sh(w.path, "commit", "-qm", "work");
  fs.writeFileSync(path.join(w.path, "a.txt"), "one\nTWO\nthree\n");
  fs.writeFileSync(path.join(w.path, "loose.txt"), "untracked\n");
  fs.writeFileSync(path.join(repo, "later.txt"), "base moved on\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-qm", "base moved");
  const d = await worktree.diff(w);
  const by = Object.fromEntries(d.files.map((f) => [f.file, f]));
  assert.deepEqual(Object.keys(by).sort(), ["a.txt", "b.txt", "loose.txt"]);
  assert.equal(by["a.txt"].added, 2);
  assert.equal(by["a.txt"].removed, 0);
  assert.equal(by["b.txt"].added, 1);
  assert.equal(by["loose.txt"].fresh, true);
  assert.ok(!("later.txt" in by));
  assert.match(d.patch, /\+TWO/);
  assert.match(d.patch, /\+\+\+ b\/b\.txt/);
  assert.ok(!d.patch.includes("base moved on"));
  assert.equal(d.cut, false);
});

test("diff of an untouched worktree is empty", async (t) => {
  const { repo, data } = fixture(t);
  const w = await worktree.create(data, repo, "Vega", "v1");
  assert.deepEqual(await worktree.diff(w), { files: [], patch: "", cut: false });
});

test("diff marks binary files, keeps names with spaces and cuts a huge patch", async (t) => {
  const { repo, data } = fixture(t);
  const w = await worktree.create(data, repo, "Vega", "v1");
  fs.writeFileSync(path.join(w.path, "pic.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
  fs.writeFileSync(path.join(w.path, "my notes.txt"), "x\n");
  fs.writeFileSync(path.join(w.path, "big.txt"), "line of text\n".repeat(40000));
  sh(w.path, "add", ".");
  sh(w.path, "commit", "-qm", "files");
  const d = await worktree.diff(w);
  const by = Object.fromEntries(d.files.map((f) => [f.file, f]));
  assert.equal(by["pic.bin"].binary, true);
  assert.equal(by["pic.bin"].added, 0);
  assert.equal(by["my notes.txt"].added, 1);
  assert.equal(by["big.txt"].added, 40000);
  assert.equal(d.cut, true);
  assert.equal(d.patch.length, 400000);
});

test("diff of a worktree whose folder is gone fails clearly instead of returning nothing", async (t) => {
  const { repo, data } = fixture(t);
  const w = await worktree.create(data, repo, "Vega", "v1");
  fs.rmSync(w.path, { recursive: true, force: true });
  await assert.rejects(worktree.diff(w));
});

test("worktree review preserves exact untracked names and trailing patch whitespace", async t => {
  const { repo, data } = fixture(t);
  const w = await worktree.create(data, repo, "Vega", "v1");
  const file = path.join(w.path, "a.txt");
  for (const edge of [" ", "\t", "\n", "  ", "\u00a0"]) {
    const name = edge + "sample" + edge;
    const fresh = path.join(w.path, name);
    fs.writeFileSync(fresh, "");
    fs.writeFileSync(file, "line" + edge + "\n");
    const diff = await worktree.diff(w);
    assert.deepEqual(diff.files.filter(f => f.fresh).map(f => f.file), [name]);
    assert.equal(diff.patch, cp.execFileSync("git", ["diff", "--no-color", "--no-ext-diff", "--no-renames", "HEAD"], { cwd: w.path, encoding: "utf8" }).replace(/\n$/, ""));
    fs.unlinkSync(fresh);
  }
});
