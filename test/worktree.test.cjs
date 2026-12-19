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
