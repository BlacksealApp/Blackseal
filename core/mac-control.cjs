const { spawn } = require("node:child_process");

const REPLY_MS = 10000;

module.exports = function macControl(exe, launch = spawn) {
  let helper = null;

  function start() {
    const h = launch(exe, [], { stdio: ["pipe", "pipe", "ignore"] });
    const gone = () => {
      if (helper === h) helper = null;
    };
    h.on("exit", gone);
    h.on("error", gone);
    h.stdin.on("error", () => {});
    h.stdout.setEncoding("utf8");
    return h;
  }
  function ask(args) {
    helper ??= start();
    const h = helper;
    return new Promise((resolve, reject) => {
      let buffer = "";
      const finish = (error, value) => {
        clearTimeout(timer);
        h.stdout.off("data", read);
        h.off("exit", stopped);
        h.off("error", stopped);
        if (error) reject(Error(error));
        else resolve(value);
      };
      const stopped = () => finish("Mac control stopped.");
      function read(chunk) {
        buffer += chunk;
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        let reply;
        try {
          reply = JSON.parse(buffer.slice(0, end));
        } catch {
          return finish("Invalid reply from macOS.");
        }
        finish(reply.error, reply);
      }
      const timer = setTimeout(() => {
        if (helper === h) helper = null;
        finish("App did not respond.");
        h.kill();
      }, REPLY_MS);
      h.stdout.on("data", read);
      h.once("exit", stopped);
      h.once("error", stopped);
      h.stdin.write(JSON.stringify(args) + "\n");
    });
  }
  function stop() {
    helper?.kill();
    helper = null;
  }
  return { ask, stop };
};
