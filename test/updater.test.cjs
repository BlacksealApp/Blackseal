const { test, after } = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process");
const updater = require("../core/updater.cjs");

const made = [];
const tmp = () => {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "bs-updater-test-")),
  );
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const sh = (cwd, ...args) =>
  cp
    .execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    })
    .trim();
const until = async (fn, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

// A bare "GitHub" remote plus the user's checkout and a second clone that publishes commits.
function repos() {
  const root = tmp(),
    remote = path.join(root, "remote.git"),
    source = path.join(root, "Blackseal"),
    other = path.join(root, "other");
  sh(root, "init", "--bare", "-b", "main", remote);
  sh(root, "clone", "-q", remote, source);
  sh(source, "checkout", "-q", "-b", "main");
  fs.writeFileSync(path.join(source, "package.json"), '{"name":"blackseal"}\n');
  sh(source, "add", ".");
  sh(source, "commit", "-qm", "first");
  sh(source, "push", "-q", "-u", "origin", "main");
  sh(root, "clone", "-q", remote, other);
  return { root, source, other };
}

test("finds the app bundle that contains the running executable", () => {
  assert.equal(
    updater.bundleOf("/Applications/Blackseal.app/Contents/MacOS/Blackseal"),
    "/Applications/Blackseal.app",
  );
  assert.equal(updater.bundleOf("/opt/homebrew/bin/node"), null);
});

test("reads the build stamp and recognises only Blackseal checkouts", () => {
  const dir = tmp();
  assert.equal(updater.stamp(dir), null);
  fs.writeFileSync(
    path.join(dir, "update.json"),
    '{"source":"/x","commit":"abc"}',
  );
  assert.deepEqual(updater.stamp(dir), { source: "/x", commit: "abc" });
  assert.equal(updater.isSource(dir), false);
  const { source } = repos();
  assert.equal(updater.isSource(source), true);
});

test("reports new commits, compares with the installed build and blocks unsafe checkouts", async () => {
  const { source, other } = repos();
  const first = sh(source, "rev-parse", "HEAD");
  let info = await updater.check({ source, installed: { commit: first } });
  assert.equal(info.available, false);
  assert.equal(info.behind, 0);
  assert.equal(updater.blocker(info), null);

  fs.writeFileSync(path.join(other, "a.txt"), "a");
  sh(other, "add", ".");
  sh(other, "commit", "-qm", "Add a");
  sh(other, "push", "-q");
  info = await updater.check({ source, installed: { commit: first } });
  assert.equal(info.behind, 1);
  assert.equal(info.available, true);
  assert.equal(info.target, sh(other, "rev-parse", "HEAD"));
  assert.match(info.incoming[0], /Add a$/);
  // Unknown installed build (an app from before stamps) always offers an update.
  assert.equal(
    (await updater.check({ source, installed: null })).available,
    true,
  );

  fs.writeFileSync(
    path.join(source, "package.json"),
    '{"name":"blackseal","x":1}\n',
  );
  info = await updater.check({ source, installed: { commit: first } });
  assert.match(updater.blocker(info), /uncommitted changes/);
  sh(source, "checkout", "-q", "package.json");

  // Untracked files never block; they are left out of the build export.
  fs.writeFileSync(path.join(source, "notes.txt"), "x");
  info = await updater.check({ source, installed: { commit: first } });
  assert.equal(updater.blocker(info), null);

  fs.writeFileSync(path.join(source, "b.txt"), "b");
  sh(source, "add", "b.txt");
  sh(source, "commit", "-qm", "local");
  info = await updater.check({ source, installed: { commit: first } });
  assert.match(updater.blocker(info), /diverged/);
  await assert.rejects(updater.build(info), /diverged/);
});

test("rejects folders that are not a Blackseal checkout", async () => {
  await assert.rejects(updater.check({ source: tmp() }), /not found/);
});

function apps() {
  const root = tmp(),
    work = fs.mkdtempSync(path.join(root, "work-")),
    target = path.join(root, "Blackseal.app"),
    app = path.join(work, "Blackseal.app");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "v"), "old");
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, "v"), "new");
  return { root, work, target, app };
}

test("swaps the bundle in place and removes temporary files", () => {
  const { work, target, app } = apps();
  updater.install({ app, work, target, reopen: false, wait: true });
  assert.equal(fs.readFileSync(path.join(target, "v"), "utf8"), "new");
  assert.equal(fs.existsSync(work), false);
});

test("waits for the running app to exit before swapping", async () => {
  const { work, target, app } = apps();
  const running = cp.spawn("sleep", ["1"]);
  updater.install({ app, work, target, pid: running.pid, reopen: false });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.readFileSync(path.join(target, "v"), "utf8"), "old");
  assert.ok(await until(() => !fs.existsSync(work)));
  assert.equal(fs.readFileSync(path.join(target, "v"), "utf8"), "new");
});

test("puts the previous app back when the new one can't be moved in", () => {
  const { work, target } = apps();
  assert.throws(() =>
    updater.install({
      app: path.join(work, "missing.app"),
      work,
      target,
      reopen: false,
      wait: true,
    }),
  );
  assert.equal(fs.readFileSync(path.join(target, "v"), "utf8"), "old");
  assert.equal(fs.existsSync(work), false);
});

test("gives up without touching the app if it doesn't quit in time", async () => {
  const { work, target, app } = apps();
  const running = cp.spawn("sleep", ["5"]);
  updater.install({
    app,
    work,
    target,
    pid: running.pid,
    reopen: false,
    waitSeconds: 0.3,
  });
  assert.ok(await until(() => !fs.existsSync(work)));
  assert.equal(fs.readFileSync(path.join(target, "v"), "utf8"), "old");
  running.kill();
});

test("sweeps stale update folders only", () => {
  const stale = fs.mkdtempSync(path.join(os.tmpdir(), updater.PREFIX)),
    fresh = fs.mkdtempSync(path.join(os.tmpdir(), updater.PREFIX));
  const old = new Date(Date.now() - 2 * 3600000);
  fs.utimesSync(stale, old, old);
  updater.sweep();
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true);
  fs.rmSync(fresh, { recursive: true });
});
