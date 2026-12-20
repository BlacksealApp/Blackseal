const { awakeCommand, spawn } = require("./platform.cjs");

module.exports = function awake(desk, launch = spawn) {
  let child = null;
  return function update(closing = false) {
    if (closing || desk.state.prefs?.keepAwake !== true || ![...desk.jobs.values()].some(job => job.chat || job.advisor)) {
      if (child && !child.killed) child.kill();
      if (closing) child = null;
      return;
    }
    if (child) return;
    const { exe, args } = awakeCommand(process.pid);
    const started = launch(exe, args, { stdio: "ignore" });
    child = started;
    started.once("error", () => { if (child === started) child = null; });
    started.once("exit", () => {
      if (child !== started) return;
      child = null;
      if (started.killed) update();
    });
  };
};
