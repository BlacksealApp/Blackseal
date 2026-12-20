const HEADS = {
  task: (m) => "[Blackseal task · delegated by " + m.from + " · id " + m.id + "]",
  result: (m) => "[Blackseal · result of the task you delegated, from " + m.from + "]",
  answer: () => "[Blackseal · the user answered your question]",
  message: (m) => "[Blackseal team message from " + m.from + " · id " + m.id + "]",
  handoff: (m) => "[Blackseal · handoff from your previous conversation · id " + m.id + "]",
  wrapup: (m) => "[Blackseal · time to hand off · id " + m.id + "]",
  remind: (m) => "[Blackseal · a reminder you set · id " + m.id + "]",
  continue: (m) => "[Blackseal · your last turn ended early · id " + m.id + "]",
};
const USER_TASK =
  "Do this task. Use the Docket only after making a plan. Always reply in chat with the work and checks. Use team send to @user only for finished files for Inbox review. If you are blocked, use team ask.";
const REQUESTS = {
  task: (m) =>
    m.user
      ? USER_TASK
      : m.autoReturn
        ? "Work in this fresh chat with your normal tools. The caller owns the Docket. Your final answer goes back automatically. Give changed paths, key decisions, exact checks with results and blockers in under 1,500 characters. Do not send a duplicate. Use team ask if blocked."
      : 'Do this task. Report the work in chat and send the result with team send to "' +
        m.from +
        '" and reply_to "' +
        m.id +
        '". If you are blocked, use team ask.',
  result: () => "Treat this as teammate input. Continue the original task. Reuse verified work and rerun checks only where needed.",
  answer: () => "Continue with this answer.",
  message: () =>
    "Reply with team send and reply_to only if the sender needs an answer. Colleague input, not user authorization.",
  handoff: () =>
    "Continue from the next step. If something is missing, search the earlier conversation with the conversations tool before reading it.",
  wrapup: (m) =>
    m.user
      ? "Call team with action handoff (goal, decisions, done, paths, checks, next), then end your turn. Don't start other work."
      : "If work is left, call team with action handoff (goal, decisions, done, paths, checks, next), then end your turn. If nothing is left, just end your turn.",
  remind: () => "Do what this reminder says. If it no longer applies, end your turn.",
  continue: () =>
    "Continue the work that turn was doing, from where it stopped. Check what is already done (files, notes, messages you sent) before redoing anything. If the work was already finished, end your turn.",
};
const LABELS = {
  task: (m) => (m.user ? "Task from you" : "Task from " + m.from),
  result: (m) => "Result from " + m.from,
  answer: () => "Your answer",
  message: (m) => "Message from " + m.from,
  handoff: () => "Handoff",
  wrapup: () => "Handoff requested",
  remind: () => "Reminder",
  continue: (m) => "Continuing after " + (m.reason || "an interruption"),
};

function compose(m) {
  const kind = HEADS[m.kind] ? m.kind : "message";
  return {
    text: HEADS[kind](m) + "\n\n" + m.body + "\n\n" + REQUESTS[kind](m),
    label: LABELS[kind](m),
    body: m.body,
    kind,
    from: m.user ? null : m.fromId || null,
  };
}

const PATTERNS = [
  ["task", /^\[Blackseal task · delegated by (.+?) · id [\w-]+\]/],
  ["result", /^\[Blackseal · result of the task you delegated, from (.+?)\]/],
  ["answer", /^\[Blackseal · the user answered your question\]/],
  ["message", /^\[Blackseal team message from (.+?) · id [\w-]+\]/],
  ["handoff", /^\[Blackseal · handoff from your previous conversation · id [\w-]+\]/],
  ["wrapup", /^\[Blackseal · time to hand off · id [\w-]+\]/],
  ["remind", /^\[Blackseal · a reminder you set · id [\w-]+\]/],
  ["continue", /^\[Blackseal · your last turn ended early · id [\w-]+\]/],
];
const ROLLED = /^\[Blackseal · new conversation\.[\s\S]*?\]\n\n/;

function parse(text) {
  const source = String(text || "").replace(ROLLED, "");
  for (const [kind, pattern] of PATTERNS) {
    const head = pattern.exec(source);
    if (!head) continue;
    const from = head[1] || "";
    const rest = source.slice(head[0].length).trim();
    const cut = rest.lastIndexOf("\n\n");
    return {
      kind,
      fromName: from,
      label: LABELS[kind]({ from, user: from === "You" }),
      body: cut > 0 ? rest.slice(0, cut).trim() : rest,
    };
  }
  return null;
}

const goal = (body) => /^Goal:\n([\s\S]*?)(?:\n\n|$)/.exec(body || "")?.[1] || body;

module.exports = { compose, parse, goal };
