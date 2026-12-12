// Updates the one installed Blackseal.app from the one source checkout.
// Pull into the checkout, build a clean export of the commit in temporary storage,
// test and verify it, then swap the bundle after the running app exits and reopen it.
// A failure before the swap leaves the installed app untouched. Nothing is written to
// the Organization or Brain folders, and no ZIPs, launchers or extra checkouts are made.
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process");

const PREFIX = "blackseal-update-";
const STAMP = "update.json";
const PATH = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  path.join(os.homedir(), ".local/bin"),
  path.join(os.homedir(), ".npm-global/bin"),
  ...(process.env.PATH || "").split(":"),
  "/usr/bin",
  "/bin",
]
  .filter((d, i, all) => d && all.indexOf(d) === i)
  .join(":");

function run(cmd, args, { cwd, log, timeout = 600000, env: extra } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PATH };
    // The app runs its helpers as Node; a build must use real Node and Electron.
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, extra);
    const child = cp.spawn(cmd, args, { cwd, env, stdio: "pipe" });
    let out = "";
    const take = (chunk) => {
      const text = String(chunk);
      out = (out + text).slice(-200000);
      log?.(text);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGTERM"), timeout);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(Object.assign(Error(cmd + ": " + e.message), { output: out }));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve(out.trim());
      const why = signal ? "stopped (" + signal + ")" : "exited " + code;
      reject(
        Object.assign(Error([cmd, ...args].join(" ") + " " + why), {
          output: out,
        }),
      );
    });
  });
}
const git = (source, args, opts) => run("git", ["-C", source, ...args], opts);

// The stamp records which checkout and commit an installed bundle was built from.
function stamp(appDir) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(appDir, STAMP), "utf8"));
    return s && typeof s.source === "string" ? s : null;
  } catch {
    return null;
  }
}

// Bundle that contains a packaged executable, e.g. /Applications/Blackseal.app.
function bundleOf(execPath) {
  const m = /^(.+?\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath || "");
  return m ? m[1] : null;
}

function isSource(dir) {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    );
    return pkg.name === "blackseal" && fs.existsSync(path.join(dir, ".git"));
  } catch {
    return false;
  }
}

async function check({ source, installed }) {
  if (!source || !isSource(source))
    throw Error(
      "Blackseal source checkout not found" +
        (source ? " at " + source : "") +
        ".",
    );
  const branch = await git(source, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch === "HEAD")
    throw Error(
      "The source checkout is not on a branch. Check out main first.",
    );
  let upstream;
  try {
    upstream = await git(source, [
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{u}",
    ]);
  } catch {
    throw Error("Branch " + branch + " has no upstream to pull from.");
  }
  const remote = upstream.split("/")[0];
  try {
    await git(source, ["fetch", "--quiet", remote], { timeout: 120000 });
  } catch (e) {
    throw Object.assign(
      Error(
        "Couldn't reach " +
          remote +
          ". Check your connection and GitHub sign-in.",
      ),
      { output: e.output },
    );
  }
  const head = await git(source, ["rev-parse", "HEAD"]),
    tip = await git(source, ["rev-parse", "@{u}"]);
  const behind = Number(
      await git(source, ["rev-list", "--count", "HEAD..@{u}"]),
    ),
    ahead = Number(await git(source, ["rev-list", "--count", "@{u}..HEAD"]));
  const changed = (
    await git(source, ["status", "--porcelain", "--untracked-files=no"])
  )
    .split("\n")
    .filter(Boolean);
  const incoming = behind
    ? (await git(source, ["log", "--format=%h %s", "-n", "30", "HEAD..@{u}"]))
        .split("\n")
        .filter(Boolean)
    : [];
  const target = behind && !ahead ? tip : head;
  return {
    source,
    branch,
    upstream,
    head,
    behind,
    ahead,
    changed,
    incoming,
    installed: installed?.commit || null,
    target,
    available: target !== installed?.commit,
  };
}

// Refuses anything that would build something other than a published or local commit.
function blocker(info) {
  if (info.changed.length)
    return (
      "The source checkout has uncommitted changes:\n" +
      info.changed.slice(0, 8).join("\n") +
      "\n\nCommit or stash them in " +
      info.source +
      ", then check again."
    );
  if (info.behind && info.ahead)
    return (
      "Local " +
      info.branch +
      " and " +
      info.upstream +
      " have diverged. Reconcile them in " +
      info.source +
      ", then check again."
    );
  return null;
}

// Pulls, then builds and checks the commit in a fresh temporary folder.
// Returns { work, app, commit }. On failure the folder is removed and the error rethrown.
async function build(info, { step = () => {}, log } = {}) {
  const reason = blocker(info);
  if (reason) throw Error(reason);
  const { source } = info;
  if (info.behind) {
    step(
      "Downloading " +
        info.behind +
        " commit" +
        (info.behind === 1 ? "" : "s") +
        "…",
    );
    await git(source, ["merge", "--ff-only", "--quiet", "@{u}"], { log });
  }
  const commit = await git(source, ["rev-parse", "HEAD"]);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  try {
    const src = path.join(work, "src"),
      out = path.join(work, "out");
    fs.mkdirSync(src);
    step("Preparing build…");
    // Only committed files go into the app; untracked files in the checkout stay out.
    const tar = path.join(work, "src.tar");
    await git(source, ["archive", "--format=tar", "-o", tar, commit], { log });
    await run("tar", ["-xf", tar, "-C", src], { log });
    fs.rmSync(tar);
    // Reuse installed modules via copy-on-write clones, then reconcile with the lockfile.
    if (fs.existsSync(path.join(source, "node_modules")))
      await run("cp", ["-cR", path.join(source, "node_modules"), src], {
        log,
      }).catch(() =>
        run("cp", ["-R", path.join(source, "node_modules"), src], { log }),
      );
    step("Installing dependencies…");
    await run(
      "npm",
      ["install", "--no-audit", "--no-fund", "--prefer-offline"],
      {
        cwd: src,
        log,
      },
    );
    step("Running tests…");
    await run("npm", ["test"], { cwd: src, log });
    step("Building app…");
    await run(
      "node",
      [
        "scripts/package.mjs",
        "--out",
        out,
        "--source",
        source,
        "--commit",
        commit,
        "--branch",
        info.branch,
      ],
      { cwd: src, log },
    );
    const app = path.join(
      out,
      "Blackseal-darwin-" + process.arch,
      "Blackseal.app",
    );
    step("Checking build…");
    await verify(app, commit, { log });
    // The source export is no longer needed; keep only the finished bundle.
    fs.rmSync(src, { recursive: true, force: true });
    return { work, app, commit };
  } catch (e) {
    fs.rmSync(work, { recursive: true, force: true });
    throw e;
  }
}

async function verify(app, commit, { log } = {}) {
  const exe = path.join(app, "Contents/MacOS/Blackseal"),
    res = path.join(app, "Contents/Resources/app");
  for (const f of [
    exe,
    path.join(res, "core/main.cjs"),
    path.join(res, "ui/index.html"),
    path.join(res, "build/control"),
    path.join(res, "build/dictation"),
  ])
    if (!fs.existsSync(f))
      throw Error("Build is missing " + path.relative(app, f) + ".");
  if (stamp(res)?.commit !== commit)
    throw Error("Build stamp does not match " + commit.slice(0, 7) + ".");
  await run("codesign", ["--verify", "--deep", "--strict", app], { log });
  // Starts the bundled runtime and loads the app's modules, including the native terminal module.
  const probe = [
    "core/providers.cjs",
    "core/workspace.cjs",
    "core/brain.cjs",
    "core/updater.cjs",
    "node_modules/node-pty",
  ]
    .map((m) => "require(" + JSON.stringify(path.join(res, m)) + ");")
    .join("");
  await run(exe, ["-e", probe], {
    log,
    timeout: 60000,
    env: { ELECTRON_RUN_AS_NODE: "1" },
  });
}

// Shell script that waits for the app to exit, swaps bundles atomically, reopens, cleans up.
// If moving the new app into place fails, the previous app is put back.
const SWAP = `
pid="$1"; new="$2"; target="$3"; work="$4"; reopen="$5"; limit="$6"
n=0
while [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; do
  n=$((n+1)); [ "$n" -gt "$limit" ] && { rm -rf "$work"; exit 1; }
  sleep 0.1
done
old="$work/previous.app"
if [ -e "$target" ]; then mv "$target" "$old" || { rm -rf "$work"; exit 1; }; fi
if mv "$new" "$target"; then status=0; else status=1; [ -e "$old" ] && mv "$old" "$target"; fi
[ "$reopen" = 1 ] && open "$target"
rm -rf "$work"
exit $status
`;

// Spawns the swap. With pid set it runs detached so it outlives the app that started it.
// waitSeconds bounds how long it waits for the app to quit before discarding the build.
function install({
  app,
  work,
  target,
  pid,
  reopen = true,
  wait = false,
  waitSeconds = 60,
}) {
  const args = [
    "-c",
    SWAP,
    "swap",
    pid ? String(pid) : "",
    app,
    target,
    work,
    reopen ? "1" : "0",
    String(waitSeconds * 10),
  ];
  if (wait) {
    const r = cp.spawnSync("/bin/sh", args, { stdio: "inherit" });
    if (r.status !== 0) throw Error("Couldn't replace " + target + ".");
    return;
  }
  cp.spawn("/bin/sh", args, { detached: true, stdio: "ignore" }).unref();
}

// Removes temporary build folders left by an interrupted update.
function sweep(maxAgeMs = 3600000) {
  const dir = os.tmpdir();
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {}
  for (const n of names) {
    if (!n.startsWith(PREFIX)) continue;
    const full = path.join(dir, n);
    try {
      if (Date.now() - fs.statSync(full).mtimeMs > maxAgeMs)
        fs.rmSync(full, { recursive: true, force: true });
    } catch {}
  }
}

module.exports = {
  check,
  blocker,
  build,
  verify,
  install,
  sweep,
  stamp,
  bundleOf,
  isSource,
  STAMP,
  PREFIX,
};
