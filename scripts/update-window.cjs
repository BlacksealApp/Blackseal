const fs = require("node:fs");
const updater = require("./updater.cjs");

const short = (c) => (c ? c.slice(0, 7) : "unknown");
const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");
const tail = (e) =>
  e.output ? "\n\n" + e.output.trim().split("\n").slice(-15).join("\n") : "";

module.exports = function updates({ target, installed, source, remember, ask, chooseFolder, show, quit, pid = process.pid }) {
  let open = false;
  const progress = (step) => show(step ? { step } : null);
  const notice = (message, detail = "") => ask({ type: "info", message, detail });

  async function pickSource() {
    const known = await source();
    if (known) return known;
    const chosen = await chooseFolder("Choose the Blackseal source checkout");
    if (!chosen) return null;
    if (!updater.isSource(chosen)) {
      await notice(
        "That folder isn't a Blackseal checkout.",
        "Choose the folder cloned from GitHub. It contains package.json and .git.",
      );
      return null;
    }
    await remember(chosen);
    return chosen;
  }
  function describe(info) {
    const list = info.incoming.slice(0, 12).join("\n") + (info.incoming.length > 12 ? "\n…" : "");
    const what = info.behind
      ? plural(info.behind, "new commit") + ":\n" + list
      : "Rebuild from " + info.branch + " " + short(info.target) + " (installed: " + short(info.installed) + ").";
    return (
      what +
      "\n\nBlackseal builds in the background, then reopens. Running agents keep working. If the build fails, this app stays as it is."
    );
  }
  async function run() {
    if (!target)
      return notice("Updates apply to the installed app.", "Open Blackseal from Applications to update it.");
    const from = await pickSource();
    if (!from) return;
    let info;
    progress("Checking for updates…");
    try {
      info = await updater.check({ source: from, installed });
    } catch (e) {
      return notice("Couldn't check for updates.", e.message + tail(e));
    } finally {
      progress(null);
    }
    const blocked = updater.blocker(info);
    if (blocked) return notice("Blackseal can't update yet.", blocked);
    if (!info.available)
      return notice("Blackseal is up to date.", "Build " + short(info.installed) + " from " + info.upstream + ".");
    const go = await ask({
      type: "question",
      buttons: ["Update", "Cancel"],
      defaultId: 0,
      cancelId: 1,
      message: "Update Blackseal?",
      detail: describe(info),
    });
    if (go !== 0) return;
    let built;
    try {
      built = await updater.build(info, { step: progress, installed: target });
    } catch (e) {
      progress(null);
      return notice("Update failed. Blackseal wasn't changed.", e.message + tail(e));
    }
    if (!fs.existsSync(built.app)) return progress(null);
    progress("Reopening…");
    updater.install({ ...built, target, pid, keep: updater.KEPT });
    quit();
  }
  return async function check() {
    if (open) return;
    open = true;
    try {
      await run();
    } finally {
      open = false;
    }
  };
};
