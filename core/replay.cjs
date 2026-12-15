// Rebuilds an agent's earlier CLI session for the chat desk: every message, thinking
// block, tool call, checklist update and turn duration, with timestamps, in the same
// event shape the live chat uses (core/chat.cjs). Works for sessions started in the
// terminal as well as in chat, so opening an agent's chat brings back its work.
const fs = require("node:fs");
const history = require("./history.cjs");
const { claudeParser, codexItem } = require("./chat.cjs");

const MAX_TURNS = 40;
const MAX_BYTES = 3 * 1024 * 1024;
const at = (t) => {
  const n = typeof t === "number" ? t : Date.parse(t);
  return Number.isFinite(n) ? n : null;
};

function userText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  if (content.some((b) => b.type === "tool_result")) return "";
  return content
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}
const interrupted = (t) => /^\[Request interrupted by user/.test(t);

// Wraps a turn: user message, work, and a closing "worked for" line.
function recorder() {
  const out = [];
  let turn = null,
    last = null;
  return {
    out,
    push(kind, value, when) {
      if (when != null) last = when;
      out.push({ kind, value, at: when ?? last });
    },
    user(text, when) {
      this.close();
      turn = when;
      this.push("user", { text }, when);
    },
    close(ms) {
      if (turn == null) return;
      const span = ms ?? (last != null ? last - turn : null);
      out.push({ kind: "turn", value: { ms: span }, at: last ?? turn });
      turn = null;
    },
    get last() {
      return last;
    },
  };
}

// Keep the last MAX_TURNS turns and stay under a size the window can render quickly.
function trim(events) {
  let starts = events
    .map((e, n) => (e.kind === "user" ? n : -1))
    .filter((n) => n >= 0);
  let from = starts.length > MAX_TURNS ? starts[starts.length - MAX_TURNS] : 0;
  let size = 0;
  for (let n = events.length - 1; n >= from; n--) {
    size += JSON.stringify(events[n]).length;
    if (size > MAX_BYTES) {
      from = starts.find((s) => s > n) ?? n + 1;
      break;
    }
  }
  const kept = events.slice(from);
  if (from > 0)
    kept.unshift({
      kind: "note",
      value: "Earlier messages in this session aren't shown",
      at: kept[0]?.at ?? null,
    });
  return kept;
}

// Reads Claude transcript records one at a time, emitting chat events as it goes. Used
// for whole sessions (claudeEvents) and to follow one live while another process runs it.
function claudeFeeder({ cwd, model, emit, user }) {
  let when = null,
    prev = null,
    usage = null,
    seenModel = null;
  const parse = claudeParser({
    cwd,
    model,
    emit(kind, value) {
      if (kind === "usage") return void (usage = { ...usage, ...value });
      if (kind === "model") return void (seenModel = value);
      if (!["text", "think", "tool", "todos", "note"].includes(kind)) return;
      if (kind === "think" && value.done && value.ms == null && prev != null)
        value.ms = Math.max(0, when - prev);
      emit(kind, value, when);
    },
  });
  return {
    feed(d) {
      if (!d || typeof d !== "object") return;
      if (d.isSidechain || d.isMeta || d.isCompactSummary) return;
      const t = at(d.timestamp);
      prev = when ?? t;
      when = t ?? when;
      if (d.type === "system" && d.subtype === "compact_boundary")
        return void parse(d);
      if (d.type === "assistant") {
        if (d.message?.model && d.message.model !== "<synthetic>")
          seenModel = d.message.model;
        return void parse(d);
      }
      if (d.type !== "user") return;
      const text = userText(d.message?.content);
      if (text) {
        if (interrupted(text)) emit("note", "Interrupted", when);
        else if (!history.NOISE.test(text)) {
          const clean = history.clean(text);
          if (clean) user(clean, when);
        }
        return;
      }
      // Tool results: the transcript names the structured patch differently.
      parse({ ...d, tool_use_result: d.toolUseResult });
    },
    get usage() {
      return usage;
    },
    get model() {
      return seenModel;
    },
  };
}

function claudeEvents(records, { cwd, model } = {}) {
  const r = recorder();
  const feeder = claudeFeeder({
    cwd,
    model,
    emit: (kind, value, when) => r.push(kind, value, when),
    user: (text, when) => r.user(text, when),
  });
  for (const d of records) feeder.feed(d);
  r.close();
  return { events: trim(r.out), usage: feeder.usage, model: feeder.model };
}

// Codex rollouts record each finished item; map them to app-server items.
function codexAction(a) {
  const type =
    a.type === "list_files"
      ? "listFiles"
      : ["read", "search"].includes(a.type)
        ? a.type
        : "unknown";
  return { type, path: a.path || a.name, command: a.cmd };
}
function codexFromRollout(it) {
  switch (it.type) {
    case "AgentMessage":
      return {
        type: "agentMessage",
        id: it.id,
        text: (it.content || []).map((c) => c.text || "").join(""),
      };
    case "Reasoning":
      return {
        type: "reasoning",
        id: it.id,
        summary: it.summary_text || [],
        content: it.raw_content || [],
      };
    case "CommandExecution": {
      const cmd = Array.isArray(it.command)
        ? it.command.length === 3 && /sh$/.test(it.command[0])
          ? it.command[2]
          : it.command.join(" ")
        : String(it.command || "");
      return {
        type: "commandExecution",
        id: it.id,
        command: cmd,
        commandActions: (it.parsed_cmd || []).map(codexAction),
        aggregatedOutput: it.aggregated_output || "",
        exitCode: it.exit_code ?? null,
        status: it.status,
      };
    }
    case "FileChange":
      return {
        type: "fileChange",
        id: it.id,
        status: it.status,
        changes: Object.entries(it.changes || {}).map(([path, c]) => ({
          path,
          kind: { type: c.type },
          diff:
            c.unified_diff ||
            String(c.content || "")
              .replace(/\n$/, "")
              .split("\n")
              .map((l) => (c.type === "delete" ? "-" : "+") + l)
              .join("\n"),
        })),
      };
    case "McpToolCall":
      return {
        type: "mcpToolCall",
        id: it.id,
        server: it.server,
        tool: it.tool,
        arguments: it.arguments,
        status: it.status,
        result: it.result,
        error: it.error,
      };
    case "WebSearch":
      return { type: "webSearch", id: it.id, query: it.query };
    case "ContextCompaction":
      return { type: "contextCompaction", id: it.id };
  }
  return null;
}

function codexEvents(records, { cwd } = {}) {
  const r = recorder();
  let when = null,
    prev = null,
    usage = null,
    model = null,
    items = 0;
  const ctx = {
    cwd,
    started: new Map(),
    emit(kind, value) {
      if (!["text", "think", "tool", "note"].includes(kind)) return;
      if (kind === "think" && value.done && prev != null)
        value.ms = Math.max(0, when - prev);
      r.push(kind, value, when);
    },
  };
  for (const d of records) {
    const p = d.payload || {};
    const t = at(d.timestamp);
    if (d.type === "event_msg" && p.type === "item_completed") {
      prev = when ?? t;
      when = t ?? when;
      const it = p.item || {};
      items++;
      if (it.type === "UserMessage") {
        const text = history.clean(
          (it.content || [])
            .filter((c) => c.type === "text")
            .map((c) => c.text)
            .join("\n"),
        );
        if (
          text &&
          !history.NOISE.test(text) &&
          !text.startsWith("# AGENTS.md")
        )
          r.user(text, when);
        continue;
      }
      const item = codexFromRollout(it);
      if (item) codexItem(item, "completed", ctx);
      continue;
    }
    if (d.type === "event_msg" && p.type === "task_complete")
      r.close(Number(p.duration_ms) || null);
    if (d.type === "event_msg" && p.type === "turn_aborted") {
      r.push("note", "Interrupted", t);
      r.close(Number(p.duration_ms) || null);
    }
    if (d.type === "event_msg" && p.type === "token_count" && p.info)
      usage = {
        used: p.info.last_token_usage?.total_tokens,
        window: p.info.model_context_window,
      };
    if (d.type === "event_msg" && p.type === "thread_settings_applied")
      model = p.thread_settings?.model || model;
    if (
      d.type === "response_item" &&
      p.type === "function_call" &&
      p.name === "update_plan"
    ) {
      try {
        const plan = JSON.parse(p.arguments).plan;
        if (Array.isArray(plan))
          r.push(
            "todos",
            plan.map((x) => ({ text: String(x.step || ""), status: x.status })),
            t,
          );
      } catch {}
    }
  }
  r.close();
  // Rollouts written before item records existed still show the conversation.
  if (!items) {
    const { messages } = history.parseCodex(records);
    const old = recorder();
    messages.forEach((m, n) =>
      m.speaker === "user"
        ? old.user(m.text, at(m.at))
        : old.push("text", { id: "m" + n, text: m.text }, at(m.at)),
    );
    old.close();
    return { events: trim(old.out), usage, model };
  }
  return { events: trim(r.out), usage, model };
}

function events(c, model) {
  const records = history.lines(c.file);
  return c.provider === "claude"
    ? claudeEvents(records, { cwd: c.cwd, model })
    : codexEvents(records, { cwd: c.cwd });
}

// Sessions this agent may have worked in, best first: the one Blackseal saw it run, else the newest
// one in its folder that no other agent owns, when no other agent of that provider
// shares the folder.
function find({ state, jobs, i, provider, cwd, d = history.dirs() }) {
  const busy = new Set();
  for (const [n, job] of jobs)
    if (n !== i && job.provider === provider) {
      const s = history.liveSession(job, d);
      if (s) busy.add(s.id);
    }
  const list = history
    .candidates([cwd], d)
    .filter((c) => c.provider === provider && !busy.has(c.id));
  // Owned by agent id; sessions recorded before ids existed fall back to their number.
  const me = state.panes[i]?.id;
  const owner = (id) => {
    const s = state.sessions?.[id];
    return s?.agentId || (s?.number ? "#" + s.number : undefined);
  };
  const ours = (o) => (me && o === me) || o === "#" + (i + 1);
  const last = state.lastSessionById?.[me];
  const out = [];
  if (last?.provider === provider)
    out.push(...list.filter((c) => c.id === last.id));
  out.push(...list.filter((c) => ours(owner(c.id))));
  const shared = state.panes.some(
    (p, n) =>
      n !== i &&
      p.provider === provider &&
      (jobs.get(n)?.cwd || p.cwd || state.cwd) === cwd,
  );
  if (!shared) out.push(...list.filter((c) => !owner(c.id)));
  return [...new Set(out)];
}

function load(opts) {
  // Skip sessions with no conversation, such as Codex's internal review threads.
  for (const c of find(opts).slice(0, 6)) {
    let size = 0;
    try {
      size = fs.statSync(c.file).size;
    } catch {
      continue;
    }
    if (size > 200 * 1024 * 1024) continue;
    const got = events(c, opts.model);
    if (got.events.some((e) => e.kind === "user"))
      return { id: c.id, provider: c.provider, updated: c.updated, ...got };
  }
  return null;
}

// An agent's saved chats, in order, so its chat list comes back after a restart.
// Chats whose session file is gone or too large to replay are dropped.
function threads({ ids, provider, cwd, model, d = history.dirs() }) {
  const list = history
    .candidates([cwd], d)
    .filter((c) => c.provider === provider);
  const out = [],
    seen = new Set();
  for (const id of ids || []) {
    if (typeof id !== "string" || seen.has(id)) continue;
    const c = list.find((x) => x.id === id);
    if (!c) continue;
    let size = 0;
    try {
      size = fs.statSync(c.file).size;
    } catch {
      continue;
    }
    if (size > 200 * 1024 * 1024) continue;
    seen.add(id);
    out.push({ id, provider, updated: c.updated, ...events(c, model) });
  }
  return out;
}

module.exports = {
  load,
  find,
  threads,
  events,
  claudeEvents,
  claudeFeeder,
  codexEvents,
  trim,
};
