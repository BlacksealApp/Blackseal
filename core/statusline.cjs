const fs = require("node:fs"),
  cp = require("node:child_process"),
  crypto = require("node:crypto");
const [out, chained] = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  try {
    const rl = JSON.parse(input).rate_limits;
    if (out && rl && typeof rl === "object") {
      const tmp = `${out}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ at: Date.now(), rate_limits: rl }),
        { mode: 0o600, flag: "wx" },
      );
      fs.renameSync(tmp, out);
    }
  } catch {}
  if (!chained) return;
  try {
    process.stdout.write(
      cp.execSync(chained, {
        input,
        encoding: "utf8",
        timeout: 5000,
        shell: "/bin/sh",
      }),
    );
  } catch {}
});
