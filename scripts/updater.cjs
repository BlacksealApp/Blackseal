const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process");

const PREFIX = "blackseal-update-";
const STAMP = "update.json";
const BUNDLE_ID = "dev.blackseal.workspace";
const GRACE_SECONDS = 20;
const KEPT = path.join(os.homedir(), "Library/Application Support/Blackseal Backups/previous");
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

function stamp(appDir) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(appDir, STAMP), "utf8"));
    return s && typeof s.source === "string" ? s : null;
  } catch {
    return null;
  }
}

function resourcesOf(app) {
  const resources = path.join(app, "Contents/Resources"),
    electron = path.join(resources, "app");
  return fs.existsSync(electron) ? electron : resources;
}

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

async function build(info, { step = () => {}, log, installed } = {}) {
  const { source } = info;
  const first = blocker(info);
  if (first) throw Error(first);
  const now = {
    head: await git(source, ["rev-parse", "HEAD"]),
    changed: (await git(source, ["status", "--porcelain", "--untracked-files=no"]))
      .split("\n")
      .filter(Boolean),
    behind: Number(await git(source, ["rev-list", "--count", "HEAD..@{u}"])),
    ahead: Number(await git(source, ["rev-list", "--count", "@{u}..HEAD"])),
  };
  const reason = blocker({ ...info, ...now });
  if (reason) throw Error(reason);
  if (now.head !== info.head || now.behind !== info.behind)
    throw Error("The source checkout changed since it was checked. Check again.");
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
    const tar = path.join(work, "src.tar");
    await git(source, ["archive", "--format=tar", "-o", tar, commit], { log });
    await run("tar", ["-xf", tar, "-C", src], { log });
    fs.rmSync(tar);
    const srcLock = path.join(src, "package-lock.json"),
      oldLock = path.join(source, "package-lock.json"),
      hasModules = fs.existsSync(path.join(source, "node_modules"));
    if (hasModules)
      await run("cp", ["-cR", path.join(source, "node_modules"), src], {
        log,
      }).catch(() =>
        run("cp", ["-R", path.join(source, "node_modules"), src], { log }),
      );
    const sameLock =
      hasModules &&
      fs.existsSync(srcLock) &&
      fs.existsSync(oldLock) &&
      fs.readFileSync(srcLock).equals(fs.readFileSync(oldLock));
    if (!sameLock) {
      step("Installing dependencies…");
      await run(
        "npm",
        ["install", "--no-audit", "--no-fund", "--prefer-offline", "--ignore-scripts"],
        {
          cwd: src,
          log,
        },
      );
    }
    step("Running checks…");
    await run(process.execPath, ["scripts/icons.mjs"], { cwd: src, log });
    await run(process.execPath, ["scripts/strip.cjs"], { cwd: src, log });
    await run(
      process.execPath,
      ["--test", "test/types.test.cjs", "test/renderer.test.cjs", "test/styles.test.cjs"],
      { cwd: src, log },
    );
    step("Building app…");
    await run(
      process.execPath,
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
      {
        cwd: src,
        log,
        env: { CARGO_TARGET_DIR: path.join(source, "target"), SKIP_ICONS: "1" },
      },
    );
    const app = path.join(
      out,
      "Blackseal-darwin-" + process.arch,
      "Blackseal.app",
    );
    step("Checking build…");
    await verify(app, commit, { log, installed });
    fs.rmSync(src, { recursive: true, force: true });
    return { work, app, commit };
  } catch (e) {
    fs.rmSync(work, { recursive: true, force: true });
    throw e;
  }
}

const ALLOWED_IDENTITY = /^(Blackseal Local Signing|Developer ID Application: .+)$/;

function signer(output) {
  const text = String(output);
  return {
    adhoc: /^Signature=adhoc$/m.test(text),
    leaf: [...text.matchAll(/^Authority=(.+)$/gm)].map((m) => m[1])[0] || null,
  };
}

function checkSignature(next, current) {
  const made = signer(next);
  if (made.adhoc || !made.leaf)
    throw Error("Build is not signed with a Blackseal signing identity.");
  const had = current ? signer(current) : null;
  if (had && !had.adhoc && had.leaf) {
    if (made.leaf !== had.leaf)
      throw Error("Build is signed by a different identity than the installed Blackseal.");
  } else if (!ALLOWED_IDENTITY.test(made.leaf)) {
    throw Error("Build is not signed with a Blackseal signing identity.");
  }
}

async function verify(app, commit, { log, installed } = {}) {
  const exe = path.join(app, "Contents/MacOS/Blackseal"),
    res = resourcesOf(app),
    parts = ["build/blackseal", "build/control", "build/dictation", "build/desk", "build/search"];
  for (const f of [exe, ...parts.map((part) => path.join(res, part))])
    if (!fs.existsSync(f))
      throw Error("Build is missing " + path.relative(app, f) + ".");
  if (stamp(res)?.commit !== commit)
    throw Error("Build stamp does not match " + commit.slice(0, 7) + ".");
  await run("codesign", ["--verify", "--deep", "--strict", app], { log });
  const next = await run("codesign", ["-dv", "--verbose=2", app], { log });
  const current = installed
    ? await run("codesign", ["-dv", "--verbose=2", installed], { log }).catch(() => null)
    : null;
  checkSignature(next, current);
  const id = await run("plutil", ["-extract", "CFBundleIdentifier", "raw", path.join(app, "Contents/Info.plist")], { log });
  if (id !== BUNDLE_ID) throw Error("Build is " + id + ", not the Blackseal app.");
  await run(path.join(res, "build/blackseal"), ["statusline"], { log, timeout: 60000 });
}

const SWAP = `
pid="$1"; new="$2"; target="$3"; work="$4"; reopen="$5"; limit="$6"; keep="$7"; grace="$8"
runs() { ps -axo command= | grep -Fxq "$target/Contents/MacOS/Blackseal"; }
n=0
while [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; do
  n=$((n+1)); [ "$n" -gt "$limit" ] && { rm -rf "$work"; exit 1; }
  sleep 0.1
done
old="$work/previous.app"
if [ -e "$target" ]; then mv "$target" "$old" || { rm -rf "$work"; exit 1; }; fi
if mv "$new" "$target"; then
  touch "$target" 2>/dev/null || true
  lsreg="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
  [ -x "$lsreg" ] && "$lsreg" -f "$target" 2>/dev/null || true
  if [ "$reopen" = 1 ]; then
    open "$target"
    if [ -e "$old" ] && [ "$grace" -gt 0 ]; then
      n=0; seen=0
      while [ "$n" -lt "$grace" ] && [ "$seen" -lt 20 ]; do
        n=$((n+1))
        if runs; then seen=$((seen+1)); else seen=0; fi
        sleep 0.1
      done
      if ! runs; then
        mv "$target" "$work/failed.app" && mv "$old" "$target" && open "$target" && rm -rf "$work"
        exit 1
      fi
    fi
  fi
  if [ -n "$keep" ] && [ -e "$old" ]; then
    mkdir -p "$keep" && rm -rf "$keep/Blackseal.app" && mv "$old" "$keep/Blackseal.app"
  fi
  [ -n "$keep" ] && [ -e "$old" ] || rm -rf "$work"
  exit 0
fi
if [ ! -e "$old" ]; then rm -rf "$work"; exit 1; fi
if mv "$old" "$target"; then rm -rf "$work"; fi
exit 1
`;

function install({
  app,
  work,
  target,
  pid,
  reopen = true,
  wait = false,
  waitSeconds = 60,
  keep = "",
  graceSeconds = GRACE_SECONDS,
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
    keep,
    String(graceSeconds * 10),
  ];
  if (wait) {
    const r = cp.spawnSync("/bin/sh", args, { stdio: "inherit" });
    if (r.status !== 0) throw Error("Couldn't replace " + target + ".");
    return;
  }
  cp.spawn("/bin/sh", args, { detached: true, stdio: "ignore" }).unref();
}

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
      if (Date.now() - fs.statSync(full).mtimeMs > maxAgeMs && !fs.lstatSync(path.join(full, "previous.app"), { throwIfNoEntry: false }))
        fs.rmSync(full, { recursive: true, force: true });
    } catch {}
  }
}

module.exports = {
  check,
  blocker,
  build,
  verify,
  checkSignature,
  install,
  sweep,
  stamp,
  bundleOf,
  resourcesOf,
  KEPT,
  isSource,
  STAMP,
  PREFIX,
};
