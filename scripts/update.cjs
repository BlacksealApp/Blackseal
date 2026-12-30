const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process"),
  updater = require("./updater.cjs");

const flags = new Set(process.argv.slice(2));
if (process.platform === "win32") {
  const script = path.join(__dirname, "update.ps1");
  const out = cp.spawnSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script],
    { stdio: "inherit" },
  );
  process.exit(out.status ?? 1);
}
const target = "/Applications/Blackseal.app",
  source = path.resolve(__dirname, "..");
const short = (c) => (c ? c.slice(0, 7) : "unknown");

function runningPid() {
  const exe = path.join(target, "Contents/MacOS/Blackseal");
  try {
    const list = cp.execFileSync("lsappinfo", ["list"], { encoding: "utf8" });
    for (const entry of list.split(/\n(?=\s*\d+\) )/)) {
      if (!entry.includes('bundleID="dev.blackseal.workspace"')) continue;
      const pid = Number(/\bpid = (\d+)/.exec(entry)?.[1]);
      if (pid) return pid;
    }
  } catch {}
  try {
    const ps = cp.execFileSync("ps", ["-axo", "pid=,command="], {
      encoding: "utf8",
    });
    for (const line of ps.split("\n")) {
      const m = /^\s*(\d+) (.*)$/.exec(line);
      if (m && m[2].trim() === exe) return Number(m[1]);
    }
  } catch {}
  return null;
}

function quit() {
  try {
    cp.execFileSync("osascript", ["-e", 'tell application id "dev.blackseal.workspace" to quit']);
  } catch {
    console.log("Quit Blackseal (⌘Q) within 10 minutes to finish. It reopens on the new build.");
  }
}

function goBack() {
  const kept = path.join(updater.KEPT, "Blackseal.app"),
    was = fs.existsSync(kept) && updater.stamp(updater.resourcesOf(kept));
  if (!was) throw Error("There is no earlier Blackseal to go back to.");
  if (flags.has("--check")) return console.log("Can go back to " + short(was.commit) + ".");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), updater.PREFIX)),
    app = path.join(work, "Blackseal.app"),
    pid = runningPid();
  cp.execFileSync("cp", ["-cR", kept, app]);
  updater.install({ app, work, target, pid, wait: !pid, waitSeconds: 600, keep: updater.KEPT });
  console.log("Going back to " + short(was.commit) + ". This build is kept in its place.");
  if (pid) quit();
}

(async () => {
  updater.sweep();
  if (flags.has("--back")) return goBack();
  const installed = updater.stamp(updater.resourcesOf(target));
  const info = await updater.check({ source, installed });
  console.log(
    "Installed " +
      short(info.installed) +
      " · " +
      info.branch +
      " " +
      short(info.head) +
      " · " +
      info.upstream +
      " " +
      (info.behind ? info.behind + " new" : "no new commits"),
  );
  for (const line of info.incoming) console.log("  " + line);
  const reason = updater.blocker(info);
  if (reason) throw Error(reason);
  if (!info.available && !flags.has("--force"))
    return console.log("Blackseal is up to date.");
  if (flags.has("--check")) return console.log("Update available.");

  const built = await updater.build(info, {
    installed: fs.existsSync(target) ? target : undefined,
    step: (s) => console.log(s),
    log: flags.has("--verbose") ? (t) => process.stdout.write(t) : undefined,
  });
  if (flags.has("--dry-run")) {
    fs.rmSync(built.work, { recursive: true, force: true });
    return console.log(
      "Build " +
        short(built.commit) +
        " passed its checks. Discarded (dry run).",
    );
  }

  const pid = runningPid();
  if (!pid) {
    updater.install({ ...built, target, wait: true, keep: updater.KEPT });
    return console.log(
      "Installed " + short(built.commit) + " and reopened Blackseal.",
    );
  }
  updater.install({ ...built, target, pid, waitSeconds: 600, keep: updater.KEPT });
  console.log("Build " + short(built.commit) + " ready. Quitting Blackseal to replace it…");
  quit();
})().catch((e) => {
  console.error(
    "\nUpdate stopped. " + target + " was not changed.\n" + e.message,
  );
  if (e.output)
    console.error(e.output.trim().split("\n").slice(-20).join("\n"));
  process.exit(1);
});
