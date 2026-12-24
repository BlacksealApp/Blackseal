const crypto = require("node:crypto");
const agents = require("./agents.cjs"),
  wakeText = require("./wake-text.cjs"),
  { plan, classify, RECOVER } = require("./recover.cjs");

const LIMITS = { concurrent: 6, plan: 99 };
const LONGEST_TURN_MS = 2 * 60 * 60 * 1000;
const TIMER_MS = 5000;
const RETRY_MS = 30000;
const START_TRIES = 4;
const RESULT_WAIT_MS = 45000;
const RECEIPT_WAIT_MS = 10000;
const LOG_KEPT_MS = 7 * 86400000;
const TIMER_GRACE_MS = 86400000;

module.exports = function wakes(desk) {
  const { state, jobs, save, sync } = desk;
  const queue = new Set(),
    starting = new Map();
  let pumping = false;
  if (state.wakeLimits && "daily" in state.wakeLimits) {
    const { concurrent, plan } = state.wakeLimits;
    state.wakeLimits = { ...(concurrent !== 3 && { concurrent }), ...(plan !== 70 && { plan }) };
    delete state.wakeDays;
  }

  const limits = () => ({ concurrent: state.wakeLimits?.concurrent ?? LIMITS.concurrent, plan: state.wakeLimits?.plan ?? LIMITS.plan });
  const letter = (id) => state.mail.find((m) => m.id === id);
  const resumes = (p) => p?.resumeAfterReset ?? state.resumeAfterReset !== false;
  const forReset = (t) => t.kind === "continue" && classify(t.reason).kind === "quota";
  function dropResumes(agentId) {
    state.timers = (state.timers || []).filter((t) => !forReset(t) || t.toId !== agentId);
    for (const m of state.mail) if (m.heldUntil && m.toId === agentId) delete m.heldUntil;
    save();
    sync();
  }
  function setResumes(on, p) {
    if (!p) state.resumeAfterReset = on;
    else if (on === resumes()) delete p.resumeAfterReset;
    else p.resumeAfterReset = on;
    for (const q of p ? [p] : state.panes) if (!resumes(q)) dropResumes(q.id);
  }
  function hold(m, why, until = null) {
    waiting.get(m.id)?.finish();
    m.held = why;
    if (until) m.heldUntil = until;
    else delete m.heldUntil;
    save();
    sync();
  }
  function releaseDue() {
    const now = Date.now();
    for (const m of state.mail)
      if (m.heldUntil && m.heldUntil <= now && m.held) {
        delete m.held;
        delete m.heldUntil;
        queue.add(m.id);
      }
  }

  const waiting = new Map();
  const receipts = new Map();
  function waitForResult(job, queued) {
    const task = letter(queued.id);
    const worker = task && agents.find(state, task.toId);
    if (!task?.autoReturn || !queue.has(task.id) || !worker || jobs.has(worker.id) ||
        starting.has(worker.id) || automaticTurns() >= limits().concurrent || reasonToHold(worker, task))
      return queued;
    return new Promise(resolve => {
      const timer = setTimeout(() => finish(), RESULT_WAIT_MS);
      timer.unref?.();
      function finish(result) {
        clearTimeout(timer);
        waiting.delete(task.id);
        resolve(result || queued);
      }
      waiting.set(task.id, { job, turn: job.session.turn, finish });
    });
  }

  function returnToTool(m) {
    const pending = waiting.get(m.replyTo);
    if (!pending || pending.job !== jobs.get(m.toId) || pending.job.session.turn !== pending.turn ||
        pending.job.session.userStopped || pending.job.session.record.id !== m.chat) return false;
    const timer = setTimeout(() => releaseReceipt(m.id), RECEIPT_WAIT_MS);
    timer.unref?.();
    receipts.set(m.id, { job: pending.job, timer });
    pending.finish({ receipt: m.id, from: m.from, answer: m.body });
    return true;
  }

  function releaseReceipt(id) {
    const receipt = receipts.get(id);
    if (!receipt) return;
    clearTimeout(receipt.timer);
    receipts.delete(id);
    const m = letter(id);
    if (m && !m.agentRead) {
      queue.add(id);
      setImmediate(pump);
    }
  }

  function acknowledge(session, id) {
    const receipt = receipts.get(id);
    if (!receipt || receipt.job.session !== session) return;
    clearTimeout(receipt.timer);
    receipts.delete(id);
    const m = letter(id);
    if (m) {
      m.agentRead = true;
      landed(id);
      save();
      sync();
    }
  }

  function closeRequests(session) {
    for (const pending of waiting.values()) if (pending.job.session === session) pending.finish();
    for (const [id, receipt] of receipts) if (receipt.job.session === session) releaseReceipt(id);
  }

  function wake(m) {
    if (state.autoWake === false && !m.user) return null;
    const p = agents.find(state, m.toId);
    if (!desk.launch.chatty(p)) return null;
    const job = jobs.get(p.id);
    if (job && !job.chat && !job.advisor) return null;
    if (m.kind === "result" && returnToTool(m)) return "returned to active delegate call";
    queue.add(m.id);
    setImmediate(pump);
    if (job && (m.autoReturn || (m.chat && m.chat !== job.session?.record?.id))) return "queued behind current work";
    return job?.chat ? "added to its current turn" : "queued to start a turn";
  }

  function reasonToHold(p, m) {
    if (m.user) return null;
    if (state.autoWake === false) return { why: "Automatic turns are off" };
    const ceiling = limits().plan;
    const used = desk.usage.planUsed(p);
    if (used >= ceiling)
      return { why: "Plan has " + Math.max(0, 100 - used) + "% left", until: resumes(p) ? desk.usage.planResets(p) : null };
    if (desk.usage.overBudget(p)) return { why: "OpenRouter budget reached" };
    return null;
  }
  const automaticTurns = () =>
    [...starting.values()].filter((m) => !m.user).length +
    [...jobs.values()].filter((j) => j.waking || j.inline).length;

  function siblingResults(m) {
    if (m.kind !== "result" || !m.group || !m.chat) return [];
    const batch = [];
    let length = m.body.length;
    for (const id of queue) {
      if (id === m.id) continue;
      const r = letter(id);
      if (!r || r.agentRead || r.kind !== "result" || r.group !== m.group || r.chat !== m.chat ||
          r.toId !== m.toId || r.depth !== m.depth || r.held || r.user) continue;
      length += r.body.length;
      if (length > 12000) break;
      batch.push(r);
    }
    return batch;
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    try {
      const ahead = (id) => (letter(id)?.kind === "handoff" ? 0 : 1);
      for (const id of [...queue].sort((a, b) => ahead(a) - ahead(b))) {
        const m = letter(id),
          p = m && agents.find(state, m.toId);
        if (!queue.has(id)) continue;
        if (!m || m.agentRead || !p) {
          queue.delete(id);
          continue;
        }
        if (starting.has(p.id)) continue;
        const job = jobs.get(p.id);
        if (job && (!job.chat || m.kind === "handoff" || m.autoReturn || (m.chat && m.chat !== job.session?.record?.id))) continue;
        if (!job && !m.user && automaticTurns() >= limits().concurrent) continue;
        if (m.kind === "result" && m.group && Date.now() - m.at < 15000 &&
            state.mail.some(t => t.kind === "task" && t.group === m.group && t.origin === m.chat &&
              t.fromId === p.id && !t.answered && !t.held && jobs.get(t.toId)?.waking?.id === t.id)) continue;
        queue.delete(id);
        const held = reasonToHold(p, m);
        if (held) hold(m, held.why, held.until);
        else start(p, m);
      }
    } finally {
      pumping = false;
    }
  }
  async function start(p, m) {
    starting.set(p.id, m);
    const siblings = siblingResults(m);
    for (const other of siblings) queue.delete(other.id);
    const composed = wakeText.compose(siblings.length ? {
      ...m,
      from: [m, ...siblings].map(r => r.from).join(", "),
      body: [m, ...siblings].map(r => r.from + "\n" + r.body).join("\n\n"),
    } : m);
    if (siblings.length) {
      composed.from = null;
      composed.siblings = siblings.map(r => r.id);
    }
    try {
      for (const one of [m, ...siblings]) one.dispatching = true;
      desk.flush();
      await desk.chats.send(p.id, { chat: m.chat, text: composed.text, wake: { id: m.id, autoReturn: m.autoReturn, parentId: m.group, usageId: m.usageId, mode: m.mode, user: !!m.user, ...composed } });
    } catch (e) {
      for (const other of siblings) {
        delete other.dispatching;
        queue.add(other.id);
      }
      delete m.dispatching;
      m.startTries = (m.startTries || 0) + 1;
      if (m.startTries < START_TRIES) {
        const again = setTimeout(() => {
          queue.add(m.id);
          pump();
        }, RETRY_MS);
        again.unref?.();
      } else hold(m, String(e.message || e));
    } finally {
      starting.delete(p.id);
      pump();
    }
  }

  function claimed(agentId, id, steered, turn) {
    const m = letter(id);
    if (!m) return;
    delete m.dispatching;
    m.agentRead = true;
    delete m.held;
    if (turn) {
      if (steered) turn.steered.push(id);
      else turn.wake = id;
    }
    const job = jobs.get(agentId);
    if (steered || !job?.chat || m.user) return;
    job.waking = { id, kind: m.kind || "message", fresh: 0, calls: 0, depth: m.depth || 0 };
    job.waking.timer = setTimeout(() => tooLong(agentId, job), LONGEST_TURN_MS);
    job.waking.timer.unref?.();
  }
  function landed(id) {
    const m = letter(id);
    if (m) m.landedAt = Date.now();
  }
  function missed(id, stoppedByUser) {
    const m = letter(id);
    if (!m) return;
    m.agentRead = false;
    if (stoppedByUser) hold(m, "You stopped the turn it was joining");
    else queue.add(id);
  }
  function spend(agentId, u) {
    const w = jobs.get(agentId)?.waking;
    if (!w || u.fresh === undefined) return;
    w.fresh += u.fresh || 0;
    if (!u.repeat) w.calls++;
    const m = letter(w.id);
    if (m) m.spent = { fresh: w.fresh, calls: w.calls };
  }
  function finished(agentId, w) {
    waiting.get(w.id)?.finish();
    clearTimeout(w.timer);
    const cut = Date.now() - LOG_KEPT_MS;
    state.wakeLog = (state.wakeLog || []).filter((e) => e.at > cut).slice(-500);
    state.wakeLog.push({
      at: Date.now(),
      agent: agents.find(state, agentId)?.name,
      agentId,
      kind: w.kind,
      fresh: w.fresh,
      calls: w.calls,
      stopped: w.stopped || null,
    });
    save();
  }
  function tooLong(agentId, job) {
    if (jobs.get(agentId) !== job) return;
    job.waking.stopped = "time";
    const m = letter(job.waking.id);
    if (m) m.needsTurn = true;
    desk.chats.stop(agentId);
    desk.chats.note(
      agentId,
      "Automatic turn stopped after " +
        LONGEST_TURN_MS / 3600e3 +
        " hours without finishing. Reply here to continue it.",
    );
  }

  function schedule(entry) {
    const cut = Date.now() - TIMER_GRACE_MS;
    state.timers = (state.timers || []).filter(t => t.at > cut);
    state.timers.push({ id: crypto.randomUUID(), ...entry });
    if (entry.kind === "remind") {
      try {
        desk.flush();
      } catch (error) {
        state.timers.pop();
        throw error;
      }
    } else save();
    sync();
  }
  function fireTimers() {
    releaseDue();
    pump();
    const now = Date.now(),
      due = (state.timers || []).filter((t) => t.at <= now);
    if (!due.length) return;
    state.timers = state.timers.filter((t) => t.at > now);
    for (const t of due) {
      const p = agents.find(state, t.toId);
      if (!p || letter(t.id)) continue;
      const reminder = t.kind === "remind";
      const m = {
        ...t,
        from: reminder ? p.name : "Blackseal",
        fromId: t.toId,
        toName: p.name,
        title: reminder ? "Reminder for " + p.name : "Continue: " + (t.reason || "interrupted turn"),
        depth: t.depth || 0,
        at: now,
        read: true,
        agentRead: false,
        wake: true,
        files: [],
      };
      state.mail.unshift(m);
      wake(m);
    }
    save();
    sync();
  }

  function recover(p, record, turn) {
    if (turn.userStopped || (!turn.error && !turn.stopped)) return;
    const m = turn.wake ? letter(turn.wake) : null;
    const next = plan(
      { error: turn.error, stopped: turn.stopped, userStopped: turn.userStopped },
      m?.root ? m.attempt || 0 : 0,
    );
    if (next.action === "note") {
      if (m && next.giveUp) m.needsTurn = true;
      desk.chats.note(p.id, next.text);
      return;
    }
    if (next.action !== "retry") return;
    if (next.kind === "quota" && !resumes(p)) {
      if (m) m.needsTurn = true;
      desk.chats.note(p.id, "Usage limit reached. Continuing after a reset is off for " + p.name + ". Reply here to continue.");
      return;
    }
    if (next.kind === "quota") {
      const limits = desk.usage.limitsOf?.(p);
      const weekly = /\b(weekly|7-day|seven day)\b/i.test(turn.error || "");
      const reset = Number(limits?.[weekly ? "secondary" : "primary"]?.resets_at);
      if (Number.isFinite(reset) && reset > 0) {
        const wait = reset * 1000 + RECOVER.quotaSlack - Date.now();
        if (wait > 0) next.wait = wait;
      }
    }
    const work = m?.work || (turn.text || "").slice(0, 4000);
    schedule({
      kind: "continue",
      toId: p.id,
      at: Date.now() + next.wait,
      work,
      body:
        "The turn stopped because: " +
        next.reason +
        (work ? "\n\nIt was working on:\n" + work : ""),
      reason: next.reason,
      root: m?.root || turn.wake || "user:" + turn.at,
      chat: record?.id,
      usageId: turn.task?.id,
      mode: turn.task?.mode,
      attempt: next.attempt,
      user: !m || !!m.user,
      depth: m?.depth || 0,
    });
    const when =
      next.wait >= 60e3
        ? "in " + Math.round(next.wait / 60e3) + " min"
        : "in " + Math.round(next.wait / 1000) + " s";
    const quota = next.kind === "quota";
    desk.chats.note(
      p.id,
      (quota ? "Usage limit reached. " : "The turn ended early: " + next.reason + ". ") +
        "Continuing automatically " +
        when +
        " (try " +
        next.attempt +
        " of " +
        (quota ? RECOVER.quotaTries : RECOVER.tries) +
        ").",
    );
  }

  function toSelf(agentId, kind, body, { user = false, depth = 0, chat } = {}) {
    const p = desk.agent(agentId);
    const m = {
      id: crypto.randomUUID(),
      kind,
      user,
      chat,
      from: "Blackseal",
      fromId: p.id,
      toId: p.id,
      toName: p.name,
      title: (kind === "handoff" ? "Handoff for " : "Handoff requested from ") + p.name,
      body: String(body).slice(0, 20000),
      depth,
      at: Date.now(),
      read: true,
      agentRead: false,
      wake: true,
      files: [],
    };
    state.mail.unshift(m);
    if (!wake(m) && state.autoWake === false) hold(m, "Automatic turns are off");
    save();
    sync();
  }

  function fromUser(agentId, kind, title, body, extra = {}) {
    const p = desk.agent(agentId);
    const m = {
      id: crypto.randomUUID(),
      kind,
      user: true,
      from: "You",
      toId: p.id,
      toName: p.name,
      title,
      body: String(body).slice(0, 12000),
      depth: 0,
      at: Date.now(),
      read: true,
      agentRead: false,
      wake: true,
      files: [],
      ...extra,
    };
    state.mail.unshift(m);
    m.delivery = wake(m);
    save();
    sync();
    return m;
  }

  function setAutomatic(on) {
    state.autoWake = on;
    if (on) return void setImmediate(pump);
    for (const pending of waiting.values()) pending.finish();
    for (const id of [...queue]) {
      const m = letter(id);
      if (m?.user) continue;
      queue.delete(id);
      if (m) m.held = "Automatic turns are off";
    }
  }
  function resumeWaiting() {
    state.wakesSince ??= Date.now();
    const since = Math.max(state.wakesSince, Date.now() - TIMER_GRACE_MS);
    for (const m of state.mail) {
      if (m.dispatching) {
        delete m.dispatching;
        hold(m, "Delivery uncertain after restart. Check the conversation before sending again.");
      }
      if (m.wake && m.toId && !m.agentRead && !m.held && !m.auto && m.at >= since) queue.add(m.id);
    }
    if (state.autoWake === false) setAutomatic(false);
    setImmediate(pump);
  }
  function release(id) {
    const m = letter(id);
    if (!m?.held) throw Error("That message isn't waiting.");
    delete m.held;
    m.user = true;
    m.startTries = 0;
    queue.add(id);
    pump();
  }

  const timer = setInterval(fireTimers, TIMER_MS);
  timer.unref?.();
  return {
    wake,
    waitForResult,
    acknowledge,
    closeRequests,
    checkInline(p) {
      const held = reasonToHold(p, {});
      if (held) throw Error(held.why);
      if (starting.has(p.id) || automaticTurns() >= limits().concurrent)
        throw Error("Automatic turns are busy. Use normal delegation to queue this task.");
    },
    pump,
    claimed,
    landed,
    missed,
    spend,
    finished,
    schedule,
    fireTimers,
    recover,
    fromUser,
    toSelf,
    setAutomatic,
    setResumes,
    resumes,
    forReset,
    dropResumes,
    resumeWaiting,
    release,
    limits,
    waiting: () => queue.size + starting.size,
    stop() {
      for (const pending of waiting.values()) pending.finish();
      for (const receipt of receipts.values()) clearTimeout(receipt.timer);
      receipts.clear();
      clearInterval(timer);
      queue.clear();
    },
  };
};
module.exports.LIMITS = LIMITS;
