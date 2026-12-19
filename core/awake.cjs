const { spawn } = require("node:child_process");

const CAFFEINATE = "/usr/bin/caffeinate";

module.exports = function awake(desk, launch = spawn) {
  let child = null;
  const wanted = () =>
    desk.state.prefs?.keepAwake === true && [...desk.jobs.values()].some((job) => job.chat || job.advisor);
  return function update() {
    if (!wanted()) return void child?.kill();
    if (child) return;
    const started = launch(CAFFEINATE, ["-i", "-w", String(process.pid)], { stdio: "ignore" });
    const ended = () => child === started && (child = null);
    started.once("exit", ended);
    started.once("error", ended);
    child = started;
  };
};
