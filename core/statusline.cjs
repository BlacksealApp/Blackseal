const cp = require("node:child_process"),
  { saveLimits } = require("./claude-limits.cjs");
const [out, chained] = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  try {
    const rl = JSON.parse(input).rate_limits;
    if (out && rl && typeof rl === "object") saveLimits(out, rl);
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
