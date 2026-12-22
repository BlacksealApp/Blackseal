const history = require("./history.cjs");
const { folder } = require("./workspace.cjs");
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
    window,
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
    if (d.type === "event_msg" && p.type === "token_count" && p.info) {
      const reported = p.info.model_context_window;
      if (Number.isSafeInteger(reported) && reported > 0) window = reported;
      usage = { used: p.info.last_token_usage?.total_tokens, window };
    }
    if (d.type === "event_msg" && p.type === "thread_settings_applied" && p.thread_settings?.model) {
      if (model !== p.thread_settings.model) window = undefined;
      model = p.thread_settings.model;
    }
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

function antigravityEvents(records) {
  return { events: trim(records), usage: null, model: null };
}
function events(c, model) {
  const records = history.lines(c.file);
  if (c.provider === "antigravity") return antigravityEvents(records);
  return c.provider === "claude"
    ? claudeEvents(records, { cwd: c.cwd, model })
    : codexEvents(records, { cwd: c.cwd });
}

function find({ state, jobs, agent, provider, cwd, d = history.dirs() }) {
  const busy = new Set();
  for (const [id, job] of jobs)
    if (id !== agent && job.provider === provider) {
      const s = history.liveSession(job, d);
      if (s) busy.add(s.id);
    }
  const list = history
    .candidates([cwd], { ...d, antigravity: null })
    .filter((c) => c.provider === provider && !busy.has(c.id));
  const owner = (id) => state.sessions?.[id]?.agentId;
  const last = state.lastSessionById?.[agent];
  const out = [];
  if (last?.provider === provider) out.push(...list.filter((c) => c.id === last.id));
  out.push(...list.filter((c) => owner(c.id) === agent));
  const shared = state.panes.some(
    (p) =>
      p.id !== agent &&
      p.provider === provider &&
      (jobs.get(p.id)?.cwd || folder(state, p).path) === cwd,
  );
  if (!shared) out.push(...list.filter((c) => !state.sessions?.[c.id]));
  return [...new Set(out)];
}

function load(chat, d = history.dirs()) {
  const found = history.locate(chat, d);
  if (!found) return null;
  const got = events({ ...chat, file: found.file }, chat.model);
  return { updated: found.updated, ...got };
}

module.exports = {
  load,
  find,
  events,
  claudeEvents,
  claudeFeeder,
  codexEvents,
  trim,
};
