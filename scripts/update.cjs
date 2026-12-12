// Updates /Applications/Blackseal.app from this checkout. Same steps as Check for updates in the app.
//   npm run update                 pull, build in temporary storage, check, replace, reopen
//   npm run update -- --check      only report whether an update is available
//   npm run update -- --dry-run    build and check, then discard the build
//   npm run update -- --force      rebuild even when the installed build matches
//   npm run update -- --verbose    show build output
const fs = require("node:fs"),
  path = require("node:path"),
  cp = require("node:child_process"),
  updater = require("../core/updater.cjs");

const flags = new Set(process.argv.slice(2));
const target = "/Applications/Blackseal.app",
  source = path.resolve(__dirname, "..");
const short = (c) => (c ? c.slice(0, 7) : "unknown");

// PID of the running app's main process, from LaunchServices (no permissions needed).
function runningPid() {
  try {
    const out = cp.execFileSync(
      "lsappinfo",
      ["info", "-only", "pid", "-app", "dev.blackseal.workspace"],
      { encoding: "utf8" },
    );
    return Number(/"pid"\s*=\s*(\d+)/.exec(out)?.[1]) || null;
  } catch {
    return null;
  }
}

(async () => {
  updater.sweep();
  const installed = updater.stamp(path.join(target, "Contents/Resources/app"));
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
    updater.install({ ...built, target, wait: true });
    return console.log(
      "Installed " + short(built.commit) + " and reopened Blackseal.",
    );
  }
  // The swap runs detached and waits for Blackseal to quit, so it survives even when this
  // command was started from a Blackseal terminal that closes on quit.
  updater.install({ ...built, target, pid, waitSeconds: 600 });
  console.log(
    "Build " +
      short(built.commit) +
      " ready. Quitting Blackseal to replace it…",
  );
  try {
    cp.execFileSync("osascript", [
      "-e",
      'tell application id "dev.blackseal.workspace" to quit',
    ]);
  } catch {
    console.log(
      "Quit Blackseal (⌘Q) within 10 minutes to finish. It reopens on the new build.",
    );
  }
})().catch((e) => {
  console.error(
    "\nUpdate stopped. " + target + " was not changed.\n" + e.message,
  );
  if (e.output)
    console.error(e.output.trim().split("\n").slice(-20).join("\n"));
  process.exit(1);
});
