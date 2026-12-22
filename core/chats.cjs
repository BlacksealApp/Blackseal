const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto"),
  { StringDecoder } = require("node:string_decoder");
const chat = require("./chat.cjs"),
  history = require("./history.cjs"),
  replay = require("./replay.cjs"),
  agents = require("./agents.cjs"),
  background = require("./jobs.cjs"),
  wakeText = require("./wake-text.cjs"),
  workspace = require("./workspace.cjs"),
  Transcript = require("../ui/js/transcript.js");

const IDLE_MS = 15 * 60 * 1000;
const CHATS_KEPT = 200;
const LIVE_KEPT = 16;
const ADOPT_TRIES = 6;
const TITLE_BYTES = 512 * 1024;
const FOLLOW_MS = 1000;
const FOLLOW_FAILURES = 20;
const FOLLOW_CHUNK = 8 * 1024 * 1024;
const CONTEXT = { keep: 30 * 86400000 };
const scope = require("./scope.cjs");
const SAVED_KINDS = new Set(["text", "think", "tool", "todos", "note", "error", "user", "turn"]);

const newChatId = () => "c" + crypto.randomBytes(5).toString("hex");
const plainTitle = (text) => String(text || "").replace(/\s+/g, " ").trim().slice(0, 80);

module.exports = function chats(desk) {
  const { state, jobs, emit, save, sync } = desk;
  const sessions = new Map(),
    live = new Map(),
    queues = new Map(),
    follows = new Map(),
    planning = new Set();
  state.chats ??= {};
  state.currentChat ??= {};

  const records = (id) => (state.chats[id] ??= []);
  const recordOf = (id, chatId) => records(id).find((c) => c.id === chatId);
  const current = (id) => recordOf(id, state.currentChat[id]);

  function serialize(id, task) {
    const before = queues.get(id) || Promise.resolve();
    const run = before.catch(() => {}).then(task);
    queues.set(id, run);
    run.catch(() => {}).finally(() => queues.get(id) === run && queues.delete(id));
    return run;
  }

  function addRecord(p, fields = {}) {
    const record = {
      id: newChatId(),
      session: null,
      provider: p.provider,
      cwd: workspace.folder(state, p).path,
      model: p.model || "",
      title: "",
      at: Date.now(),
      ...fields,
    };
    const list = records(p.id);
    list.push(record);
    if (list.length > CHATS_KEPT)
      list.splice(0, list.length - CHATS_KEPT).forEach((c) => live.delete(c.id));
    return record;
  }
  function select(p, record) {
    state.currentChat[p.id] = record.id;
    save();
    return record;
  }
  const otherProvider = (p, record) => !!record.session && record.provider !== p.provider;
  const otherFolder = (p, record) =>
    !!record.session && record.cwd !== workspace.folder(state, p).path;

  function headTitle(record) {
    const found = history.locate(record, desk.transcripts);
    if (!found) return "";
    const fd = fs.openSync(found.file, "r");
    try {
      const buf = Buffer.alloc(TITLE_BYTES),
        n = fs.readSync(fd, buf, 0, buf.length, 0);
      const rows = buf
        .toString("utf8", 0, n)
        .split("\n")
        .flatMap((l) => {
          try {
            return [JSON.parse(l)];
          } catch {
            return [];
          }
        });
      const parse = {
        claude: history.parseClaude,
        codex: history.parseCodex,
        antigravity: history.parseAntigravity,
      }[record.provider];
      const { title, messages } = parse(rows);
      const first = messages.find((m) => m.speaker === "user")?.text || "";
      return plainTitle(wakeText.goal(wakeText.parse(first)?.body) || title || first);
    } catch {
      return "";
    } finally {
      fs.closeSync(fd);
    }
  }
  const describe = (p, c) => {
    if (!c.title && c.session) c.title = headTitle(c) || "Untitled conversation";
    return {
      id: c.id,
      title: c.title || "New conversation",
      at: c.at,
      provider: c.provider,
      cwd: c.cwd,
      started: !!c.session,
      current: state.currentChat[p.id] === c.id,
      readOnly: otherProvider(p, c),
    };
  };
  function list(id) {
    const p = desk.agent(id);
    return records(id)
      .map((c) => describe(p, c))
      .sort((a, b) => b.at - a.at);
  }

  function adoptEarlierSession(p) {
    if (records(p.id).length || !desk.launch.chatty(p)) return null;
    const folder = workspace.folder(state, p);
    if (folder.missing) return null;
    const found = replay.find({
      state,
      jobs,
      agent: p.id,
      provider: p.provider,
      cwd: folder.path,
      d: desk.transcripts,
    });
    for (const c of found.slice(0, ADOPT_TRIES)) {
      const record = { session: c.id, provider: c.provider, cwd: c.cwd, at: c.updated };
      const title = headTitle(record);
      if (title) return addRecord(p, { ...record, title });
    }
    return null;
  }

  const presentable = (e) => {
    if (e.kind !== "user") return e;
    const text = scope.strip(e.value.text);
    if (text !== e.value.text) e = { ...e, value: { ...e.value, text } };
    const wake = wakeText.parse(text);
    if (!wake) return e;
    const from = state.panes.find((p) => p.name === wake.fromName)?.id || null;
    return {
      ...e,
      value: { text: wake.body, wake: { kind: wake.kind, label: wake.label, from } },
    };
  };
  function mailCard(m) {
    return { mailId: m.id, title: m.kind === "delivery" ? m.title : "From " + m.from, text: m.body, team: m.kind !== "delivery" };
  }
  function showMail(id, m) {
    const p = desk.agent(id);
    if (!desk.launch.chatty(p)) return;
    const record = sessions.get(id)?.record || current(id) || records(id).at(-1) || adoptEarlierSession(p) || addRecord(p);
    say(id, record, "mail", mailCard(m));
    m.noticeChat = record.id;
  }
  function transcript(record) {
    let t = live.get(record.id);
    if (t) return t;
    const saved = record.session
      ? replay.load(
          { session: record.session, provider: record.provider, cwd: record.cwd, model: record.model },
          desk.transcripts,
        )
      : null;
    const events = (saved?.events || []).map(presentable);
    for (const m of state.mail) {
      if (m.noticeChat !== record.id) continue;
      const i = events.findLastIndex((e) => !e.at || e.at <= m.at);
      events.splice(i + 1, 0, { kind: "mail", value: mailCard(m), at: m.at });
    }
    t = Transcript.fromEvents(events, {
      usage: saved?.usage,
      model: saved?.model,
    });
    live.set(record.id, t);
    return t;
  }
  function forgetQuiet() {
    const open = new Set([...sessions.values()].map((c) => c.record.id));
    for (const f of follows.values()) open.add(f.record.id);
    for (const [id] of live) if (!open.has(id)) live.delete(id);
  }

  function say(agentId, record, kind, value) {
    const at = Date.now(),
      t = transcript(record);
    if (kind === "user") value = { key: crypto.randomUUID(), ...value };
    Transcript.apply(t, kind, value, at);
    record.seq = (record.seq || 0) + 1;
    emit("chat", { agent: agentId, chat: record.id, seq: record.seq, at, kind, value });
    desk.pulse(agentId);
    return value;
  }

  function open(id, chatId) {
    const p = desk.agent(id);
    if (live.size > LIVE_KEPT) forgetQuiet();
    const record =
      recordOf(id, chatId) ||
      current(id) ||
      records(id).at(-1) ||
      adoptEarlierSession(p) ||
      addRecord(p);
    select(p, record);
    const t = transcript(record);
    if (record.provider === "claude" && record.session) followIfBusy(p, record);
    return {
      agent: id,
      chat: describe(p, record),
      seq: record.seq || 0,
      transcript: t,
      plan: planning.has(id),
    };
  }
  function start(id, drafts = []) {
    const p = desk.agent(id);
    const blank = records(id).find((c) => !c.session && !drafts.includes(c.id) && !live.get(c.id)?.items.length && !state.mail.some(m => m.noticeChat === c.id));
    if (blank)
      Object.assign(blank, {
        provider: p.provider,
        cwd: workspace.folder(state, p).path,
        at: Date.now(),
      });
    const record = blank || addRecord(p);
    select(p, record);
    sync();
    return open(id, record.id);
  }
  function rename(id, chatId, title) {
    const record = recordOf(id, chatId);
    if (!record) throw Error("That conversation is gone.");
    record.title = plainTitle(title) || record.title;
    save();
    return list(id);
  }
  function remove(id, chatId) {
    const record = recordOf(id, chatId);
    if (!record) return list(id);
    const c = sessions.get(id);
    if (c?.record === record) {
      if (c.session.busy) throw Error("Stop this conversation before removing it.");
      close(id);
    }
    state.chats[id] = records(id).filter((r) => r !== record);
    live.delete(record.id);
    if (state.currentChat[id] === record.id) delete state.currentChat[id];
    save();
    return list(id);
  }

  const launchKey = (p, fast) =>
    JSON.stringify([
      p.name,
      p.roles || [],
      p.provider,
      p.model,
      p.effort || "",
      p.endpoint || null,
      fast === true,
      state.usagePilot === true,
      p.provider === "claude" && !p.endpoint && state.claudeCodingTools === true,
      p.enabled,
    ]);

  function close(id, hard = false) {
    const c = sessions.get(id);
    if (!c) return;
    desk.wakes.closeRequests(c);
    sessions.delete(id);
    clearTimeout(c.idle);
    c.userStopped = true;
    if (hard) c.session.kill();
    else c.session.close();
    c.run.cleanup();
    if (jobs.get(id)?.session === c) jobs.delete(id);
    if (c.session.busy) say(id, c.record, "done", { stopped: true });
    forgetQuiet();
  }

  function recorder(record) {
    let buffer = [],
      texts = new Map(),
      startedAt = null;
    const takeTexts = () => {
      for (const [id, text] of texts) buffer.push({ kind: "text", value: { id, text }, at: Date.now() });
      texts = new Map();
    };
    const flush = () => {
      if (!record.session || !/^[\w-]{8,64}$/.test(record.session) || !buffer.length) return;
      fs.mkdirSync(desk.transcripts.antigravity, { recursive: true, mode: 0o700 });
      fs.appendFileSync(
        path.join(desk.transcripts.antigravity, record.session + ".jsonl"),
        buffer.map((e) => JSON.stringify(e) + "\n").join(""),
        { mode: 0o600 },
      );
      buffer = [];
    };
    return {
      user(text) {
        startedAt = Date.now();
        buffer.push({ kind: "user", value: { text }, at: startedAt });
      },
      event(kind, value) {
        if (kind === "text")
          texts.set(value.id, value.text ?? (texts.get(value.id) || "") + (value.delta || ""));
        if (kind === "tool" && value.status !== "running") {
          takeTexts();
          buffer.push({ kind, value, at: Date.now() });
        }
        if (kind !== "done") return;
        takeTexts();
        buffer.push({
          kind: "turn",
          value: { ms: startedAt ? Date.now() - startedAt : null },
          at: Date.now(),
        });
        flush();
      },
    };
  }

  function own(p, record, session) {
    record.session = session;
    record.provider = p.provider;
    record.at = Date.now();
    state.sessions ??= {};
    state.sessions[session] = {
      agent: p.name,
      agentId: p.id,
      provider: p.provider,
      cwd: record.cwd,
    };
    state.lastSessionById ??= {};
    state.lastSessionById[p.id] = { id: session, provider: p.provider, cwd: record.cwd };
    save();
    sync();
  }
  function ownTerminalSession(p, session, cwd) {
    const known = records(p.id).find((c) => c.session === session);
    if (known) {
      live.delete(known.id);
      known.at = Date.now();
      if (state.currentChat[p.id] !== known.id) select(p, known);
      return;
    }
    const record = addRecord(p, { cwd });
    own(p, record, session);
    select(p, record);
  }

  const contextOf = (record) =>
    Math.max(record.context || 0, (record.session && state.agyContext?.[record.session]?.tokens) || 0);
  const handoffPercent = () => state.handoffPercent ?? 75;
  const sizeLimit = (record) => {
    if (state.handoffTokens && !state.handoffPercent) return state.handoffTokens;
    const size = Math.round((record?.contextWindow || 200000) * handoffPercent() / 100);
    if (record?.provider !== "claude" || state.handoffPercent) return size;
    return Math.min(size, record.contextWindow >= 1000000 ? 400000 : 150000);
  };
  function noteContext(session, tokens) {
    if (!session || !tokens) return;
    state.agyContext ??= {};
    state.agyContext[session] = { ...state.agyContext[session], tokens, at: Date.now() };
    for (const [k, v] of Object.entries(state.agyContext))
      if (v.at < Date.now() - CONTEXT.keep) delete state.agyContext[k];
  }
  function warnAboutSize(id, p, record) {
    const size = contextOf(record),
      seen = state.agyContext?.[record.session];
    if (size < sizeLimit(record) || record.warned || seen?.warned) return;
    record.warned = true;
    say(
      id,
      record,
      "note",
      "This conversation is " +
        Math.round(size / 1000) +
        "K tokens, and every message reloads it. Ask " +
        p.name +
        " to hand off, or start a new conversation.",
    );
  }
  function freshFor(p, record, message) {
    const { body, kind } = message.wake;
    const next = addRecord(p, { title: plainTitle(wakeText.goal(body)), fromHandoff: kind === "handoff" });
    if (record.delegatedTask) {
      next.delegatedTask = record.delegatedTask;
      next.manualReturn = record.manualReturn;
    }
    if (current(p.id) === record) select(p, next);
    return next;
  }
  function rollOver(p, record, message) {
    if (message.wake?.autoReturn) {
      const next = addRecord(p, { title: plainTitle(message.wake.body), delegatedTask: message.wake.id });
      return { record: next, message };
    }
    if (message.wake?.kind === "handoff") return { record: freshFor(p, record, message), message };
    const size = contextOf(record);
    if (
      !message.wake ||
      message.wake.user ||
      message.wake.kind === "wrapup" ||
      size < sizeLimit(record) ||
      (p.provider !== "antigravity" && !record.asked)
    )
      return { record, message };
    return {
      record: freshFor(p, record, message),
      message: {
        ...message,
        text:
          "[Blackseal · new conversation. Your previous one (id " +
          record.session +
          ") had grown to " +
          Math.round(size / 1000) +
          "K tokens, too costly to reload for every message. Search it with the conversations tool if you need something from it.]\n\n" +
          message.text,
      },
    };
  }

  function handoff(id, args) {
    const c = sessions.get(id);
    if (!c?.session.busy) throw Error("Only a chat that is replying can hand off.");
    const { record } = c;
    if (record.fromHandoff && !record.turns && !record.asked)
      throw Error("This conversation just started from a handoff. Do some of the work first.");
    const part = (key, title, required) => {
      const value = typeof args[key] === "string" ? args[key].trim() : "";
      if (required && !value) throw Error("A handoff needs a goal and a next step.");
      if (value.length > 4000) throw Error("Keep each part of the handoff under 4,000 characters.");
      return value ? title + ":\n" + value : "";
    };
    record.handoff = [
      part("goal", "Goal", true),
      part("decisions", "Decisions", false),
      part("done", "Done", false),
      part("paths", "Changed paths", false),
      part("checks", "Checks", false),
      part("next", "Next", true),
    ]
      .filter(Boolean)
      .join("\n\n");
    save();
    return "Handoff saved. End your turn now. Blackseal continues in a new conversation.";
  }
  function askHandoff(id) {
    const p = desk.agent(id);
    if (jobs.has(id)) throw Error(p.name + " is busy. Try again when the reply is done.");
    const record = current(id);
    if (!record?.session) throw Error("Nothing to hand off yet.");
    const t = transcript(record);
    if (t.busy || t.asks.length || t.items.some(i => i.kind === "tool" && i.status === "running"))
      throw Error("Finish the active tool or approval first.");
    desk.wakes.toSelf(id, "wrapup", "The user wants to continue this work in a new conversation.", { user: true });
  }
  function owed(id) {
    return state.mail
      .filter((m) => m.toId === id && m.kind === "task" && !m.answered && !m.user)
      .slice(0, 5)
      .map((m) => "- " + m.from + ", reply_to " + m.id);
  }
  function afterTurn(p, record, ended, wake) {
    const id = p.id,
      body = record.handoff;
    delete record.handoff;
    if (ended !== "done") return;
    record.turns = (record.turns || 0) + 1;
    const extra = { user: !wake, depth: wake?.depth || 0, chat: record.id };
    if (body) {
      const tasks = owed(id);
      say(id, record, "note", "Handing off to a new conversation.");
      desk.wakes.toSelf(
        id,
        "handoff",
        body +
          (tasks.length ? "\n\nResults you still owe:\n" + tasks.join("\n") : "") +
          (record.session ? "\n\nEarlier conversation id: " + record.session : ""),
        extra,
      );
    } else if (record.delegatedTask && state.mail.some(m => m.id === record.delegatedTask && m.answered)) {
      return;
    } else if (wake && !record.asked && contextOf(record) >= sizeLimit(record)) {
      record.asked = true;
      desk.wakes.toSelf(
        id,
        "wrapup",
        "This conversation is " + Math.round(contextOf(record) / 1000) + "K tokens.",
        { depth: extra.depth, chat: record.id },
      );
    } else warnAboutSize(id, p, record);
  }

  function askDuringTurn(p, record, c) {
    if (p.provider !== "claude" || !c.turn || c.userStopped || record.asked || record.handoff || record.delegatedTask ||
        contextOf(record) < sizeLimit(record)) return;
    record.asked = true;
    desk.wakes.toSelf(
      p.id,
      "wrapup",
      "This conversation is " + Math.round(contextOf(record) / 1000) +
        "K tokens. Finish and save the step you are on first. If you are about to finish everything, ignore this.",
      { depth: jobs.get(p.id)?.waking?.depth || 0, chat: record.id },
    );
  }

  async function openSession(p, record, fast, first) {
    const run = await desk.launch.prepare(p, record.cwd);
    const c = { run, record, launchKey: launchKey(p, fast), key: run.key, cwd: record.cwd, env: run.env, sent: [] };
    const log = p.provider === "antigravity" ? recorder(record) : null;
    try {
      desk.agent(p.id);
      if (!recordOf(p.id, record.id)) throw Error("That conversation is gone. Start a new one.");
      const job = jobs.get(p.id);
      if (job?.advisor) throw Error(p.name + " is giving a second opinion. Try again in a moment.");
      if (job) throw Error("End " + p.name + "'s terminal session to chat.");
      c.session = chat.open({
        provider: p.provider,
        exe: run.exe,
        args: run.args,
        cwd: record.cwd,
        env: run.env,
        session: record.session,
        title: desk.launch.title(p, first),
        model: desk.launch.effectiveModel(p),
        effort: p.effort,
        fast,
        notify: (kind, value) => {
          if (sessions.get(p.id) === c) heard(p, c, log, kind, value);
        },
        exit() {
          if (sessions.get(p.id) !== c) return;
          desk.wakes.closeRequests(c);
          sessions.delete(p.id);
          clearTimeout(c.idle);
          run.cleanup();
          if (jobs.get(p.id)?.session === c) jobs.delete(p.id);
          sync();
        },
      });
    } catch (error) {
      run.cleanup();
      throw error;
    }
    c.log = log;
    Object.defineProperty(c, "conversation", { get: () => record.session });
    sessions.set(p.id, c);
    if (planning.has(p.id)) c.session.setPlan?.(true);
    return c;
  }

  function heard(p, c, log, kind, value) {
    const { record } = c,
      id = p.id;
    log?.event(kind, value);
    if (kind === "receipt") return desk.wakes.acknowledge(c, value);
    if (kind === "session") return own(p, record, value);
    if (kind === "turn") {
      c.userStopped = false;
      c.turn = { at: Date.now(), wake: null, steered: [], error: null, text: c.lastText || "" };
      return void say(id, record, "start", {});
    }
    if (kind === "usage" || kind === "tool") desk.usage.tasks?.record(c, kind, value);
    if (kind === "tool" && value.status === "running") askDuringTurn(p, record, c);
    if (kind === "note" && value === "Context compacted") c.turn?.excerpts?.clear();
    if (kind === "limits") return desk.usage.claudeLimits(value);
    if (kind === "landed") return landed(id, c, value.text);
    if (kind === "error" && c.turn) c.turn.error = String(value);
    if (kind === "usage") {
      if (p.provider === "antigravity") {
        if (!value.repeat || value.fresh > 0) desk.usage.recordGemini(value);
        noteContext(record.session, value.input);
      }
      if (value.used > 0) {
        record.context = value.used;
        record.contextWindow = value.window > 0 ? value.window : null;
      } else if (p.provider === "claude" && value.window > 0) record.contextWindow = value.window;
      desk.usage.spend(p, value);
      desk.wakes.spend(id, value);
      return void say(id, record, "usage", {
        used: value.used,
        window: value.window,
        cost: value.cost,
      });
    }
    if (kind === "done") return finished(p, c, value);
    if (kind === "ask")
      emit("arrived", {
        id: value.id,
        kind: "permission",
        agent: id,
        from: p.name,
        title: "Wants to use " + value.tool,
      });
    say(id, record, kind, value);
  }
  function landed(id, c, text) {
    const n = c.sent.findIndex((m) => m.text === text || text.endsWith(m.text));
    const at = n >= 0 ? n : 0,
      hit = c.sent[at];
    if (!hit) return;
    c.sent.splice(at, 1);
    if (c.turn && hit.task) c.turn.task = hit.task;
    if (hit.wake) desk.wakes.landed(hit.wake);
    for (const other of hit.siblings || []) desk.wakes.landed(other);
    say(id, c.record, "landed", { key: hit.key });
  }
  function giveBack(id, c, stoppedByUser) {
    const missed = c.sent.splice(0);
    if (!missed.length) return;
    say(id, c.record, "returned", { keys: missed.map((m) => m.key) });
    for (const m of missed)
      if (m.wake) {
        desk.wakes.missed(m.wake, stoppedByUser);
        for (const other of m.siblings || []) desk.wakes.missed(other, stoppedByUser);
      }
      else emit("draft", { agent: id, chat: c.record.id, text: m.text, client: m.client || null });
  }
  function returnWork(p, c, turn, reply, items) {
    const { record } = c;
    if (!record.delegatedTask || record.manualReturn || !turn?.wake || !reply?.text?.trim()) return;
    const source = state.mail.find(m => m.id === turn.wake);
    if (!source || (source.kind !== "handoff" && source.id !== record.delegatedTask &&
        (source.chat !== record.id || !["result", "answer", "continue"].includes(source.kind)))) return;
    const task = state.mail.find(m => m.id === record.delegatedTask && m.toId === p.id && m.kind === "task");
    if (!task?.autoReturn || task.answered || !task.agentRead) return;
    const target = agents.find(state, task.fromId);
    if (!target) return;
    for (const m of state.mail) {
      if (m.origin !== record.id) continue;
      if (m.kind === "question" && !m.answer) return;
      if (m.kind === "task" && (!m.answered || m.resultIds?.some(id => state.mail.some(r => r.id === id && !r.agentRead)))) return;
    }
    const evidence = require("./test-summary.cjs").report(items);
    const answer = [reply.text.trim(), evidence].filter(Boolean).join("\n");
    require("./team.cjs").team({
      state, jobs, sender: p.id, changed: save,
      args: { action: "send", to: target.name, reply_to: task.id,
        message: answer.length <= 12000 ? answer : answer.slice(0, 11800) + "\n[Truncated. See conversation " + record.session + ".]" },
      wake: desk.wakes.wake,
      notice: msg => showMail(msg.toId, msg),
    });
  }
  function finished(p, c, value) {
    desk.wakes.closeRequests(c);
    const id = p.id,
      { record } = c,
      stoppedByUser = !!c.userStopped;
    record.at = Date.now();
    const job = jobs.get(id);
    const wake = job?.session === c ? job.waking : null;
    const canReturn = !stoppedByUser && !value?.error && !value?.stopped && !c.turn?.error && !c.sent.length && !record.handoff;
    if (canReturn && record.delegatedTask) {
      const items = transcript(record).items;
      const last = items.findLast(it => ["text", "user", "tool"].includes(it.kind));
      if (last?.kind === "text") returnWork(p, c, c.turn, last, items);
    }
    if (job?.session === c) jobs.delete(id);
    giveBack(id, c, stoppedByUser);
    say(id, record, "done", value);
    const t = transcript(record);
    p.last = {
      at: Date.now(),
      ended: value?.error || c.turn?.error ? "error" : value?.stopped ? "stopped" : "done",
    };
    if (p.provider === "antigravity") desk.usage.refreshGemini(true);
    if (p.endpoint?.kind === "openrouter") desk.usage.openrouter(true).catch(() => {});
    if (wake) desk.wakes.finished(id, wake);
    afterTurn(p, record, p.last.ended, wake);
    const turn = c.turn;
    c.turn = null;
    if (turn) desk.wakes.recover(p, record, { ...turn, error: value?.error || turn.error, stopped: value?.stopped, userStopped: stoppedByUser });
    desk.stopAdvisorsOf(id);
    clearTimeout(c.idle);
    c.idle = setTimeout(() => close(id), IDLE_MS);
    c.idle.unref?.();
    const reply = t.items.findLast((it) => it.kind === "text");
    emit("finished", {
      agent: id,
      chat: record.id,
      name: p.name,
      ended: p.last.ended,
      automatic: !!wake,
      text: reply ? plainTitle(reply.text).slice(0, 160) : "",
    });
    save();
    sync();
    desk.wakes.pump();
  }

  const backgroundOwner = (session) =>
    background.owner(desk.env.binary("claude"), session, desk.env.cli());
  function heldInBackground(session) {
    const dir = path.join(desk.transcripts.claude, "jobs");
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return false;
    }
    return names.some((n) => {
      try {
        return fs.readFileSync(path.join(dir, n, "state.json"), "utf8").includes(session);
      } catch {
        return false;
      }
    });
  }
  function stopFollow(id) {
    const f = follows.get(id);
    if (!f) return null;
    follows.delete(id);
    clearInterval(f.timer);
    if (jobs.get(id)?.follow === f) jobs.delete(id);
    return f;
  }
  function follow(p, record, owner, queued = null) {
    const id = p.id;
    stopFollow(id);
    const where = owner.cwd || record.cwd;
    const file = path.join(
      desk.transcripts.claude,
      "projects",
      history.slug(where),
      record.session + ".jsonl",
    );
    const decoder = new StringDecoder("utf8");
    let offset = 0,
      rest = "";
    try {
      offset = fs.statSync(file).size;
    } catch {}
    const feeder = replay.claudeFeeder({
      cwd: where,
      model: p.model,
      emit: (kind, value) => SAVED_KINDS.has(kind) && say(id, record, kind, value),
      user: (text) => {
        const e = presentable({ kind: "user", value: { text } });
        say(id, record, "user", e.value);
      },
    });
    function read() {
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch {
        return;
      }
      if (size <= offset) return;
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(Math.min(size - offset, FOLLOW_CHUNK));
        const n = fs.readSync(fd, buf, 0, buf.length, offset);
        offset += n;
        const lines = (rest + decoder.write(buf.subarray(0, n))).split("\n");
        rest = lines.pop();
        for (const line of lines)
          try {
            feeder.feed(JSON.parse(line));
          } catch {}
      } finally {
        fs.closeSync(fd);
      }
    }
    const f = { owner, record, queued: queued ? [queued] : [], checking: false, failures: 0 };
    follows.set(id, f);
    jobs.set(id, {
      cwd: record.cwd,
      provider: p.provider,
      chat: true,
      follow: f,
      term: { kill: () => interruptFollow(id) },
    });
    if (!transcript(record).busy) say(id, record, "start", {});
    f.timer = setInterval(async () => {
      if (follows.get(id) !== f || f.checking) return;
      f.checking = true;
      try {
        read();
        const now = await backgroundOwner(record.session);
        if (follows.get(id) !== f) return;
        if (now === undefined && ++f.failures < FOLLOW_FAILURES) return;
        if (now) f.failures = 0;
        if (now?.busy) return;
        read();
        stopFollow(id);
        say(id, record, "done", {});
        sync();
        for (const message of f.queued) await send(id, { ...message, chat: record.id });
      } catch (e) {
        say(id, record, "error", String(e.message || e));
      } finally {
        f.checking = false;
      }
    }, FOLLOW_MS);
    sync();
  }
  async function interruptFollow(id) {
    const f = stopFollow(id);
    if (!f) return;
    await background.stop(desk.env.binary("claude"), f.owner.id, desk.env.cli());
    say(id, f.record, "done", { stopped: true });
    sync();
  }
  function followIfBusy(p, record) {
    if (follows.has(p.id) || jobs.has(p.id) || !heldInBackground(record.session)) return;
    serialize(p.id, async () => {
      if (follows.has(p.id) || jobs.has(p.id)) return;
      const owner = await backgroundOwner(record.session);
      if (owner?.busy && !jobs.has(p.id)) follow(p, record, owner);
    }).catch(() => {});
  }

  function target(p, message) {
    const c = sessions.get(p.id);
    if (c?.session.busy) {
      if (message.chat && message.chat !== c.record.id)
        throw Error("Another conversation with " + p.name + " is replying. Stop it or wait.");
      return c.record;
    }
    const asked = message.chat ? recordOf(p.id, message.chat) : null;
    if (message.chat && !asked) throw Error("That conversation is gone. Start a new one.");
    const record = asked || current(p.id) || records(p.id).at(-1) || adoptEarlierSession(p);
    if (!record) return select(p, addRecord(p));
    if (asked && otherProvider(p, record))
      throw Error("This conversation used another provider. Start a new one to continue.");
    if (asked) return record;
    return otherProvider(p, record) || otherFolder(p, record) ? select(p, addRecord(p)) : record;
  }

  async function deliver(id, message) {
    const p = desk.agent(id);
    if (!desk.launch.chatty(p)) throw Error(p.name + " runs in a terminal, so it can't chat.");
    const job = jobs.get(id);
    if (job?.advisor) throw Error(p.name + " is giving a second opinion. Try again in a moment.");
    const following = follows.get(id);
    if (following) {
      if (message.chat && message.chat !== following.record.id)
        throw Error("Another conversation with " + p.name + " is replying. Stop it or wait.");
      following.queued.push(message);
      return { following: true, chat: following.record.id };
    }
    if (job && !job.chat) throw Error("End " + p.name + "'s terminal session to chat.");

    if (message.wake?.autoReturn && sessions.get(id)?.session.busy)
      throw Error("Waiting for the current task to finish.");
    const before = target(p, message);
    if (sessions.get(id)?.session.busy) return post(p, before, message);
    const selected = state.currentChat[id];
    const rolled = rollOver(p, before, message);
    try {
      const result = await post(p, rolled.record, rolled.message);
      if (rolled.record !== before && !message.wake?.autoReturn) {
        for (const m of [...state.mail, ...(state.timers || [])]) {
          if (m.origin === before.id && m.fromId === id) m.origin = rolled.record.id;
          if (m.chat === before.id && m.toId === id && !m.agentRead) m.chat = rolled.record.id;
        }
        save();
        emit("continued", { agent: id, from: before.id, to: rolled.record.id });
      }
      return result;
    } catch (error) {
      if (rolled.record !== before) {
        state.chats[id] = records(id).filter((r) => r !== rolled.record);
        state.currentChat[id] = selected;
        save();
        sync();
      }
      throw error;
    }
  }
  async function post(p, record, message) {
    const id = p.id,
      job = jobs.get(id);
    let c = sessions.get(id);
    const fast = message.fast === true;
    if (c && !c.session.busy && (c.record !== record || c.launchKey !== launchKey(p, fast))) {
      close(id);
      c = null;
    }
    if (!c && !record.session)
      Object.assign(record, { provider: p.provider, cwd: workspace.workingDirectory(state, p) });
    if (!workspace.isFolder(record.cwd))
      throw Error("This conversation's folder is missing: " + record.cwd);
    if (!c?.session.busy && p.provider === "claude" && record.session && heldInBackground(record.session)) {
      const owner = await backgroundOwner(record.session);
      if (owner && c) {
        close(id);
        c = null;
      }
      if (owner?.busy) {
        follow(p, record, owner, message);
        return { following: true, chat: record.id };
      }
      if (owner) await background.stop(desk.env.binary("claude"), owner.id, desk.env.cli());
    }
    if (!c) {
      await desk.launch.ensureModelServer(p);
      c = await openSession(p, record, fast, message.wake?.body || message.shown || message.text);
    }
    clearTimeout(c.idle);
    if (!c.session.busy) c.lastText = message.text;
    record.title ||= plainTitle(message.wake?.body || message.shown || message.text);
    record.model = p.model || "";
    record.at = Date.now();

    const mode = scope.select(state.usagePilot, message.mode || message.wake?.mode);
    const text = scope.prompt(mode) + message.text;
    const result = c.session.send({ text, images: message.images });
    const task = desk.usage.tasks?.begin(state, id, message.wake?.usageId || crypto.randomUUID(), !!message.wake, message.wake?.parentId);
    if (mode && task) task.mode = mode;
    if (c.turn && !result.steered) c.turn.task = task;
    if (record.delegatedTask && (!message.wake || result.steered && !["answer", "result"].includes(message.wake.kind)))
      record.manualReturn = true;
    c.log?.user(message.text);
    const entry = say(id, record, "user", {
      taskId: task?.id,
      text: message.wake?.body ?? message.shown ?? message.text,
      pending: true,
      steered: result.steered,
      ...(message.files?.length ? { files: message.files } : {}),
      ...(message.wake
        ? { wake: { kind: message.wake.kind, label: message.wake.label, from: message.wake.from } }
        : {}),
    });
    c.sent.push({ task, key: entry.key, text, wake: message.wake?.id, siblings: message.wake?.siblings, client: message.client });
    if (!jobs.has(id))
      jobs.set(id, {
        key: c.key,
        cwd: record.cwd,
        provider: p.provider,
        chat: true,
        env: c.env,
        session: c,
        term: { kill: () => c.session.interrupt() },
      });
    if (message.wake) desk.wakes.claimed(id, message.wake.id, result.steered, c.turn);
    for (const other of message.wake?.siblings || []) desk.wakes.claimed(id, other, true, c.turn);
    save();
    sync();
    return { ...result, chat: record.id };
  }
  const send = (id, message) => serialize(id, () => deliver(id, message));

  function stop(id) {
    const c = sessions.get(id);
    if (c) c.userStopped = true;
    const job = jobs.get(id);
    if (job?.chat) job.term.kill();
  }
  function setPlan(id, on) {
    const p = desk.agent(id);
    if (on && p.provider === "antigravity")
      throw Error("Gemini agents can't plan first yet. Ask for a plan in your message instead.");
    if (on) planning.add(id);
    else planning.delete(id);
    sessions.get(id)?.session.setPlan?.(on);
    sync();
    return { plan: on };
  }
  function forget(id) {
    stopFollow(id);
    close(id, true);
    planning.delete(id);
    for (const c of records(id)) live.delete(c.id);
    delete state.chats[id];
    delete state.currentChat[id];
  }

  function migrateThreads() {
    if (state.chatsMigrated) return;
    for (const [key, ids] of Object.entries(state.threads || {})) {
      let parts;
      try {
        parts = JSON.parse(key);
      } catch {
        continue;
      }
      const [agentId, cwd, provider, model] = parts;
      const p = agents.find(state, agentId);
      if (!p) continue;
      for (const session of ids || []) adoptSession(p, { session, cwd, provider, model });
    }
    for (const [session, s] of Object.entries(state.sessions || {})) {
      const p = agents.find(state, s.agentId);
      if (p && s.provider === "antigravity")
        adoptSession(p, { session, cwd: s.cwd || workspace.folder(state, p).path, provider: s.provider });
    }
    for (const p of state.panes) {
      records(p.id).sort((a, b) => a.at - b.at);
      const last = state.lastSessionById?.[p.id]?.id,
        record = records(p.id).find((c) => c.session === last) || records(p.id).at(-1);
      if (record) state.currentChat[p.id] = record.id;
    }
    delete state.threads;
    state.chatsMigrated = true;
    save();
  }
  function adoptSession(p, { session, cwd, provider, model = "" }) {
    if (typeof session !== "string" || records(p.id).some((c) => c.session === session)) return;
    const found = history.locate({ session, provider, cwd }, desk.transcripts);
    if (found) addRecord(p, { session, provider, cwd, model, at: found.updated });
  }

  return {
    sessions,
    follows,
    planning,
    handoff,
    askHandoff,
    sizeLimit,
    handoffPercent,
    list,
    open,
    start,
    rename,
    remove,
    send,
    stop,
    close,
    forget,
    setPlan,
    leave: (id) => delete state.currentChat[id],
    own: ownTerminalSession,
    stopFollow,
    migrate: migrateThreads,
    showMail,
    note: (id, text) => {
      const record = current(id);
      if (record) say(id, record, "note", text);
    },
    status: (id, text) => {
      const record = sessions.get(id)?.record;
      if (record) say(id, record, "status", text);
    },
    answer(id, askId, allow, kept) {
      sessions.get(id)?.session.answer(askId, allow, kept);
    },
    transcriptOf: (id) => {
      const record = sessions.get(id)?.record || follows.get(id)?.record || current(id);
      return record ? live.get(record.id) || null : null;
    },
    closeAll(hard) {
      for (const id of [...follows.keys()]) stopFollow(id);
      for (const id of [...sessions.keys()]) close(id, hard);
    },
  };
};
