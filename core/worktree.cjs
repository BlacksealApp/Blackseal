const { execFile, shellCommand } = require("./platform.cjs"),
  { promisify } = require("node:util"),
  fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const run = promisify(execFile);
const git = async (cwd, ...args) =>
  (await run("git", args, { cwd, maxBuffer: 8 << 20 })).stdout.replace(/\n$/, "");

async function root(dir) {
  try {
    return path.normalize(await git(dir, "rev-parse", "--show-toplevel"));
  } catch {
    return null;
  }
}
const slug = (name) =>
  String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "agent";

const safeId = (id) => {
  const text = String(id ?? "").replace(/[^\w-]/g, "");
  if (!text) throw Error("An agent id is needed for a worktree.");
  return text.slice(0, 24);
};

async function isWorktree(where, repo, branch) {
  try {
    const [top, common, head, mainCommon] = await Promise.all([
      git(where, "rev-parse", "--show-toplevel"),
      git(where, "rev-parse", "--path-format=absolute", "--git-common-dir"),
      git(where, "rev-parse", "--abbrev-ref", "HEAD"),
      git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    ]);
    return (
      fs.realpathSync(top) === fs.realpathSync(where) &&
      fs.realpathSync(common) === fs.realpathSync(mainCommon) &&
      head === branch
    );
  } catch {
    return false;
  }
}

async function create(data, dir, name, id) {
  const repo = await root(dir);
  if (!repo) throw Error("This project isn't a git repository.");
  const base = await git(repo, "rev-parse", "--abbrev-ref", "HEAD");
  if (base === "HEAD") throw Error("Check out a branch in the project first.");
  const tag = slug(name) + "-" + safeId(id);
  const branch = "blackseal/" + tag;
  const where = path.join(
    data,
    "worktrees",
    crypto.createHash("sha1").update(repo).digest("hex").slice(0, 10),
    tag,
  );
  if (fs.existsSync(where)) {
    if (!(await isWorktree(where, repo, branch)))
      throw Error("The folder " + where + " exists but is not this agent's worktree.");
  } else {
    fs.mkdirSync(path.dirname(where), { recursive: true });
    await git(repo, "worktree", "remove", where).catch(() => {});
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
async function overlap(w) {
  const mb = await git(w.path, "merge-base", w.base, "HEAD");
  const [ours, theirs] = await Promise.all([
    git(w.path, "diff", "--name-only", mb, "HEAD"),
    git(w.path, "diff", "--name-only", mb, w.base),
  ]);
  const base = new Set(theirs.split("\n").filter(Boolean));
  return ours.split("\n").filter((f) => f && base.has(f)).slice(0, 30);
}

const PATCH_CHARS = 400000;
async function diff(w) {
  const from = await git(w.path, "merge-base", w.base, "HEAD");
  const [numbers, patch, untracked] = await Promise.all([
    git(w.path, "diff", "--numstat", "--no-renames", "-z", from),
    git(w.path, "diff", "--no-color", "--no-ext-diff", "--no-renames", from),
    git(w.path, "ls-files", "--others", "--exclude-standard", "-z"),
  ]);
  const changed = numbers.split("\0").filter(Boolean).map((row) => {
    const [added, removed, ...name] = row.split("\t");
    const binary = added === "-";
    return {
      file: name.join("\t"),
      added: binary ? 0 : Number(added),
      removed: binary ? 0 : Number(removed),
      ...(binary ? { binary } : {}),
    };
  });
  const fresh = untracked.split("\0").filter(Boolean).map((file) => ({ file, added: 0, removed: 0, fresh: true }));
  return {
    files: [...changed, ...fresh],
    patch: patch.slice(0, PATCH_CHARS),
    cut: patch.length > PATCH_CHARS,
  };
}

async function merge(w, check) {
  const on = await git(w.path, "rev-parse", "--abbrev-ref", "HEAD");
  if (on !== w.branch)
    throw Error("The agent's folder is on " + on + ", not its branch " + w.branch + ". Ask it to switch back first.");
  if (await git(w.path, "status", "--porcelain"))
    throw Error(
      "The agent has uncommitted changes. Ask it to commit on its branch first.",
    );
  const before = await git(w.path, "rev-parse", "HEAD");
  try {
    await git(w.path, "rebase", w.base);
  } catch {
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
  const ready = await git(w.path, "rev-parse", "HEAD");
  if (check)
    try {
      const shell = shellCommand(check);
      await run(shell.exe, shell.args, {
        ...shell.options,
        cwd: w.path,
        timeout: 15 * 60 * 1000,
        maxBuffer: 8 << 20,
      });
    } catch (e) {
      if ((await git(w.path, "rev-parse", "HEAD")) === ready) await git(w.path, "reset", "--hard", before);
      const out = String((e.stdout || "") + (e.stderr || "")).trim();
      throw Error("Check failed: " + (out.split("\n").slice(-8).join("\n") || e.message));
    }
  if ((await git(w.repo, "rev-parse", "refs/heads/" + w.branch)) !== ready)
    throw Error("The agent's branch changed during the merge. Try again.");
  const current = await git(w.repo, "rev-parse", "--abbrev-ref", "HEAD");
  if (current === w.base) await git(w.repo, "merge", "--ff-only", w.branch);
  else await git(w.repo, "fetch", ".", w.branch + ":" + w.base);
  return { base: w.base, commit: await git(w.repo, "rev-parse", "--short", w.base) };
}

module.exports = { root, create, status, diff, merge };
