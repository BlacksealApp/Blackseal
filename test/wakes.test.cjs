const test = require("node:test"),
  assert = require("node:assert/strict");
const makeWakes = require("../core/wakes.cjs");

const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));

function fixture(t, { agents = ["a1"], limits, hold = false } = {}) {
  const state = {
    mail: [],
    panes: agents.map((id) => ({ id, name: "Agent " + id, provider: "claude" })),
    wakeLimits: limits,
  };
  const sent = [],
    notes = [],
    gates = [],
    plan = { used: 0, resets: null, budget: false };
  const desk = {
    state,
    jobs: new Map(),
    save() {},
    flush() {},
    sync() {},
    agent: (id) => state.panes.find((p) => p.id === id),
    launch: { chatty: () => true },
    usage: {
      planUsed: () => plan.used,
      planResets: () => plan.resets,
      overBudget: () => plan.budget,
    },
    chats: {
      send(id, message) {
        sent.push({ id, message });
        if (!hold) return Promise.resolve({});
        return new Promise((resolve) => gates.push(resolve));
      },
      stop() {},
      note: (id, text) => notes.push({ id, text }),
    },
  };
  const wakes = makeWakes(desk);
  t.after(() => wakes.stop());
  let n = 0;
  const letter = (toId, extra = {}) => {
    const m = {
      id: "m" + ++n,
      kind: "message",
      from: "Opus",
      fromId: "boss",
      toId,
      body: "do " + n,
      depth: 0,
      at: Date.now(),
      read: false,
      agentRead: false,
      wake: true,
      files: [],
      ...extra,
    };
    state.mail.unshift(m);
    return m;
  };
  return { state, desk, wakes, sent, notes, gates, plan, letter };
}

test("a letter wakes its recipient with the composed text", async (t) => {
  const f = fixture(t);
  const m = f.letter("a1");
  assert.equal(f.wakes.wake(m), "queued to start a turn");
  await tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].id, "a1");
  assert.match(f.sent[0].message.text, /^\[Blackseal team message from Opus/);
  assert.equal(f.sent[0].message.wake.id, m.id);
});

test("automatic turns default to six with one percent reserved", t => {
  assert.deepEqual(fixture(t).wakes.limits(), { concurrent: 6, plan: 99 });
  assert.deepEqual(fixture(t, { limits: { daily: 2, concurrent: 4, plan: 85 } }).wakes.limits(), { concurrent: 4, plan: 85 });
});

test("a failed start waits before trying again", async (t) => {
  const f = fixture(t);
  f.desk.chats.send = async (id, message) => {
    f.sent.push({ id, message });
    throw Error("no binary");
  };
  const m = f.letter("a1");
  f.wakes.wake(m);
  await tick();
  assert.equal(m.startTries, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(m.held, undefined);
});

test("at most the concurrent number of automatic turns run at once", async (t) => {
  const f = fixture(t, { agents: ["a1", "a2", "a3"], limits: { concurrent: 2 }, hold: true });
  const mails = ["a1", "a2", "a3"].map((id) => f.letter(id));
  mails.forEach((m) => f.wakes.wake(m));
  await tick();
  assert.deepEqual(f.sent.map((s) => s.id), ["a1", "a2"]);
  assert.equal(mails[2].held, undefined);
  assert.equal(f.wakes.waiting(), 3);
  f.gates[0]({});
  await tick();
  assert.deepEqual(f.sent.map((s) => s.id), ["a1", "a2", "a3"]);
  f.gates.forEach((g) => g({}));
});

test("a full plan window holds the turn and it starts once heldUntil passes", async (t) => {
  const f = fixture(t);
  f.plan.used = 99;
  f.plan.resets = Date.now() + 400;
  const m = f.letter("a1");
  f.wakes.wake(m);
  await tick();
  assert.equal(f.sent.length, 0);
  assert.match(m.held, /Plan has 1% left/);
  assert.equal(m.heldUntil, f.plan.resets);
  f.wakes.fireTimers();
  await tick();
  assert.equal(f.sent.length, 0);
  assert.ok(m.held);
  await tick(450);
  f.plan.used = 5;
  f.wakes.fireTimers();
  await tick();
  assert.equal(f.sent.length, 1);
  assert.equal(m.held, undefined);
  assert.equal(m.heldUntil, undefined);
});

test("an OpenRouter budget hold has no release time and needs release()", async (t) => {
  const f = fixture(t);
  f.plan.budget = true;
  const m = f.letter("a1");
  f.wakes.wake(m);
  await tick();
  assert.equal(m.held, "OpenRouter budget reached");
  assert.equal(m.heldUntil, undefined);
  f.plan.budget = false;
  f.wakes.fireTimers();
  await tick();
  assert.equal(f.sent.length, 0);
  f.wakes.release(m.id);
  await tick();
  assert.equal(f.sent.length, 1);
  assert.equal(m.user, true);
  assert.throws(() => f.wakes.release(m.id), /isn't waiting/);
});

test("messages from the user bypass every limit", async (t) => {
  const f = fixture(t, { agents: ["a1", "a2", "a3"], limits: { daily: 0, concurrent: 1, plan: 10 }, hold: true });
  f.plan.used = 100;
  f.plan.budget = true;
  f.state.autoWake = false;
  for (const id of ["a1", "a2", "a3"]) f.wakes.fromUser(id, "task", "Task", "do it");
  await tick();
  assert.deepEqual(f.sent.map((s) => s.id).sort(), ["a1", "a2", "a3"]);
  assert.ok(f.sent.every((s) => s.message.wake.user));
  assert.equal(f.state.wakeDays?.counts?.a1 || 0, 0);
  f.gates.forEach((g) => g({}));
});

test("with automatic turns off only the user's letters wake anyone", async (t) => {
  const f = fixture(t);
  f.wakes.setAutomatic(false);
  const m = f.letter("a1");
  assert.equal(f.wakes.wake(m), null);
  f.wakes.fromUser("a1", "message", "Hi", "hello");
  await tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].message.wake.user, true);
});

test("continue turns carry the original work and never nest earlier prompts", async (t) => {
  const f = fixture(t);
  const p = f.desk.agent("a1");
  f.wakes.recover(p, {}, { error: "Overloaded, try again", text: "Writing the report", at: 1, wake: null });
  assert.equal(f.state.timers.length, 1);
  const body1 = f.state.timers[0].body;
  assert.equal(body1.split("It was working on:").length, 2);
  assert.match(body1, /It was working on:\nWriting the report$/);
  let previous = f.state.timers[0];
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.equal(previous.attempt, attempt);
    previous.at = Date.now() - 1;
    f.wakes.fireTimers();
    await tick();
    const m = f.state.mail.find((x) => x.kind === "continue" && x.attempt === attempt);
    assert.ok(m);
    assert.equal(m.work, "Writing the report");
    const composed = f.sent.at(-1).message;
    assert.match(composed.text, /^\[Blackseal · your last turn ended early/);
    f.wakes.claimed("a1", m.id, false, { steered: [] });
    f.wakes.recover(p, {}, { error: "Overloaded, try again", text: composed.text, at: 2, wake: m.id });
    if (attempt === 3) {
      assert.equal(f.state.timers.length, 0);
      assert.match(f.notes.at(-1).text, /Stopped retrying after 3 tries/);
      assert.equal(m.needsTurn, true);
      break;
    }
    previous = f.state.timers.at(-1);
    assert.equal(previous.work, "Writing the report");
    assert.equal(previous.body.split("It was working on:").length, 2);
    assert.ok(!previous.body.includes("Blackseal ·"));
  }
});

test("a quota error is retried when the limit resets, not on the normal backoff", (t) => {
  const f = fixture(t);
  const p = f.desk.agent("a1");
  const before = Date.now();
  f.wakes.recover(p, {}, { error: "You've hit your usage limit. Resets in 2h 5m", text: "work", at: 1, wake: null });
  const [timer] = f.state.timers;
  const wait = 2 * 3600e3 + 5 * 60e3 + 60e3;
  assert.ok(timer.at >= before + wait && timer.at <= Date.now() + wait, timer.at - before);
  assert.equal(timer.kind, "continue");
  assert.match(f.notes[0].text, /^Usage limit reached\. Continuing automatically in 126 min \(try 1 of 3\)/);
});

test("turning off resumes drops waiting retries, and cancelling one agent leaves the others", async (t) => {
  const f = fixture(t, { agents: ["a1", "a2"] });
  const limit = { error: "You've hit your usage limit. Resets in 2h", text: "work", at: 1, wake: null };
  for (const id of ["a1", "a2"]) f.wakes.recover(f.desk.agent(id), {}, limit);
  f.wakes.recover(f.desk.agent("a1"), {}, { ...limit, error: "Overloaded" });
  f.wakes.schedule({ kind: "remind", toId: "a1", at: Date.now() + 1e6, body: "Resets in 2h" });
  f.wakes.dropResumes("a1");
  assert.deepEqual(f.state.timers.map((x) => [x.toId, f.wakes.forReset(x)]), [["a2", true], ["a1", false], ["a1", false]]);
  f.wakes.setResumes(false);
  assert.equal(f.state.timers.length, 2);
  f.wakes.recover(f.desk.agent("a2"), {}, limit);
  assert.equal(f.state.timers.length, 2);
  assert.match(f.notes.at(-1).text, /Reply here to continue/);
  f.plan.used = 100;
  f.plan.resets = Date.now() - 1;
  const m = f.letter("a2");
  f.wakes.wake(m);
  await tick();
  assert.equal(m.heldUntil, undefined);
  f.plan.used = 0;
  f.wakes.fireTimers();
  await tick();
  assert.equal(f.sent.length, 0);
  f.wakes.release(m.id);
  await tick();
  assert.equal(f.sent.length, 1);
});

test("a stop by the user, a clean turn and a sign-in error schedule nothing", (t) => {
  const f = fixture(t);
  const p = f.desk.agent("a1");
  f.wakes.recover(p, {}, { error: "Overloaded", userStopped: true, at: 1 });
  f.wakes.recover(p, {}, { at: 1 });
  assert.equal(f.state.timers, undefined);
  f.wakes.recover(p, {}, { error: "Not logged in", text: "x", at: 1 });
  assert.equal(f.state.timers, undefined);
  assert.match(f.notes[0].text, /^Not resumed automatically/);
});

test("a due reminder wakes its agent with the reminder text", async (t) => {
  const f = fixture(t);
  f.wakes.schedule({ kind: "remind", toId: "a1", at: Date.now() - 1, body: "Check the build" });
  f.wakes.fireTimers();
  await tick();
  assert.equal(f.state.timers.length, 0);
  assert.match(f.sent[0].message.text, /^\[Blackseal · a reminder you set/);
  assert.match(f.sent[0].message.text, /Check the build/);
});

test("a reminder for a deleted agent is dropped", async (t) => {
  const f = fixture(t);
  f.wakes.schedule({ kind: "remind", toId: "gone", at: Date.now() - 1, body: "x" });
  f.wakes.fireTimers();
  await tick();
  assert.equal(f.sent.length, 0);
  assert.equal(f.state.timers.length, 0);
});

test("automatic dispatch checks plan, spending and pause even when joining, while user requests pass", t => {
  for (let mask = 0; mask < 32; mask++) {
    const f = fixture(t);
    const busy = !!(mask & 1), user = !!(mask & 2);
    if (busy) f.desk.jobs.set("a1", { chat: true });
    f.plan.used = mask & 4 ? 99 : 98;
    f.plan.budget = !!(mask & 8);
    const m = f.letter("a1", { user });
    f.wakes.wake(m);
    f.state.autoWake = !(mask & 16);
    f.wakes.pump();
    const allowed = user || !(mask & 28);
    assert.equal(f.sent.length, Number(allowed), "dispatch " + mask);
    assert.equal(!!m.held, !allowed, "hold " + mask);
    assert.equal(f.state.wakeDays, undefined);
  }
});

test("one agent can keep or skip continuing after a reset, whatever the team setting is", (t) => {
  const f = fixture(t, { agents: ["a1", "a2"] });
  const [a1, a2] = f.state.panes;
  const limit = { error: "You've hit your usage limit. Resets in 2h", text: "work", at: 1, wake: null };
  const waiting = () => (f.state.timers || []).map((x) => x.toId);
  for (const p of [a1, a2]) f.wakes.recover(p, {}, limit);
  f.wakes.setResumes(false, a1);
  assert.deepEqual(waiting(), ["a2"]);
  f.wakes.recover(a1, {}, limit);
  assert.deepEqual(waiting(), ["a2"]);
  assert.match(f.notes.at(-1).text, /off for Agent a1/);
  f.wakes.setResumes(true, a1);
  assert.equal("resumeAfterReset" in a1, false);
  f.wakes.setResumes(false);
  f.wakes.setResumes(true, a1);
  f.wakes.recover(a1, {}, limit);
  f.wakes.recover(a2, {}, limit);
  assert.deepEqual(waiting(), ["a1"]);
  f.wakes.setResumes(false);
  assert.deepEqual(waiting(), ["a1"]);
});

test("inline workers respect plan, budget and shared capacity", t => {
  const { wakes, desk, plan, state } = fixture(t, { limits: { concurrent: 1, plan: 75 } });
  const [agent] = state.panes;
  plan.used = 75;
  assert.throws(() => wakes.checkInline(agent), /Plan/);
  plan.used = 0;
  plan.budget = true;
  assert.throws(() => wakes.checkInline(agent), /budget/);
  plan.budget = false;
  desk.jobs.set("other", { inline: true });
  assert.throws(() => wakes.checkInline(agent), /busy/);
  desk.jobs.clear();
  assert.doesNotThrow(() => wakes.checkInline(agent));
});

test("parallel completions share a single wake only for the same caller turn and chat", async t => {
  const { wakes, letter, sent, desk } = fixture(t, { agents: ["a1", "a2"] });
  const common = { kind: "result", group: "g", chat: "c", from: "A", body: "fix A" };
  const a = letter("a1", common);
  const task = letter("a2", { kind: "task", group: "g", origin: "c", fromId: "a1" });
  desk.jobs.set("a2", { waking: { id: task.id } });
  wakes.wake(a);
  await tick();
  assert.equal(sent.length, 0);
  task.answered = true;
  const b = letter("a1", { ...common, from: "B", body: "fix B" });
  const other = letter("a1", { ...common, group: "elsewhere", body: "unrelated" });
  wakes.wake(b);
  wakes.wake(other);
  await tick();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].message.wake.siblings, [b.id]);
  assert.match(sent[0].message.text, /fix A[\s\S]*fix B/);
  assert.doesNotMatch(sent[0].message.text, /unrelated/);
  assert.equal(sent[1].message.wake.id, other.id);
});

test("one long-running sibling never prevents returning the completed result", async t => {
  const { wakes, letter, sent, desk } = fixture(t, { agents: ["a1", "a2"] });
  const task = letter("a2", { kind: "task", group: "g", origin: "c", fromId: "a1" });
  desk.jobs.set("a2", { waking: { id: task.id } });
  wakes.wake(letter("a1", { kind: "result", group: "g", chat: "c", at: Date.now() - 16000 }));
  await tick();
  assert.equal(sent.length, 1);
});

test("foreground waits respect capacity, caller lifetime and disabled automatic turns", async t => {
  const f = fixture(t, { agents: ["a1", "a2"] });
  const job = { chat: true, session: { record: { id: "origin" }, turn: {} } };
  f.desk.jobs.set("a1", job);
  const task = f.letter("a2", { kind: "task", autoReturn: true, origin: "origin", fromId: "a1" });
  const queued = { id: task.id, queued: true };
  f.wakes.wake(task);
  f.desk.jobs.set("a2", {});
  assert.equal(f.wakes.waitForResult(job, queued), queued);
  f.desk.jobs.delete("a2");
  f.plan.budget = true;
  assert.equal(f.wakes.waitForResult(job, queued), queued);
  f.plan.budget = false;
  const first = f.wakes.waitForResult(job, queued);
  f.wakes.closeRequests(job.session);
  assert.equal(await first, queued);
  const second = f.wakes.waitForResult(job, queued);
  f.wakes.setAutomatic(false);
  assert.equal(await second, queued);
  assert.ok(task.held);
});
