// Structured events only. No terminal screen scraping or rendering tool payloads.
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");

function command(provider, base, session, images = []) {
  if (provider === "claude")
    return [
      ...base,
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      ...(session ? ["--resume", session] : []),
    ];
  if (provider !== "codex") throw Error("Choose a chat model.");
  return [
    "exec",
    ...base,
    "--skip-git-repo-check",
    "--json",
    ...(session ? ["resume", session] : []),
    // "=" keeps each path to one value so the trailing "-" (prompt on stdin) is never read as an image
    ...images.map((f) => "--image=" + f),
    "-",
  ];
}

function parse(e, send) {
  if (
    e.type === "thread.started" ||
    (e.type === "system" && e.subtype === "init")
  ) {
    const id = e.thread_id || e.session_id;
    if (typeof id === "string" && /^[a-f0-9-]{32,36}$/i.test(id))
      send("session", id);
    if (typeof e.model === "string" && /^[\w.:\[\]-]{1,80}$/.test(e.model))
      send("model", e.model);
  }
  if (e.type === "assistant")
    for (const b of e.message?.content || []) {
      if (b.type === "text") send("reply", b.text);
      if (b.type === "tool_use") send("activity", b.name);
    }
  if (e.type === "item.started" && e.item?.type !== "reasoning")
    send("activity", e.item?.tool || e.item?.type?.replaceAll("_", " "));
  if (e.type === "item.completed" && e.item?.type === "agent_message")
    send("reply", e.item.text);
  if (e.type === "turn.failed" || (e.type === "result" && e.is_error))
    send(
      "error",
      e.error?.message || e.result || "The provider rejected this turn.",
    );
  if (e.type === "result" && !e.is_error && e.result) send("result", e.result);
}

function run(
  { exe, provider, args, cwd, env, session, images, text, notify, finish },
  launch = spawn,
) {
  const child = launch(exe, command(provider, args, session, images), {
    cwd,
    env,
    stdio: "pipe",
  });
  let answered = false,
    failed = false,
    stopped = false,
    stderr = "",
    ended = false;
  function send(kind, value) {
    if (stopped || !value || typeof value !== "string") return;
    if (kind === "result") {
      if (answered) return;
      kind = "reply";
    }
    if (kind === "reply") answered = true;
    if (kind === "error") failed = true;
    notify(kind, value);
  }
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (e) parse(e, send);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-600);
  });
  child.stdin.on("error", () => {});
  child.stdin.end(text);
  child.on("error", (err) => send("error", err.message));
  child.once("close", (code) => {
    ended = true;
    if (!failed && !stopped && (code !== 0 || !answered))
      send(
        "error",
        stderr.trim() ||
          "No response. Check sign-in or open the interactive terminal.",
      );
    finish(stopped);
  });
  return {
    pid: child.pid,
    kill() {
      if (ended || stopped) return;
      stopped = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!ended) child.kill("SIGKILL");
      }, 2500).unref();
    },
  };
}
module.exports = { command, parse, run };
