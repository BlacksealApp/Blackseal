const { createInterface } = require("node:readline");
const { spawn } = require("node:child_process");

// The owner is fixed until capture ends. Ignore callbacks from cancelled sessions.
module.exports = function dictation(exe, emit, launch = spawn) {
  let active;
  function cancel(i) {
    if (!active || (i !== undefined && i !== active.i)) return;
    const old = active;
    active = null;
    clearTimeout(old.timer);
    old.child.kill();
    emit("voice", { i: old.i, kind: "cancel" });
  }
  function start(i) {
    if (!Number.isInteger(i) || i < 0 || i > 11) throw Error("Choose an agent.");
    cancel();
    const child = launch(exe, [], { stdio: ["pipe", "pipe", "ignore"] });
    const owner = (active = { i, child });
    function end(kind, text) {
      if (active !== owner) return;
      active = null;
      clearTimeout(owner.timer);
      emit("voice", { i, kind, text });
    }
    owner.timer = setTimeout(() => {
      end("error", "Dictation timed out.");
      child.kill();
    }, 90000);
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (active !== owner) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      const { kind, text } = event;
      if (typeof text !== "string") return;
      if (kind === "partial" || kind === "listening")
        emit("voice", { i, kind, text });
      if (kind === "final" || kind === "error") end(kind, text);
    });
    const unavailable = () =>
      end(
        "error",
        "Dictation unavailable. Check microphone and speech permissions.",
      );
    child.on("error", unavailable);
    child.once("close", unavailable);
  }
  function stop(i) {
    if (active?.i === i && active) active.child.stdin.write("stop\n");
  }
  return { start, stop, cancel };
};
