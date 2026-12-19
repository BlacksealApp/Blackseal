// What to do when a chat turn ends early. Pure, so it can be tested without Electron.
//
// A turn that finished, or that the user stopped, needs nothing. One that died on a usage
// limit waits for the reset; one that died on anything transient (network, a crash, a
// server error) is resumed a few times with backoff; one that needs the user (signed out,
// a bad model) is left with a note. Resuming is a "continue" message to the same agent.

const RECOVER = {
  tries: 3,
  backoff: [30e3, 2 * 60e3, 10 * 60e3],
  quotaTries: 3,
  quotaDefault: 30 * 60e3,
  quotaSlack: 60e3,
  quotaMax: 6 * 3600e3,
};

const QUOTA = /quota|\bresets?\s+(in|at|\d)|rate.?limit|\b429\b|resource.?exhausted|usage limit|limit reached|hit your\b.{0,40}\blimit/i;
const FATAL = /not (logged|signed) in(to)?\b|unauthori[sz]ed|\b401\b|\b403\b|invalid (api )?key|unknown model|model \S+ (is )?not (found|available)|install \S+ first/i;

// "Resets in 1h28m53s", "resets in 45m", "resets 3pm", "resets at 3:30 PM".
function resetWait(text, now = Date.now()) {
  const rel = text.match(/resets? in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i);
  if (rel && (rel[1] || rel[2] || rel[3]))
    return ((+rel[1] || 0) * 3600 + (+rel[2] || 0) * 60 + (+rel[3] || 0)) * 1000;
  const at = text.match(/(?:resets?(?: at)?|try again at)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (at) {
    if (+at[1] < 1 || +at[1] > 12 || +(at[2] || 0) > 59) return 0;
    let h = +at[1] % 12;
    if (/pm/i.test(at[3])) h += 12;
    const d = new Date(now);
    d.setHours(h, +at[2] || 0, 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime() - now;
  }
  return 0;
}

function classify(error, now = Date.now()) {
  const e = String(error || "");
  if (QUOTA.test(e)) {
    const wait = resetWait(e, now) || RECOVER.quotaDefault;
    return { kind: "quota", wait: wait + RECOVER.quotaSlack };
  }
  if (FATAL.test(e)) return { kind: "fatal" };
  return { kind: "transient" };
}

// turn: { error, stopped, userStopped }; attempt: how many resumes already ran for this work.
// Returns { action: "none" } | { action: "note", text } | { action: "retry", wait, attempt, kind, reason }.
function plan({ error, stopped, userStopped }, attempt = 0, now = Date.now()) {
  if (userStopped) return { action: "none" };
  if (!error && !stopped) return { action: "none" };
  const reason = oneLine(error || "The turn stopped before finishing.");
  const how = classify(error || "", now);
  if (how.kind === "fatal")
    return { action: "note", text: "Not resumed automatically: " + reason };
  const limit = how.kind === "quota" ? RECOVER.quotaTries : RECOVER.tries;
  const next = attempt + 1;
  if (next > limit)
    return { action: "note", text: "Stopped retrying after " + limit + " tries: " + reason + ". Reply here to continue.", giveUp: true };
  const wait = how.kind === "quota" ? how.wait : RECOVER.backoff[next - 1] ?? RECOVER.backoff.at(-1);
  return { action: "retry", wait, attempt: next, kind: how.kind, reason };
}

const oneLine = (e) => String(e).replace(/\s+/g, " ").trim().slice(0, 240);

module.exports = { plan, classify, resetWait, RECOVER };
