// An agent can work in its own git worktree, on its own branch, so agents sharing a
// codebase never edit the same checkout. Merging is a merge queue of one: rebase the
// agent's branch onto the base, run the project's check, then fast-forward the base.
// Nothing here force-pushes, resets or deletes work.
const { execFile } = require("node:child_process"),
  { promisify } = require("node:util"),
  fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const run = promisify(execFile);
const git = async (cwd, ...args) =>
  (await run("git", args, { cwd, maxBuffer: 8 << 20 })).stdout.trim();

async function root(dir) {
  try {
    return await git(dir, "rev-parse", "--show-toplevel");
  } catch {
    return null;
  }
}
const slug = (name) =>
  String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "agent";

async function create(data, dir, name) {
  const repo = await root(dir);
  if (!repo) throw Error("This project isn't a git repository.");
  const base = await git(repo, "rev-parse", "--abbrev-ref", "HEAD");
  if (base === "HEAD") throw Error("Check out a branch in the project first.");
  const branch = "blackseal/" + slug(name);
  const where = path.join(
    data,
    "worktrees",
    crypto.createHash("sha1").update(repo).digest("hex").slice(0, 10),
    slug(name),
  );
  if (!fs.existsSync(where)) {
    fs.mkdirSync(path.dirname(where), { recursive: true });
    let exists = true;
    try {
      await git(repo, "rev-parse", "--verify", "refs/heads/" + branch);
    } catch {
      exists = false;
    }
    if (exists) await git(repo, "worktree", "add", where, branch);
    else await git(repo, "worktree", "add", "-b", branch, where, base);
  }
  return { repo, path: where, branch, base };
}

async function status(w) {
  const [counts, dirty] = await Promise.all([
    git(w.path, "rev-list", "--left-right", "--count", w.base + "...HEAD"),
    git(w.path, "status", "--porcelain"),
  ]);
  const [behind, ahead] = counts.split(/\s+/).map(Number);
  return {
    behind,
    ahead,
    dirty: dirty ? dirty.split("\n").length : 0,
    overlap: ahead && behind ? await overlap(w) : [],
  };
}
// Files changed both on the agent's branch and on the base since they split: where a
// merge can conflict. Shown before merging, so it's no surprise.
async function overlap(w) {
  const mb = await git(w.path, "merge-base", w.base, "HEAD");
  const [ours, theirs] = await Promise.all([
    git(w.path, "diff", "--name-only", mb, "HEAD"),
    git(w.path, "diff", "--name-only", mb, w.base),
  ]);
  const base = new Set(theirs.split("\n").filter(Boolean));
  return ours.split("\n").filter((f) => f && base.has(f)).slice(0, 30);
}

async function merge(w, check) {
  if (await git(w.path, "status", "--porcelain"))
    throw Error(
      "The agent has uncommitted changes. Ask it to commit on its branch first.",
    );
  try {
    await git(w.path, "rebase", w.base);
  } catch {
    // Name the conflicted files, then put the branch back exactly as it was.
    let files = [];
    try {
      files = (await git(w.path, "diff", "--name-only", "--diff-filter=U"))
        .split("\n")
        .filter(Boolean)
        .slice(0, 30);
    } catch {}
    try {
      await git(w.path, "rebase", "--abort");
    } catch {}
    return { conflict: true, base: w.base, branch: w.branch, files };
  }
  if (check)
    try {
      await run("/bin/zsh", ["-lc", check], {
        cwd: w.path,
        timeout: 15 * 60 * 1000,
        maxBuffer: 8 << 20,
      });
    } catch (e) {
      const out = String((e.stdout || "") + (e.stderr || "")).trim();
      throw Error("Check failed: " + (out.split("\n").slice(-8).join("\n") || e.message));
    }
  // Fast-forward only. If the base is checked out, merge there so its files update; git
  // refuses rather than overwrite local changes.
  const current = await git(w.repo, "rev-parse", "--abbrev-ref", "HEAD");
  if (current === w.base) await git(w.repo, "merge", "--ff-only", w.branch);
  else await git(w.repo, "fetch", ".", w.branch + ":" + w.base);
  return { base: w.base, commit: await git(w.repo, "rev-parse", "--short", w.base) };
}

module.exports = { root, create, status, merge };
