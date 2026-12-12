function team(state, jobs, sender, args, notify) {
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
    return messages.map(({ from, title, body, at, cwd }) => ({
      from,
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
  state.mail.unshift({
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
    files: [],
  });
  notify();
  return {
    queued: true,
    to: state.panes[to].name,
    delivery:
      "Recipient can read this with team inbox. Sending does not start an agent or interrupt its prompt.",
  };
}
module.exports = { team };
