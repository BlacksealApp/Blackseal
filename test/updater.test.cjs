const { test, after } = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process");
const updater = require("../scripts/updater.cjs");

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

test("waits for the running app to exit before swapping", async (t) => {
  const { work, target, app } = apps();
  const running = cp.spawn("sleep", ["30"]);
  try {
    const spawn = cp.spawn;
    t.mock.method(cp, "spawn", (cmd, args, opts) => {
      args[1] = 'sleep() { touch "$work/waiting" && /bin/sleep "$@"; }\n' + args[1];
      return spawn(cmd, args, opts);
    });
    updater.install({ app, work, target, pid: running.pid, reopen: false });
    assert.ok(await until(() => fs.existsSync(path.join(work, "waiting"))));
    assert.equal(fs.readFileSync(path.join(target, "v"), "utf8"), "old");
    running.kill();
    assert.ok(await until(() => !fs.existsSync(work)));
    assert.equal(fs.readFileSync(path.join(target, "v"), "utf8"), "new");
  } finally {
    running.kill();
  }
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
  const running = cp.spawn("sleep", ["30"]);
  try {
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
  } finally {
    running.kill();
  }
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

test("a rollback that also fails keeps the previous app and does not reopen anything", (t) => {
  const { root, work, target } = apps();
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const opened = path.join(root, "opened");
  fs.writeFileSync(
    path.join(bin, "mv"),
    `#!/bin/sh\ncase "$1" in *previous.app) exit 1;; esac\nexec /bin/mv "$@"\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(bin, "open"), `#!/bin/sh\ntouch "${opened}"\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = bin + ":" + saved;
  t.after(() => (process.env.PATH = saved));
  assert.throws(() =>
    updater.install({
      app: path.join(work, "missing.app"),
      work,
      target,
      reopen: true,
      wait: true,
    }),
  );
  assert.equal(fs.readFileSync(path.join(work, "previous.app", "v"), "utf8"), "old");
  assert.equal(fs.existsSync(opened), false);
});

test("a build must be signed by the same identity as the installed app", () => {
  const sig = (...authority) =>
    "Executable=/x\nSignature size=8979\n" + authority.map((a) => "Authority=" + a + "\n").join("");
  const adhoc = "Executable=/x\nSignature=adhoc\nTeamIdentifier=not set\n";
  const local = sig("Blackseal Local Signing");
  assert.doesNotThrow(() => updater.checkSignature(local, local));
  assert.doesNotThrow(() => updater.checkSignature(local, null));
  assert.doesNotThrow(() => updater.checkSignature(local, adhoc));
  assert.throws(() => updater.checkSignature(adhoc, local), /not signed/);
  assert.throws(() => updater.checkSignature(adhoc, null), /not signed/);
  assert.throws(() => updater.checkSignature(sig("Someone Else"), null), /not signed/);
  assert.throws(
    () => updater.checkSignature(sig("Developer ID Application: Other (ABC)"), local),
    /different identity/,
  );
  assert.doesNotThrow(() =>
    updater.checkSignature(
      sig("Developer ID Application: Dash (ABC)", "Apple Root CA"),
      sig("Developer ID Application: Dash (ABC)", "Apple Root CA"),
    ),
  );
});

test("build looks at the checkout again and refuses one that became dirty or moved", async () => {
  const { source, other } = repos();
  const first = sh(source, "rev-parse", "HEAD");
  const info = await updater.check({ source, installed: { commit: first } });
  assert.equal(updater.blocker(info), null);
  fs.writeFileSync(path.join(source, "package.json"), '{"name":"blackseal","dirty":1}\n');
  await assert.rejects(updater.build(info), /uncommitted changes/);
  sh(source, "checkout", "-q", "package.json");
  fs.writeFileSync(path.join(other, "z.txt"), "z");
  sh(other, "add", ".");
  sh(other, "commit", "-qm", "z");
  sh(other, "push", "-q");
  fs.writeFileSync(path.join(source, "y.txt"), "y");
  sh(source, "add", "y.txt");
  sh(source, "commit", "-qm", "y");
  await assert.rejects(updater.build(info), /changed since it was checked/);
});

test("cleanup preserves the previous bundle after failed rollback", t => {
  const dir = tmp();
  t.mock.method(os, "tmpdir", () => dir);
  const work = fs.mkdtempSync(path.join(dir, updater.PREFIX));
  const old = path.join(work, "previous.app");
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, "v"), "kept");
  fs.utimesSync(work, 1, 1);
  updater.sweep();
  assert.equal(fs.readFileSync(path.join(old, "v"), "utf8"), "kept");
});

const launched = (t, script) => {
  const bin = tmp(),
    old = process.env.PATH;
  fs.writeFileSync(path.join(bin, "open"), script, { mode: 0o755 });
  process.env.PATH = bin + ":" + old;
  t.after(() => (process.env.PATH = old));
  return bin;
};
const OPENS = `#!/bin/sh
echo "$(cat "$1/v")" >> "$(dirname "$0")/opened"
[ "$(cat "$1/v")" = broken ] || "$1/Contents/MacOS/Blackseal" >/dev/null 2>&1 &
`;
const runnable = (app) => {
  fs.mkdirSync(path.join(app, "Contents/MacOS"), { recursive: true });
  cp.execFileSync("cc", ["-x", "c", "-", "-o", path.join(app, "Contents/MacOS/Blackseal")], { input: "#include <unistd.h>\nint main(void) { sleep(6); return 0; }\n" });
};

test("an update that opens keeps the previous app, and going back swaps them", { skip: process.platform !== "darwin" }, (t) => {
  const { root, work, target, app } = apps(),
    keep = path.join(root, "kept"),
    bin = launched(t, OPENS);
  runnable(app);
  updater.install({ app, work, target, wait: true, keep });
  assert.equal(fs.readFileSync(path.join(target, "v"), "utf8"), "new");
  assert.equal(fs.readFileSync(path.join(keep, "Blackseal.app/v"), "utf8"), "old");
  assert.equal(fs.existsSync(work), false);
  const again = fs.mkdtempSync(path.join(root, "work-")),
    back = path.join(again, "Blackseal.app");
  fs.cpSync(path.join(keep, "Blackseal.app"), back, { recursive: true });
  runnable(back);
  updater.install({ app: back, work: again, target, wait: true, keep });
  assert.equal(fs.readFileSync(path.join(target, "v"), "utf8"), "old");
  assert.equal(fs.readFileSync(path.join(keep, "Blackseal.app/v"), "utf8"), "new");
  assert.equal(fs.readFileSync(path.join(bin, "opened"), "utf8"), "new\nold\n");
});

test("an update that never starts is taken out again", { skip: process.platform !== "darwin" }, (t) => {
  const { root, work, target, app } = apps(),
    bin = launched(t, OPENS);
  fs.writeFileSync(path.join(app, "v"), "broken");
  assert.throws(() => updater.install({ app, work, target, wait: true, keep: path.join(root, "kept"), graceSeconds: 1 }));
  assert.equal(fs.readFileSync(path.join(target, "v"), "utf8"), "old");
  assert.equal(fs.readFileSync(path.join(bin, "opened"), "utf8"), "broken\nold\n");
  assert.equal(fs.existsSync(work), false);
  assert.equal(fs.existsSync(path.join(root, "kept")), false);
});
