function team(state, jobs, sender, args, notify, onSend) {
  if (args.action === "list")
    return {
      you: sender + 1,
      agents: state.panes.map((p, i) => ({
        agent: i + 1,
        name: p.name,
        provider: p.provider,
        model: p.model || "default",
        project:
          (!jobs.get(i)?.advisor && jobs.get(i)?.cwd) ||
          p.cwd ||
          (state.focusProject && state.cwd) ||
          state.brainRoot ||
          state.cwd,
        running: jobs.has(i),
      })),
    };
  if (args.action === "inbox") {
    const messages = state.mail.filter((m) => m.to === sender).slice(0, 30);
    messages.forEach((m) => {
      m.agentRead = true;
    });
    notify();
    return messages.map(({ from, title, body, at, cwd, auto }) => ({
      from,
      ...(auto ? { automatic: true } : {}),
      title,
      body,
      at,
      project: cwd,
    }));
  }
  if (
    args.action !== "send" ||
    !Number.isInteger(args.to) ||
    args.to < 1 ||
    args.to > state.panes.length ||
    args.to === sender + 1 ||
    typeof args.message !== "string" ||
    !args.message.trim() ||
    args.message.length > 12000
  )
    throw Error(
      "Choose another agent numbered 1–4 and a message up to 12,000 characters.",
    );
  const to = args.to - 1;
  // RFC 3834: an automatic turn never triggers another one, so agents can't ping-pong.
  const auto = !!jobs.get(sender)?.waking;
  const wake = args.wake !== false && !auto;
  const msg = {
    id: require("node:crypto").randomUUID(),
    from: state.panes[sender].name,
    fromAgent: sender,
    to,
    title: "Message for " + state.panes[to].name,
    body: args.message,
    cwd:
      jobs.get(sender)?.cwd ||
      state.panes[sender].cwd ||
      state.brainRoot ||
      state.cwd,
    at: Date.now(),
    read: false,
    agentRead: false,
    wake,
    auto,
    files: [],
  };
  state.mail.unshift(msg);
  notify();
  const woke = wake && onSend ? onSend(msg) : null;
  return {
    queued: true,
    to: state.panes[to].name,
    delivery: woke
      ? "Recipient will get it now: " + woke + "."
      : (auto
          ? "Sent as a notice because this is an automatic turn. "
          : "") +
        "Recipient reads it with team inbox on its next turn. Sending does not interrupt a terminal prompt.",
  };
}
module.exports = { team };
