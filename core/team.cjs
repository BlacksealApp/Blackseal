const crypto = require("node:crypto"),
  agents = require("./agents.cjs");

// Tiers order who may hand work to whom: 1 small, 2 mid, 3 large. Set per agent in its
// settings, or read from the model name.
function tier(p) {
  if ([1, 2, 3].includes(p?.tier)) return p.tier;
  const m = String(p?.model || "").toLowerCase();
  if (/haiku|mini|nano|flash|lite|small/.test(m)) return 1;
  if (p?.provider === "claude" && (!m || m === "default" || /opus/.test(m)))
    return 3;
  return 2;
}
// Least privilege, attenuated downward: handing work to a smaller model is always
// allowed; the same tier or a higher one needs the user's grant (Settings → Delegation).
function mayDelegate(state, from, to) {
  const a = tier(state.panes[from]),
    b = tier(state.panes[to]);
  return (
    b < a ||
    (b === a && state.delegateSame === true) ||
    (b > a && state.delegateUp === true)
  );
}
const LEVEL = { 3: "top", 2: "mid", 1: "bottom" };
const MAX_DEPTH = 2; // a delegated agent may delegate once more, no further

function where(state, jobs, i) {
  return (
    jobs.get(i)?.cwd || state.panes[i].cwd || state.brainRoot || state.cwd
  );
}

const REMIND = { min: 1, max: 24 * 60, perAgent: 5 };

function team(state, jobs, sender, args, notify, onSend, schedule) {
  if (args.action === "list")
    return {
      you: state.panes[sender].name,
      agents: state.panes.flatMap((p, i) => p.removed ? [] : [{
        name: p.name,
        ...(p.roles?.length ? { roles: p.roles } : {}),
        provider: p.provider,
        model: p.model || "default",
        level: LEVEL[tier(p)],
        ...(i !== sender ? { delegate: mayDelegate(state, sender, i) } : {}),
        project:
          (!jobs.get(i)?.advisor && jobs.get(i)?.cwd) ||
          p.cwd ||
          (state.focusProject && state.cwd) ||
          state.brainRoot ||
          state.cwd,
        ...(p.worktree ? { branch: p.worktree.branch } : {}),
        running: jobs.has(i),
      }]),
    };
  if (args.action === "inbox") {
    const messages = state.mail.filter((m) => m.to === sender).slice(0, 30);
    messages.forEach((m) => {
      m.agentRead = true;
    });
    notify();
    return messages.map(({ id, kind, from, title, body, at, cwd, auto }) => ({
      id,
      ...(kind && kind !== "message" ? { kind } : {}),
      from,
      ...(auto ? { automatic: true } : {}),
      title,
      body,
      at,
      project: cwd,
    }));
  }
  const current = jobs.get(sender)?.waking; // set while this turn is an automatic one
  // A reminder: Blackseal wakes this agent later with the message, even after its chat
  // has closed. The only way an agent can come back to something later.
  if (args.action === "remind") {
    const minutes = Number(args.minutes);
    if (!Number.isFinite(minutes) || minutes < REMIND.min || minutes > REMIND.max)
      throw Error("Set minutes from 1 to 1440.");
    if (typeof args.message !== "string" || !args.message.trim() || args.message.length > 4000)
      throw Error("Say what to do when the reminder fires, up to 4,000 characters.");
    const id = state.panes[sender].id;
    const pending = (state.timers || []).filter((t) => t.kind === "remind" && t.toId === id);
    if (pending.length >= REMIND.perAgent)
      throw Error("You already have " + REMIND.perAgent + " reminders waiting. Let one fire first.");
    const at = Date.now() + Math.round(minutes * 60e3);
    schedule({ kind: "remind", toId: id, at, body: args.message.trim(), depth: current?.depth || 0 });
    return {
      scheduled: true,
      at: new Date(at).toISOString(),
      delivery: "Blackseal will wake you with this message in " + Math.round(minutes) + " min, even if this chat has closed. End your turn now if there is nothing else to do.",
    };
  }
  if (args.action === "ask") {
    const options = Array.isArray(args.options)
      ? args.options
          .filter((o) => typeof o === "string" && o.trim())
          .slice(0, 6)
          .map((o) => o.trim().slice(0, 200))
      : [];
    if (
      typeof args.message !== "string" ||
      !args.message.trim() ||
      args.message.length > 4000
    )
      throw Error("Ask one question up to 4,000 characters.");
    const q = {
      id: crypto.randomUUID(),
      kind: "question",
      from: state.panes[sender].name,
      fromAgent: sender,
      fromId: state.panes[sender].id,
      to: "user",
      title: "Question from " + state.panes[sender].name,
      body: args.message,
      options,
      blocking: args.blocking === true,
      cwd: where(state, jobs, sender),
      at: Date.now(),
      read: false,
      files: [],
    };
    state.mail.unshift(q);
    notify();
    return {
      asked: true,
      id: q.id,
      delivery: q.blocking
        ? "The user sees this under Questions. End your turn now; the answer wakes you."
        : "The user sees this under Questions. Keep working on what doesn't depend on it, using a stated assumption; the answer reaches you in this turn or wakes you.",
    };
  }
  if (
    !["send", "delegate"].includes(args.action) ||
    (typeof args.to !== "string" && !Number.isInteger(args.to)) ||
    typeof args.message !== "string" ||
    !args.message.trim() ||
    args.message.length > 12000
  )
    throw Error(
      "Choose another agent by name or role tag (team list) and a message up to 12,000 characters.",
    );
  // A name, a role tag ("reviewer" picks a free agent with that tag), or a grid number.
  const to = agents.resolve(state, jobs, String(args.to), sender);
  const task = args.action === "delegate";
  const depth = (current?.depth || 0) + (task ? 1 : 0);
  if (task && !mayDelegate(state, sender, to))
    throw Error(
      state.panes[to].name +
        " is " +
        LEVEL[tier(state.panes[to])] +
        " level and you are " +
        LEVEL[tier(state.panes[sender])] +
        ". Delegating to the same level or above needs the user's permission (Settings → Delegation). Send a message instead, or ask the user.",
    );
  if (task && depth > MAX_DEPTH)
    throw Error("Delegation goes two levels deep at most. Do this yourself.");
  const reply =
    typeof args.reply_to === "string"
      ? state.mail.find((m) => m.id === args.reply_to && m.to === sender)
      : null;
  // A result for a delegated task wakes the agent that delegated it, once, even from an
  // automatic turn. Otherwise RFC 3834 applies: an automatic turn never starts another.
  const result =
    reply?.kind === "task" && reply.fromAgent === to && !reply.answered;
  const auto = !!current;
  const wake = args.wake !== false && (!auto || task || result);
  if (result) {
    reply.answered = true;
    reply.answeredAt = Date.now();
  }
  const msg = {
    id: crypto.randomUUID(),
    kind: task ? "task" : result ? "result" : "message",
    from: state.panes[sender].name,
    fromAgent: sender,
    fromId: state.panes[sender].id,
    to,
    toId: state.panes[to].id,
    toName: state.panes[to].name,
    title: task
      ? "Task for " + state.panes[to].name
      : reply
        ? "Re: " + reply.title
        : "Message for " + state.panes[to].name,
    body: args.message,
    ...(reply ? { replyTo: reply.id } : {}),
    depth,
    cwd: where(state, jobs, sender),
    at: Date.now(),
    read: false,
    agentRead: false,
    wake,
    auto: auto && !task && !result,
    files: [],
  };
  state.mail.unshift(msg);
  notify();
  const woke = wake && onSend ? onSend(msg) : null;
  return {
    queued: true,
    id: msg.id,
    to: state.panes[to].name,
    delivery: woke
      ? "Recipient will get it now: " +
        woke +
        "." +
        (task
          ? " Its result comes back to you as a team message that wakes you; end your turn if you have nothing else to do."
          : "")
      : (msg.auto
          ? "Sent as a notice because this is an automatic turn. "
          : "") +
        "Recipient reads it with team inbox on its next turn. Sending does not interrupt a terminal prompt.",
  };
}
module.exports = { team, tier, mayDelegate };
