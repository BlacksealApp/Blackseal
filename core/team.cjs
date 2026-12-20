const crypto = require("node:crypto"),
  agents = require("./agents.cjs"),
  { folder } = require("./workspace.cjs");
function tier(p) {
  if ([1, 2, 3].includes(p?.tier)) return p.tier;
  const m = String(p?.model || "").toLowerCase();
  if (/haiku|mini|nano|flash|lite|small/.test(m)) return 1;
  if (p?.provider === "claude" && (!m || m === "default" || /opus/.test(m)))
    return 3;
  return 2;
}
function mayDelegate(state, from, to) {
  const giver = agents.find(state, from),
    a = tier(giver),
    b = tier(agents.find(state, to));
  if (giver.assign === "solo") return false;
  if (b < a) return true;
  const same = giver.assign ? giver.assign !== "below" : state.delegateSame === true;
  const up = giver.assign ? giver.assign === "any" : state.delegateUp === true;
  return b === a ? same : up;
}
const LEVEL = { 3: "top", 2: "mid", 1: "bottom" };
const MAX_DEPTH = 2;

const where = (state, jobs, p) => jobs.get(p.id)?.cwd || folder(state, p).path;

const REMIND = { min: 1, max: 24 * 60, perAgent: 5 };

function checkDelegation(state, sender, to, depth) {
  const me = agents.find(state, sender);
  const target = agents.find(state, to);
  if (me.assign === "solo")
    throw Error("You work solo: the user set you not to assign tasks. Do this yourself or ask the user.");
  if (!mayDelegate(state, sender, to))
    throw Error(target.name + " is " + LEVEL[tier(target)] + " level and you are " + LEVEL[tier(me)] +
      ". Delegating to the same level or above needs permission in the agent’s settings. Send a message instead, or ask the user.");
  if (depth > MAX_DEPTH)
    throw Error("Delegation goes two levels deep at most. Do this yourself.");
}

function team({ state, jobs, sender, args, changed, wake: onSend, notice, schedule, origin = jobs.get(sender)?.session?.record?.id }) {
  const me = agents.find(state, sender);
  if (!me) throw Error("This agent was deleted.");
  if (args.action === "list")
    return {
      you: me.name,
      agents: state.panes.map((p) => ({
        name: p.name,
        ...(p.roles?.length ? { roles: p.roles } : {}),
        provider: p.provider,
        model: p.model || "default",
        level: LEVEL[tier(p)],
        ...(p !== me ? { delegate: mayDelegate(state, sender, p.id) } : {}),
        project: jobs.get(p.id)?.advisor ? folder(state, p).path : where(state, jobs, p),
        ...(p.worktree ? { branch: p.worktree.branch } : {}),
        running: jobs.has(p.id),
      })),
    };
  if (args.action === "inbox") {
    const messages = state.mail.filter((m) => m.toId === sender).slice(0, 30);
    messages.forEach((m) => {
      m.agentRead = true;
    });
    changed();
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
  const current = jobs.get(sender)?.waking;
  if (args.action === "remind") {
    const minutes = Number(args.minutes);
    if (!Number.isFinite(minutes) || minutes < REMIND.min || minutes > REMIND.max)
      throw Error("Set minutes from 1 to 1440.");
    if (typeof args.message !== "string" || !args.message.trim() || args.message.length > 4000)
      throw Error("Say what to do when the reminder fires, up to 4,000 characters.");
    const id = me.id;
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
      ...(origin && { origin }),
      from: me.name,
      fromId: me.id,
      title: "Question from " + me.name,
      body: args.message,
      options,
      blocking: args.blocking === true,
      cwd: where(state, jobs, me),
      at: Date.now(),
      read: false,
      files: [],
    };
    state.mail.unshift(q);
    changed();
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
    typeof args.to !== "string" ||
    typeof args.message !== "string" ||
    !args.message.trim() ||
    args.message.length > 12000
  )
    throw Error(
      "Choose another agent by name or role tag (team list) and a message up to 12,000 characters.",
    );
  const to = agents.resolve(state, jobs, args.to, sender),
    target = agents.find(state, to);
  const task = args.action === "delegate";
  const depth = (current?.depth || 0) + (task ? 1 : 0);
  if (task) checkDelegation(state, sender, to, depth);
  const reply =
    typeof args.reply_to === "string"
      ? state.mail.find((m) => m.id === args.reply_to && m.toId === sender)
      : null;
  const result = reply?.kind === "task" && reply.fromId === to && !task;
  const auto = !!current,
    id = crypto.randomUUID();
  const wake = !auto || task || result;
  if (result) {
    reply.answered = true;
    reply.answeredAt = Date.now();
    reply.resultIds = [...(reply.resultIds || []), id];
  }
  const msg = {
    id,
    kind: task ? "task" : result ? "result" : "message",
    from: me.name,
    fromId: me.id,
    toId: target.id,
    toName: target.name,
    title: task
      ? "Task for " + target.name
      : reply
        ? "Re: " + reply.title
        : "Message for " + target.name,
    body: args.message,
    ...(reply ? { replyTo: reply.id } : {}),
    ...(task && origin && { origin, autoReturn: true, group: jobs.get(sender)?.session?.turn?.task?.id }),
    ...(result && reply.origin && { chat: reply.origin, group: reply.group }),
    depth: result ? Math.max(0, (reply.depth || 1) - 1) : depth,
    cwd: where(state, jobs, me),
    at: Date.now(),
    read: false,
    agentRead: false,
    wake,
    auto: auto && !task && !result,
    files: [],
  };
  state.mail.unshift(msg);
  const woke = wake && onSend ? onSend(msg) : null;
  if (!woke) notice?.(msg);
  changed();
  return {
    queued: true,
    id: msg.id,
    to: target.name,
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
module.exports = { team, tier, mayDelegate, checkDelegation };
