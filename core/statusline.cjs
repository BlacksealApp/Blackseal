// Claude Code status line hook for Blackseal-launched sessions.
// argv: <limits file> [user status line command]
// Saves the rate_limits Claude Code reports, then prints the user's own status
// line (if they have one) so nothing visible changes for them.
const fs = require("node:fs"),
  cp = require("node:child_process");
const [out, chained] = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  try {
    const rl = JSON.parse(input).rate_limits;
    if (out && rl && typeof rl === "object") {
      fs.writeFileSync(
        out + ".tmp",
        JSON.stringify({ at: Date.now(), rate_limits: rl }),
        {
          mode: 0o600,
        },
      );
      fs.renameSync(out + ".tmp", out);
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
