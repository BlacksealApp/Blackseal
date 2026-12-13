// A consultation is a bounded, separate advisor turn, never a pane resume.
const { run } = require("./chat.cjs");
async function consult({
  state,
  jobs,
  sender,
  to,
  message,
  binary,
  env,
  cwd,
  servers,
  status,
  launch = run,
}) {
  const caller = jobs.get(sender),
    index = to - 1,
    target = state.panes[index];
  if (
    state.consults === false ||
    sender !== 0 ||
    !caller?.chat ||
    ![2, 3].includes(to)
  )
    throw Error("Only agent 1's chat can consult agents 2 and 3.");
  if (!target || !["claude", "codex"].includes(target.provider))
    throw Error("Choose a configured model.");
  if (jobs.has(index))
    throw Error("That agent is busy. Leave its current work uninterrupted.");
  if (typeof message !== "string" || !message.trim() || message.length > 4000)
    throw Error("Give one self-contained question up to 4,000 characters.");
  const exe = binary(target.provider);
  if (!exe) throw Error("Provider unavailable.");
  caller.used ??= new Set();
  if (caller.used.has(index))
    throw Error("One consultation per advisor per turn.");
  caller.used.add(index);
  const args =
    target.provider === "claude"
      ? [
          "--tools",
          "",
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
          "--no-session-persistence",
          "--max-turns",
          "1",
        ]
      : [
          "-c",
          'sandbox_mode="read-only"',
          "-c",
          'approval_policy="never"',
          "-c",
          'web_search="disabled"',
          "-c",
          "features.multi_agent=false",
          ...servers
            .filter((s) => s.provider === "codex")
            .flatMap((s) => ["-c", "mcp_servers." + s.name + ".enabled=false"]),
        ];
  if (target.model) args.push("--model", target.model);
  const name = target.name;
  const turn = { advisor: true, provider: target.provider, cwd };
  jobs.set(index, turn);
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      let answer = "",
        failure = "";
      turn.term = launch({
        exe,
        provider: turn.provider,
        args,
        cwd,
        env,
        text:
          "Give agent 1 a concise second opinion in under 180 words. Use only the question below. Do not use tools, delegate, or change files.\n\n" +
          message,
        notify(kind, value) {
          if (kind === "reply") answer = value.slice(0, 3200);
          if (kind === "error") failure = value;
        },
        finish(stopped) {
          if (stopped || failure || !answer)
            reject(
              Error(
                stopped ? "Consultation stopped." : failure || "No response.",
              ),
            );
          else resolve({ advisor: name, answer });
        },
      });
      timer = setTimeout(() => turn.term.kill(), 75000);
      status("Consulting " + name + "…");
    });
  } finally {
    clearTimeout(timer);
    if (jobs.get(index) === turn) jobs.delete(index);
    if (jobs.get(sender) === caller) status("Working…");
  }
}
module.exports = { consult };
