const { createInterface } = require("node:readline");
const { spawn } = require("node:child_process");

const ID = /^[\w-]{1,64}$/;

module.exports = function dictation(exe, emit, launch = spawn) {
  let active;
  function cancel(id) {
    if (!active || (id !== undefined && id !== active.id)) return;
    const old = active;
    active = null;
    clearTimeout(old.timer);
    old.child.kill();
    emit("voice", { id: old.id, kind: "cancel" });
  }
  function start(id) {
    if (typeof id !== "string" || !ID.test(id)) throw Error("Choose an agent.");
    cancel();
    const child = launch(exe, [], { stdio: ["pipe", "pipe", "ignore"] });
    const owner = (active = { id, child });
    function end(kind, text) {
      if (active !== owner) return;
      active = null;
      clearTimeout(owner.timer);
      emit("voice", { id, kind, text });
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
      const { kind, text } = event || {};
      if (typeof text !== "string") return;
      if (kind === "partial" || kind === "listening")
        emit("voice", { id, kind, text });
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
  function stop(id) {
    if (active && active.id === id) active.child.stdin.write("stop\n");
  }
  return { start, stop, cancel };
};
