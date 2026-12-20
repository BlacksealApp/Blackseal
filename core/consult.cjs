const { run } = require("./chat.cjs"),
  agents = require("./agents.cjs");

const TIMEOUT_MS = 75000;
const ANSWER_CHARS = 3200;

function advisorArgs(target, servers, inline = false) {
  const args =
    target.provider === "claude"
      ? [
          "--tools",
          "",
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
          "--system-prompt",
          "Return only the requested text. Use only the supplied task. No tools or external actions.",
          ...(!inline ? ["--no-session-persistence"] : []),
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
  return args;
}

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
  inline = false,
  checkInline,
  usage,
  launch = run,
}) {
  const caller = jobs.get(sender);
  if (!inline && state.consults === false) throw Error("Second opinions are turned off in Settings → Team.");
  if (!caller?.chat) throw Error("Inline tasks and consultations require an active chat.");
  if (typeof to !== "string" || !to.trim()) throw Error("Name the agent to consult.");
  const advisor = agents.resolve(state, jobs, to, sender, inline),
    target = agents.find(state, advisor);
  if (!["claude", "codex"].includes(target.provider) || target.endpoint)
    throw Error("Consult an agent that runs on Claude or Codex.");
  if (inline) {
    if (target.provider !== "claude") throw Error("Inline delegation requires a Claude agent.");
    require("./team.cjs").checkDelegation(state, sender, advisor, (caller.waking?.depth || 0) + 1);
    checkInline(target);
  }
  if (jobs.has(advisor)) throw Error("That agent is busy. Leave its current work uninterrupted.");
  if (typeof message !== "string" || !message.trim() || message.length > 4000)
    throw Error("Give one self-contained question up to 4,000 characters.");
  const exe = binary(target.provider);
  if (!exe) throw Error("Provider unavailable.");
  if (!inline) {
    caller.consulted ??= new Set();
    if (caller.consulted.has(advisor)) throw Error("One consultation per advisor per turn.");
    caller.consulted.add(advisor);
  }

  const job = { advisor: true, inline, advises: sender, provider: target.provider, cwd };
  jobs.set(advisor, job);
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      let answer = "",
        failure = "";
      job.term = launch({
        exe,
        provider: target.provider,
        args: advisorArgs(target, servers, inline),
        cwd,
        env,
        text: inline ? message :
          "Give " +
          agents.find(state, sender).name +
          " a concise second opinion in under 180 words. Use only the question below. Do not use tools, delegate, or change files.\n\n" +
          message,
        notify(kind, value) {
          if (kind === "usage") usage?.(target, value);
          if (kind === "reply") {
            if (inline && value.length > ANSWER_CHARS) failure = "Answer exceeds 3,200 characters. Use full delegation.";
            answer = value.slice(0, ANSWER_CHARS);
          }
          if (kind === "error") failure = value;
        },
        finish(stopped) {
          if (stopped) reject(Error("Consultation stopped."));
          else if (failure || !answer) reject(Error(failure || "No response."));
          else resolve(inline ? { from: target.name, answer } : { advisor: target.name, answer });
        },
      });
      timer = setTimeout(() => job.term.kill(), TIMEOUT_MS);
      status("Consulting " + target.name + "…");
    });
  } finally {
    clearTimeout(timer);
    if (jobs.get(advisor) === job) jobs.delete(advisor);
    if (jobs.get(sender) === caller) status("Working…");
  }
}
module.exports = { consult, advisorArgs };
