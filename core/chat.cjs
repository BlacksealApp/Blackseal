const { spawn } = require("./platform.cjs");
const { records } = require("./wire.cjs");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");

const testSummary = require("./test-summary.cjs");
const { piece } = require("./semantic.cjs");
const clip = (s, n) => {
  s = String(s ?? "");
  if (s.length <= n) return s;
  const kept = piece(s, 0, n);
  return kept + "\n… " + (s.length - kept.length) + " more characters";
};
const oneLine = (s, n = 140) => {
  s = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > n ? piece(s, 0, n - 1) + "…" : s;
};
const countLines = (s) =>
  s ? String(s).replace(/\n$/, "").split("\n").length : 0;
function rel(p, cwd) {
  if (typeof p !== "string") return "";
  if (cwd && p.startsWith(cwd + path.sep)) return p.slice(cwd.length + 1);
  return p.replace(os.homedir(), "~");
}

function toolName(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(name || "");
  return m ? m[1] + "." + m[2] : name || "tool";
}
function delegateReceipt(emit, output) {
  let reply = output;
  for (let i = 0; i < 3; i++) {
    if (typeof reply === "string") {
      try { reply = JSON.parse(reply); }
      catch { return; }
    }
    if (!reply || reply.isError || reply.is_error) return;
    if (typeof reply.receipt === "string") return emit("receipt", reply.receipt);
    if (!Array.isArray(reply.content) && !Array.isArray(reply)) return;
    reply = resultText(reply.content || reply);
  }
}
function describe(name, input = {}, cwd) {
  input = input && typeof input === "object" ? input : {};
  switch (name) {
    case "Bash":
      return oneLine(input.command);
    case "Read":
      return (
        rel(input.file_path, cwd) + (input.offset ? ":" + input.offset : "")
      );
    case "Edit":
    case "MultiEdit":
    case "Write":
      return rel(input.file_path, cwd);
    case "NotebookEdit":
      return rel(input.notebook_path, cwd);
    case "Grep":
      return (
        '"' +
        oneLine(input.pattern, 60) +
        '"' +
        (input.path ? " in " + rel(input.path, cwd) : "")
      );
    case "Glob":
      return (
        oneLine(input.pattern) +
        (input.path ? " in " + rel(input.path, cwd) : "")
      );
    case "WebFetch":
      return oneLine(input.url);
    case "WebSearch":
      return oneLine(input.query);
    case "Task":
    case "Agent":
      return oneLine(input.description || input.prompt);
    case "TodoWrite":
      return (input.todos?.length || 0) + " items";
  }
  const first = Object.values(input).find(
    (v) => typeof v === "string" && v.trim(),
  );
  return first ? oneLine(first, 100) : "";
}

function summarize(lines) {
  let plus = 0,
    minus = 0;
  for (const l of lines) {
    if (l.startsWith("+")) plus++;
    else if (l.startsWith("-")) minus++;
  }
  return { plus, minus, text: clip(lines.join("\n"), 12000) };
}
function diffFrom(hunks) {
  const lines = [];
  for (const h of hunks || []) {
    lines.push("@@ -" + h.oldStart + " +" + h.newStart + " @@");
    lines.push(...(h.lines || []));
  }
  return summarize(lines);
}
function diffFromEdit(name, input = {}) {
  const edits =
    name === "MultiEdit"
      ? input.edits || []
      : name === "Edit"
        ? [input]
        : name === "Write"
          ? [{ old_string: "", new_string: input.content || "" }]
          : [];
  if (!edits.length) return null;
  const lines = [];
  for (const e of edits) {
    if (e.old_string)
      lines.push(
        ...String(e.old_string)
          .split("\n")
          .map((l) => "-" + l),
      );
    if (e.new_string)
      lines.push(
        ...String(e.new_string)
          .split("\n")
          .map((l) => "+" + l),
      );
  }
  return summarize(lines);
}
function diffFromText(text) {
  return summarize(
    String(text || "")
      .split("\n")
      .filter((l) => l && !/^(diff --git|index |--- |\+\+\+ )/.test(l)),
  );
}
function resultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((b) =>
        b?.type === "text" ? b.text : b?.type === "image" ? "[image]" : "",
      )
      .filter(Boolean)
      .join("\n");
  return "";
}
const contextWindow = (model) =>
  /\[1m\]|-1m\b|^claude-opus-5-6$/i.test(model || "") ? 1000000 : 200000;

function claudeArgs(base, { session, fast, title } = {}) {
  return [
    ...base,
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--replay-user-messages",
    "--permission-prompts",
    "host",
    ...(base.includes("--permission-mode")
      ? []
      : ["--permission-mode", "auto"]),
    ...(fast ? ["--settings", JSON.stringify({ fastMode: true })] : []),
    ...(session ? ["--resume", session] : []),
    ...(!session && title ? ["-n", title] : []),
  ];
}

function claudeParser({ cwd, model, emit }) {
  const st = {
    blocks: new Map(),
    counts: new Map(),
    finals: new Map(),
    tools: new Map(),
    seen: new Map(),
    streamed: false,
    model,
    window: contextWindow(model),
  };
  const key = (msg, type, counter) => {
    const k = msg + ":" + type;
    const n = counter.get(k) || 0;
    counter.set(k, n + 1);
    return k + ":" + n;
  };
  function reportUsage(id, u) {
    const before = id ? st.seen.get(id) : undefined;
    const input = u.input_tokens == null ? before?.uncached ?? null : u.input_tokens + (u.cache_creation_input_tokens || 0);
    const request = {
      id,
      uncached: input == null ? null : Math.max(input, before?.uncached || 0),
      cached: u.cache_read_input_tokens ?? before?.cached,
      output: u.output_tokens == null ? before?.output : Math.max(u.output_tokens, before?.output || 0),
    };
    if (id) st.seen.set(id, request);
    const fresh = (request.uncached || 0) - (before?.uncached || 0) + (request.output || 0) - (before?.output || 0);
    emit("usage", {
      request,
      used: (request.uncached || 0) + (request.cached || 0),
      fresh,
      ...(before && { repeat: true }),
      window: st.window,
    });
  }
  let msg = "";
  function measure(id, u) {
    const fresh = (u.input_tokens || 0) + (u.output_tokens || 0);
    const before = id ? st.seen.get(id)?.fresh : undefined;
    if (id) st.seen.set(id, { fresh: Math.max(fresh, before || 0), usage: u });
    emit("usage", {
      request: {
        id,
        uncached: u.input_tokens == null ? null : u.input_tokens + (u.cache_creation_input_tokens || 0),
        cached: u.cache_read_input_tokens,
        output: u.output_tokens,
      },
      used:
        (u.input_tokens || 0) +
        (u.cache_read_input_tokens || 0) +
        (u.cache_creation_input_tokens || 0),
      fresh: before === undefined ? fresh : Math.max(0, fresh - before),
      ...(before !== undefined && { repeat: true }),
      window: st.window,
    });
  }
  const parse = function parse(e) {
    if (!e || typeof e !== "object") return;
    if (e.type === "rate_limit_event" && e.rate_limit_info)
      return emit("limits", e.rate_limit_info);
    if (e.type === "stream_event") {
      if (e.parent_tool_use_id) return;
      const ev = e.event || {};
      if (ev.type === "message_start") msg = ev.message?.id || msg;
      if (ev.type === "message_delta" && msg && st.seen.has(msg) && ev.usage?.output_tokens > (st.seen.get(msg).output || 0))
        reportUsage(msg, { output_tokens: ev.usage.output_tokens });
      if (ev.type === "content_block_start") {
        const b = ev.content_block || {};
        const type = b.type === "redacted_thinking" ? "thinking" : b.type;
        const id = key(msg, type, st.counts);
        st.blocks.set(ev.index, { id, type, at: Date.now() });
        if (type === "thinking") emit("think", { id, delta: "" });
        if (type === "tool_use") {
          st.tools.set(b.id, { name: b.name });
          emit("tool", {
            id: b.id,
            name: toolName(b.name),
            label: "",
            status: "running",
          });
        }
      }
      if (ev.type === "content_block_delta") {
        const b = st.blocks.get(ev.index);
        const d = ev.delta || {};
        if (b && d.type === "text_delta" && d.text) {
          st.streamed = true;
          emit("text", { id: b.id, delta: d.text });
        }
        if (b && d.type === "thinking_delta" && d.thinking)
          emit("think", { id: b.id, delta: d.thinking });
      }
      if (ev.type === "content_block_stop") {
        const b = st.blocks.get(ev.index);
        if (b?.type === "thinking") b.ms = Date.now() - b.at;
      }
      return;
    }
    if (e.type === "system") {
      if (e.subtype === "init") {
        if (
          typeof e.session_id === "string" &&
          /^[a-f0-9-]{32,36}$/i.test(e.session_id)
        )
          emit("session", e.session_id);
        if (typeof e.model === "string" && /^[\w.:\[\]-]{1,80}$/.test(e.model)) {
          if (st.model !== e.model) st.window = Math.max(st.window, contextWindow(e.model));
          st.model = e.model;
          emit("model", e.model);
        }
      } else if (e.subtype === "compact_boundary")
        emit("note", "Context compacted");
      else if (e.subtype === "status" && e.status === "compacting")
        emit("status", "Compacting conversation…");
      else if (e.subtype === "api_retry")
        emit("status", "Retrying after a provider error…");
      return;
    }
    if (e.type === "assistant") {
      if (e.parent_tool_use_id) return;
      const m = e.message || {};
      if (typeof m.model === "string" && m.model && m.model !== st.model && m.model !== "<synthetic>") {
        st.model = m.model;
        st.window = Math.max(st.window, contextWindow(m.model));
      }
      const id = m.id || msg;
      for (const b of m.content || []) {
        const type = b.type === "redacted_thinking" ? "thinking" : b.type;
        if (type === "text") {
          emit("text", { id: key(id, "text", st.finals), text: b.text || "" });
          st.streamed = true;
        } else if (type === "thinking") {
          const k = key(id, "thinking", st.finals);
          const streamed = [...st.blocks.values()].find((x) => x.id === k);
          emit("think", {
            id: k,
            text: b.thinking || "",
            sealed: !b.thinking,
            ms: streamed?.ms ?? null,
            done: true,
          });
        } else if (type === "tool_use") {
          st.tools.set(b.id, { name: b.name, input: b.input });
          const tool = {
            id: b.id,
            name: toolName(b.name),
            label: describe(b.name, b.input, cwd),
            status: "running",
          };
          const diff = diffFromEdit(b.name, b.input);
          if (diff) tool.diff = diff;
          emit("tool", tool);
          if (b.name === "TodoWrite" && Array.isArray(b.input?.todos))
            emit(
              "todos",
              b.input.todos.map((t) => ({
                text: oneLine(
                  t.status === "in_progress" && t.activeForm
                    ? t.activeForm
                    : t.content,
                  200,
                ),
                status: t.status,
              })),
            );
        }
      }
      if (m.usage) reportUsage(id, m.usage);
      return;
    }
    if (e.type === "user") {
      const content = e.message?.content;
      if (e.isReplay) {
        const text =
          typeof content === "string" ? content : resultText(content);
        if (text) emit("landed", { text });
        return;
      }
      if (e.parent_tool_use_id) return;
      for (const b of Array.isArray(content) ? content : []) {
        if (b.type !== "tool_result") continue;
        const meta = st.tools.get(b.tool_use_id) || {};
        st.tools.delete(b.tool_use_id);
        const out = resultText(b.content);
        const tool = {
          id: b.tool_use_id,
          status: b.is_error ? "error" : "done",
          output: clip(out, 8000),
          bytes: b.content == null ? undefined : Buffer.byteLength(out),
          lines: countLines(out),
        };
        if (meta.name === "mcp__blackseal__delegate" && !b.is_error) delegateReceipt(emit, out);
        if (meta.name === "Bash") tool.testSummary = testSummary(out, e.tool_use_result?.exitCode, b.is_error);
        if (b.is_error) tool.error = oneLine(out, 200);
        const patch = e.tool_use_result?.structuredPatch;
        if (Array.isArray(patch) && patch.length) tool.diff = diffFrom(patch);
        else if (meta.input) {
          const d = diffFromEdit(meta.name, meta.input);
          if (d) tool.diff = d;
        }
        emit("tool", tool);
      }
      return;
    }
    if (e.type === "result") {
      if (
        !st.streamed &&
        !e.is_error &&
        typeof e.result === "string" &&
        e.result
      )
        emit("text", {
          id: "result:" + (e.uuid || Date.now()),
          text: e.result,
        });
      const models = e.modelUsage || {};
      const name = st.model?.replace(/\[1m\]$/i, "");
      const active = models[st.model] || models[name] ||
        (!name?.startsWith("claude-") && Object.keys(models).length === 1 && Object.values(models)[0]);
      const window = active?.contextWindow;
      if (Number.isSafeInteger(window) && window > 0 && window !== st.window) {
        st.window = window;
        emit("usage", { window });
      }
      if (e.num_turns === 1 && st.seen.size === 1 && e.usage) {
        const [request] = st.seen.values();
        if (e.usage.output_tokens > (request.output || 0)) reportUsage(request.id, { output_tokens: e.usage.output_tokens });
      }
      msg = "";
      if (typeof e.total_cost_usd === "number")
        emit("usage", { cost: e.total_cost_usd });
      const interrupted = e.subtype === "error_during_execution";
      st.streamed = false;
      st.blocks.clear();
      st.counts.clear();
      st.finals.clear();
      st.tools.clear();
      st.seen.clear();
      emit("done", {
        stopped: interrupted,
        error:
          e.is_error && !interrupted
            ? oneLine(
                e.result ||
                  (e.errors || []).join(" ") ||
                  "The provider rejected this turn.",
                600,
              )
            : null,
      });
      return;
    }
    if (e.type === "control_request" && e.request?.subtype === "can_use_tool") {
      const r = e.request;
      emit("ask", {
        id: e.request_id,
        tool: toolName(r.tool_name),
        label: describe(r.tool_name, r.input, cwd),
        detail: oneLine(r.decision_reason || r.description || "", 300),
      });
    }
    if (e.type === "control_cancel_request")
      emit("asked", { id: e.request_id });
  };
  parse.sizes = () => ({
    blocks: st.blocks.size,
    counts: st.counts.size,
    finals: st.finals.size,
    tools: st.tools.size,
    seen: st.seen.size,
  });
  return parse;
}

function claudeContent(text, images = []) {
  const content = [];
  for (const file of images) {
    try {
      const ext = path
        .extname(file)
        .slice(1)
        .toLowerCase()
        .replace("jpg", "jpeg");
      if (!["png", "jpeg", "gif", "webp"].includes(ext)) continue;
      const info = fs.statSync(file);
      if (!info.isFile() || info.size > 5e6) continue;
      const data = fs.readFileSync(file);
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: "image/" + ext,
          data: data.toString("base64"),
        },
      });
    } catch {}
  }
  content.push({ type: "text", text });
  return content;
}

function openClaude(o, launch) {
  const child = launch(
    o.exe,
    claudeArgs(o.args, { session: o.session, fast: o.fast, title: o.title }),
    { cwd: o.cwd, env: o.env, stdio: "pipe" },
  );
  const s = base(o, child);
  let sent = 0,
    delivered = 0,
    hold = false;
  const parse = claudeParser({
    cwd: o.cwd,
    model: o.model,
    emit: (kind, value) => {
      if (kind === "done" && hold) return;
      s.emit(kind, value);
    },
  });
  const asks = new Map();
  let n = 0;
  const write = (obj) => {
    if (!s.ended) child.stdin.write(JSON.stringify(obj) + "\n");
  };
  records(child.stdout, (e) => {
    if (e.type === "control_request" && e.request?.subtype === "can_use_tool")
      asks.set(e.request_id, e.request);
    if (e.type === "control_cancel_request") asks.delete(e.request_id);
    if (e.type === "user" && e.isReplay) delivered++;
    if (e.type === "result") {
      const interrupted = e.subtype === "error_during_execution";
      if (interrupted) delivered = sent;
      hold = delivered < sent;
      if (!hold) s.turnEnded();
      for (const id of asks.keys()) s.emit("asked", { id });
      asks.clear();
    }
    parse(e);
  });
  s.send = ({ text, images }) => {
    const steered = s.busy;
    if (!steered) s.turnStarted();
    sent++;
    write({
      type: "user",
      message: { role: "user", content: claudeContent(text, images) },
    });
    return { steered };
  };
  s.interrupt = () => {
    if (!s.busy) return;
    write({
      type: "control_request",
      request_id: "interrupt-" + ++n,
      request: { subtype: "interrupt" },
    });
    s.forceAfter(8000);
  };
  const launchMode = o.args.includes("--permission-mode")
    ? o.args[o.args.indexOf("--permission-mode") + 1]
    : "auto";
  s.setPlan = (on) =>
    write({
      type: "control_request",
      request_id: "mode-" + ++n,
      request: { subtype: "set_permission_mode", mode: on ? "plan" : launchMode },
    });
  s.answer = (said, allow) => {
    const id = askId(asks, said),
      r = asks.get(id);
    if (!r) return;
    asks.delete(id);
    write({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: id,
        response: allow
          ? { behavior: "allow", updatedInput: r.input || {} }
          : {
              behavior: "deny",
              message: "The user declined this in Blackseal.",
            },
      },
    });
    s.emit("asked", { id });
  };
  s.close = () => {
    if (!s.ended) child.stdin.end();
    s.forceAfter(3000, true);
  };
  return s;
}

function codexOverrides(args) {
  const toml = require("@iarna/toml");
  const config = {};
  let model;
  for (let k = 0; k < args.length; k++) {
    if (args[k] === "--model") model = args[++k];
    else if (args[k] === "-c") {
      const kv = args[++k] || "";
      const eq = kv.indexOf("=");
      if (eq < 1) continue;
      const name = kv.slice(0, eq).trim();
      try {
        config[name] = toml.parse("v = " + kv.slice(eq + 1)).v;
      } catch {
        config[name] = kv.slice(eq + 1);
      }
    }
  }
  return { config, model };
}

const codexInput = (text, images = []) => [
  { type: "text", text, text_elements: [] },
  ...images.map((p) => ({ type: "localImage", path: p })),
];

function codexItem(item, phase, { cwd, emit, started }) {
  const id = item.id;
  const done = phase === "completed";
  const status = (st) =>
    st === "failed" || st === "declined" ? "error" : done ? "done" : "running";
  switch (item.type) {
    case "userMessage": {
      if (phase !== "started") return;
      const text = (item.content || [])
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      if (text) emit("landed", { text });
      return;
    }
    case "agentMessage":
      if (done) emit("text", { id, text: item.text || "" });
      return;
    case "reasoning": {
      if (!done) return emit("think", { id, delta: "" });
      const summary = item.summary || [];
      const text = (summary.length ? summary : item.content || []).join("\n\n");
      const t0 = started?.get(id);
      return emit("think", {
        id,
        text,
        sealed: !text,
        ms: t0 ? Date.now() - t0 : null,
        done: true,
      });
    }
    case "commandExecution": {
      const actions = item.commandActions || [];
      const only = actions.length === 1 ? actions[0].type : "";
      const tool = {
        id,
        name:
          only === "read"
            ? "Read"
            : only === "search"
              ? "Search"
              : only === "listFiles"
                ? "List"
                : "Bash",
        label:
          only === "read" ? rel(actions[0].path, cwd) : oneLine(item.command),
        status: status(item.status),
      };
      if (done) {
        const out = item.aggregatedOutput || "";
        tool.output = clip(out, 8000);
        if (typeof item.aggregatedOutput === "string") tool.bytes = Buffer.byteLength(out);
        tool.lines = countLines(out);
        tool.testSummary = testSummary(out, item.exitCode, tool.status === "error");
        if (item.exitCode) {
          tool.status = "error";
          tool.error = "exit " + item.exitCode;
        }
      }
      return emit("tool", tool);
    }
    case "fileChange": {
      const changes = item.changes || [];
      const tool = {
        id,
        name:
          changes.length === 1 && changes[0].kind?.type === "add"
            ? "Write"
            : "Edit",
        label: changes.map((c) => rel(c.path, cwd)).join(", "),
        status: status(item.status),
      };
      if (changes.length)
        tool.diff = diffFromText(changes.map((c) => c.diff || "").join("\n"));
      return emit("tool", tool);
    }
    case "mcpToolCall": {
      const tool = {
        id,
        name: item.server + "." + item.tool,
        label: describe("", item.arguments),
        status: status(item.status),
      };
      if (item.error) {
        tool.status = "error";
        tool.error = oneLine(item.error.message, 200);
      } else if (done && item.result) {
        if (item.server === "blackseal" && item.tool === "delegate" && tool.status === "done")
          delegateReceipt(emit, item.result);
        const out = resultText(item.result.content);
        tool.output = clip(out, 8000);
        if (item.result.content != null) tool.bytes = Buffer.byteLength(out);
        tool.lines = countLines(out);
      }
      return emit("tool", tool);
    }
    case "dynamicToolCall":
      return emit("tool", {
        id,
        name: item.tool,
        label: describe("", item.arguments),
        status: done ? (item.success === false ? "error" : "done") : "running",
      });
    case "webSearch":
      return emit("tool", {
        id,
        name: "WebSearch",
        label: oneLine(item.query),
        status: done ? "done" : "running",
      });
    case "imageView":
      return emit("tool", {
        id,
        name: "View image",
        label: rel(item.path, cwd),
        status: done ? "done" : "running",
      });
    case "collabAgentToolCall":
      return emit("tool", {
        id,
        name: "Agent",
        label: oneLine(item.prompt || item.tool),
        status: status(item.status),
      });
    case "plan":
      if (done && item.text) emit("text", { id, text: item.text });
      return;
    case "contextCompaction":
      if (done) emit("note", "Context compacted");
      return;
  }
}

function openCodex(o, launch) {
  const { config, model } = codexOverrides(o.args);
  const child = launch(o.exe, ["app-server"], {
    cwd: o.cwd,
    env: o.env,
    stdio: "pipe",
  });
  const s = base(o, child);
  const pending = new Map(),
    asks = new Map(),
    started = new Map(),
    steers = new Set(),
    held = [];
  let seq = 0,
    thread = null,
    turn = null,
    over = null,
    resting = false,
    lastWindow = null,
    lastTotal = null,
    lastFresh = 0;
  const write = (obj) => {
    if (!s.ended) child.stdin.write(JSON.stringify(obj) + "\n");
  };
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      write({ id, method, params });
    });
  const ctx = { cwd: o.cwd, emit: s.emit, started };
  child.once("close", () => {
    for (const p of pending.values()) p.reject(Error("Codex closed before it answered."));
    pending.clear();
  });
  records(child.stdout, (m) => {
    if (m.id != null && !m.method) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.error)
        p.reject(Error(m.error.message || "Codex rejected the request."));
      else p.resolve(m.result);
      return;
    }
    if (m.id != null && m.method) return request(m);
    notification(m.method, m.params || {});
  });
  function request(m) {
    const p = m.params || {};
    const command = Array.isArray(p.command) ? p.command.join(" ") : p.command;
    if (
      m.method === "item/commandExecution/requestApproval" ||
      m.method === "execCommandApproval"
    ) {
      asks.set(m.id, { legacy: m.method === "execCommandApproval" });
      return s.emit("ask", {
        id: m.id,
        tool: "Bash",
        label: oneLine(command || ""),
        detail: oneLine(p.reason || "", 300),
      });
    }
    if (
      m.method === "item/fileChange/requestApproval" ||
      m.method === "applyPatchApproval"
    ) {
      asks.set(m.id, { legacy: m.method === "applyPatchApproval" });
      return s.emit("ask", {
        id: m.id,
        tool: "Edit",
        label: p.grantRoot
          ? "write access to " + rel(p.grantRoot, o.cwd)
          : "file changes",
        detail: oneLine(p.reason || "", 300),
      });
    }
    if (m.method === "mcpServer/elicitation/request") {
      const props = p.requestedSchema?.properties || {};
      const required = p.requestedSchema?.required || [];
      const content = {};
      for (const [k, v] of Object.entries(props))
        if (v?.default !== undefined) content[k] = v.default;
        else if (v?.type === "boolean") content[k] = true;
      if (p.mode !== "url" && required.every((k) => k in content)) {
        const keep = ["session", "always"].filter((k) =>
          [p._meta?.persist].flat().includes(k),
        );
        asks.set(m.id, { elicit: content, keep });
        return s.emit("ask", {
          id: m.id,
          tool: p.serverName ? "mcp__" + p.serverName : "MCP",
          label: oneLine(p.message || "Use an MCP tool", 300),
          detail: "",
          ...(keep.length ? { keep } : {}),
        });
      }
      return write({ id: m.id, result: { action: "decline" } });
    }
    if (m.method === "item/permissions/requestApproval") {
      asks.set(m.id, { permissions: p.permissions || {} });
      const fs_ = p.permissions?.fileSystem;
      const paths = [
        ...(fs_?.write || []),
        ...(fs_?.read || []),
        ...(fs_?.entries || []).map(
          (e) => e.path?.path || e.path?.pattern || "",
        ),
      ].filter(Boolean);
      return s.emit("ask", {
        id: m.id,
        tool: "Permissions",
        label:
          [
            paths.length
              ? "access to " + paths.map((x) => rel(x, o.cwd)).join(", ")
              : "",
            p.permissions?.network?.enabled ? "network access" : "",
          ]
            .filter(Boolean)
            .join(" and ") || "extra permissions",
        detail: oneLine(p.reason || "", 300),
      });
    }
    write({
      id: m.id,
      error: {
        code: -32000,
        message:
          "Not supported in Blackseal chat. Use the interactive terminal.",
      },
    });
  }
  function steer(input, retried = false) {
    const expected = turn,
      mine = {};
    steers.add(mine);
    call("turn/steer", { threadId: thread, expectedTurnId: expected, input }).then(
      () => steers.delete(mine) && rest(),
      () => {
        if (!steers.delete(mine) || s.ended) return;
        if (turn && turn !== expected && !retried) return steer(input, true);
        held.push(input);
        rest();
      },
    );
  }
  function rest() {
    if (!resting) return;
    if (held.length) {
      resting = false;
      startTurn(held.shift());
    } else if (!steers.size) finish(false);
  }
  function finish(stopped, error = null) {
    resting = false;
    held.length = 0;
    steers.clear();
    s.turnEnded();
    s.emit("done", { stopped, error });
  }
  function notification(method, p) {
    if (p.threadId && thread && p.threadId !== thread) return;
    switch (method) {
      case "turn/started":
        turn = p.turn?.id || turn;
        while (held.length) steer(held.shift());
        return;
      case "item/started":
        started.set(p.item?.id, Date.now());
        return codexItem(p.item || {}, "started", ctx);
      case "item/completed":
        codexItem(p.item || {}, "completed", ctx);
        return started.delete(p.item?.id);
      case "item/agentMessage/delta":
        return s.emit("text", { id: p.itemId, delta: p.delta || "" });
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        return s.emit("think", { id: p.itemId, delta: p.delta || "" });
      case "item/reasoning/summaryPartAdded":
        return s.emit("think", { id: p.itemId, delta: "\n\n" });
      case "item/commandExecution/outputDelta":
        return s.emit("tool", { id: p.itemId, append: p.delta || "" });
      case "turn/plan/updated":
        return s.emit(
          "todos",
          (p.plan || []).map((x) => ({
            text: oneLine(x.step, 200),
            status: x.status === "inProgress" ? "in_progress" : x.status,
          })),
        );
      case "thread/tokenUsage/updated": {
        const u = p.tokenUsage || {};
        if (Number.isSafeInteger(u.modelContextWindow) && u.modelContextWindow > 0)
          lastWindow = u.modelContextWindow;
        const fresh =
          Math.max(0, (u.last?.inputTokens || 0) - (u.last?.cachedInputTokens || 0)) +
          (u.last?.outputTokens || 0);
        const total = u.total?.totalTokens ?? null,
          repeat = total !== null && total === lastTotal;
        const delta = repeat ? Math.max(0, fresh - lastFresh) : fresh;
        if (total !== null) lastTotal = total;
        lastFresh = repeat ? Math.max(fresh, lastFresh) : fresh;
        return s.emit("usage", {
          request: {
            id: total,
            uncached: u.last?.inputTokens == null || u.last.cachedInputTokens == null ? null : u.last.inputTokens - u.last.cachedInputTokens,
            cached: u.last?.cachedInputTokens,
            output: u.last?.outputTokens,
          },
          used: u.last?.totalTokens ?? null,
          fresh: delta,
          ...(repeat && { repeat: true }),
          window: lastWindow,
        });
      }
      case "model/rerouted":
        lastWindow = null;
        if (typeof p.toModel === "string") s.emit("model", p.toModel);
        return;
      case "error":
        if (p.willRetry) s.emit("status", "Retrying after a provider error…");
        else
          s.emit(
            "error",
            oneLine(p.error?.message || "Codex reported an error.", 600),
          );
        return;
      case "turn/completed": {
        const t = p.turn || {};
        turn = null;
        over = t.id;
        for (const id of asks.keys()) s.emit("asked", { id });
        asks.clear();
        started.clear();
        if (t.status === "interrupted" || s.stopping) return finish(t.status === "interrupted");
        resting = true;
        return rest();
      }
    }
  }
  let plan = null,
    actual = model || o.model || null;
  s.setPlan = (on) => {
    plan = !!on;
  };
  const ready = (async () => {
    await call("initialize", {
      clientInfo: { name: "blackseal", title: "Blackseal", version: "0.4.0" },
      capabilities: { experimentalApi: true },
    });
    write({ method: "initialized", params: {} });
    const params = {
      cwd: o.cwd,
      config,
      ...(model ? { model } : {}),
      ...("sandbox_mode" in config ? {} : { sandbox: "workspace-write" }),
      ...("approval_policy" in config
        ? {}
        : { approvalPolicy: "on-request", approvalsReviewer: "auto_review" }),
    };
    const r = o.session
      ? await call("thread/resume", { threadId: o.session, ...params })
      : await call("thread/start", params);
    thread = r.thread?.id;
    if (thread && !o.session && o.title)
      call("thread/name/set", { threadId: thread, name: o.title }).catch(() => {});
    if (thread) s.emit("session", thread);
    if (r.model) {
      actual = r.model;
      s.emit("model", r.model);
    }
  })();
  ready.catch(() => {});
  function startTurn(input) {
    if (!s.busy) s.turnStarted();
    ready
      .then(() =>
        call("turn/start", {
          threadId: thread,
          input,
          ...(o.effort ? { effort: o.effort } : {}),
          ...(o.fast ? { serviceTier: "fast" } : {}),
          ...(plan !== null && actual
            ? {
                collaborationMode: {
                  mode: plan ? "plan" : "default",
                  settings: {
                    model: actual,
                    reasoning_effort: o.effort || null,
                    developer_instructions: null,
                  },
                },
              }
            : {}),
          summary: "auto",
        }),
      )
      .then((r) => {
        if (r?.turn?.id && !turn && r.turn.id !== over) {
          turn = r.turn.id;
          while (held.length) steer(held.shift());
        }
      })
      .catch((e) => {
        if (s.busy) finish(false, oneLine(e.message, 600));
      });
  }
  s.send = ({ text, images }) => {
    const input = codexInput(text, images);
    if (!s.busy) {
      startTurn(input);
      return { steered: false };
    }
    if (turn) steer(input);
    else held.push(input);
    return { steered: true };
  };
  s.interrupt = () => {
    if (!s.busy) return;
    if (resting) return finish(true);
    if (thread && turn)
      call("turn/interrupt", { threadId: thread, turnId: turn }).catch(
        () => {},
      );
    s.forceAfter(8000);
  };
  s.answer = (said, allow, kept) => {
    const id = askId(asks, said),
      a = asks.get(id);
    if (!a) return;
    asks.delete(id);
    if (a.elicit)
      write({
        id,
        result: allow
          ? {
              action: "accept",
              content: a.elicit,
              ...(a.keep.includes(kept) ? { _meta: { persist: kept } } : {}),
            }
          : { action: "decline" },
      });
    else if (a.permissions)
      write({
        id,
        result: { permissions: allow ? a.permissions : {}, scope: "turn" },
      });
    else
      write({
        id,
        result: {
          decision: a.legacy
            ? allow
              ? "approved"
              : "denied"
            : allow
              ? "accept"
              : "decline",
        },
      });
    s.emit("asked", { id });
  };
  s.calls = () => pending.size;
  s.close = () => {
    if (!s.ended) child.stdin.end();
    s.forceAfter(3000, true);
  };
  return s;
}

const AGY_TOOLS = {
  run_command: "Bash",
  read_file: "Read",
  view_file: "Read",
  write_to_file: "Write",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  grep_search: "Grep",
  find_by_name: "Glob",
  list_dir: "List",
  search_web: "WebSearch",
  read_url_content: "WebFetch",
};
function agyLabel(name, params = {}, cwd) {
  const file = params.Path || params.AbsolutePath || params.TargetFile || params.DirectoryPath;
  if (params.CommandLine) return oneLine(params.CommandLine);
  if (file) return rel(file, cwd);
  if (params.Query || params.SearchPath) return oneLine(params.Query || params.SearchPath, 100);
  return describe(name, params, cwd);
}
function agyUsage(u, id) {
  if (!u || typeof u !== "object") return null;
  const rawIn = Number(u.input_tokens) || 0,
    cached = Number(u.cache_read_tokens) || 0,
    output = (Number(u.output_tokens) || 0) + (Number(u.thinking_tokens) || 0),
    total = Number(u.total_tokens) || 0;
  const includesCache =
    total > 0 &&
    cached > 0 &&
    rawIn >= cached &&
    Math.abs(total - (rawIn + output)) < Math.abs(total - (rawIn + cached + output));
  const input = includesCache ? rawIn : rawIn + cached;
  if (!input && !output) return null;
  return {
    id,
    input,
    request: {
      id,
      uncached: u.input_tokens == null || u.cache_read_tokens == null ? null : input - Math.min(cached, input),
      cached: u.cache_read_tokens == null ? null : Math.min(cached, input),
      output: u.output_tokens == null ? null : output,
    },
    cached: Math.min(cached, input),
    output,
    used: input,
    fresh: Math.max(0, input - Math.min(cached, input)) + output,
    window: null,
  };
}
function openAntigravity(o, launch) {
  const args = [
    ...o.args,
    ...(o.args.includes("--dangerously-skip-permissions") ? [] : ["--dangerously-skip-permissions"]),
    ...(o.session ? ["--conversation", o.session] : []),
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "-p=",
  ];
  const child = launch(o.exe, args, { cwd: o.cwd, env: o.env, stdio: "pipe" });
  const s = base(o, child);
  let pending = 0,
    sessionSeen = false,
    turnSeq = 0,
    turnUsageSeen = false;
  let landedInTurn = false;
  const steps = new Map(),
    usageSeen = new Map(),
    unlanded = [];
  const land = (n = 1) => {
    for (const text of unlanded.splice(0, n)) s.emit("landed", { text });
  };
  records(child.stdout, (e) => {
    if (e.event === "init") {
      if (e.conversation_id && !sessionSeen) {
        sessionSeen = true;
        s.emit("session", e.conversation_id);
      }
      if (e.init?.model) s.emit("model", e.init.model);
      return;
    }
    if (e.event === "step_update") {
      const u = e.step_update || {},
        id = "agy:" + u.conversation_id + ":" + u.step_index;
      if (u.step_type === "user_input") {
        if (!steps.has(id)) {
          steps.set(id, true);
          landedInTurn = true;
          land();
        }
        return;
      }
      if (u.step_type === "agent_response") {
        if (u.thinking_delta) s.emit("think", { id: id + ":think", delta: u.thinking_delta });
        if (u.text_delta) s.emit("text", { id, delta: u.text_delta });
        if (u.state === "DONE" && u.usage) {
          const stats = agyUsage(u.usage, id);
          if (stats) {
            turnUsageSeen = true;
            if (u.step_index == null) stats.request.id = null;
            const key = u.step_index != null ? id : null,
              before = key ? usageSeen.get(key) : undefined;
            if (key) usageSeen.set(key, Math.max(stats.fresh, before || 0));
            s.emit("usage", {
              ...stats,
              fresh: before === undefined ? stats.fresh : Math.max(0, stats.fresh - before),
              ...(before !== undefined && { repeat: true }),
            });
          }
        }
        return;
      }
      if (u.step_type === "tool") {
        const raw = u.tool_name || u.tool_info?.name || "tool",
          name = AGY_TOOLS[raw] || toolName(raw),
          params = u.tool_info?.parameters || {};
        const done = u.state === "DONE",
          failed = /ERROR|FAIL|CANCEL/.test(u.state || "");
        if (!steps.has(id) || done || failed) {
          steps.set(id, true);
          const out = u.tool_info?.output;
          const bridgeCall = raw === "call_mcp_tool" &&
            (params.ServerName ?? params.server_name ?? params.server) === "blackseal" &&
            (params.ToolName ?? params.tool_name ?? params.tool) === "delegate";
          if (done && !failed && (bridgeCall || name === "blackseal.delegate" || raw === "mcp_blackseal_delegate"))
            delegateReceipt(s.emit, out);
          s.emit("tool", {
            id,
            name,
            label: agyLabel(raw, params, o.cwd),
            status: failed ? "error" : done ? "done" : "running",
            ...(done || failed ? { output: clip(String(out ?? ""), 12000), testSummary: testSummary(String(out ?? ""), null, failed) } : {}),
            ...((done || failed) && typeof out === "string" ? { bytes: Buffer.byteLength(out), lines: countLines(out) } : {}),
          });
        }
      }
      return;
    }
    if (e.event === "result") {
      const r = e.result || {};
      if (!turnUsageSeen) {
        const stats = agyUsage(
          r.usage || e.usage,
          "agy:" + (e.conversation_id || r.conversation_id || "turn") + ":r" + ++turnSeq,
        );
        if (stats) s.emit("usage", stats);
      }
      turnUsageSeen = false;
      pending = Math.max(0, pending - 1);
      if (r.status === "SUCCESS" && !landedInTurn) land();
      landedInTurn = false;
      if (pending) return;
      steps.clear();
      usageSeen.clear();
      unlanded.length = 0;
      s.turnEnded();
      s.emit("done", {
        stopped: !!s.stopping,
        error: r.status && r.status !== "SUCCESS" && !s.stopping ? r.error || r.status : null,
      });
    }
  });
  s.send = ({ text, images = [] }) => {
    const steered = s.busy;
    if (!steered) s.turnStarted();
    pending++;
    unlanded.push(text);
    const body = images.length ? text + "\n\nAttached: " + images.join(", ") : text;
    if (!s.ended)
      child.stdin.write(
        JSON.stringify({ event: "user", message: { role: "user", content: body } }) + "\n",
      );
    return { steered };
  };
  s.interrupt = () => {
    if (!s.busy) return;
    s.stopping = true;
    child.kill("SIGINT");
    s.forceAfter(4000);
  };
  s.answer = () => {};
  s.setPlan = null;
  s.close = () => {
    if (!s.ended) child.stdin.end();
    s.forceAfter(3000, true);
  };
  return s;
}

function base(o, child) {
  let stderr = "",
    timer = null;
  const s = {
    pid: child.pid,
    busy: false,
    ended: false,
    emit(kind, value) {
      if (value == null || value === "") return;
      o.notify(kind, value);
    },
    turnStarted() {
      s.busy = true;
      s.stopping = false;
      o.notify("turn", { phase: "start" });
    },
    turnEnded() {
      s.busy = false;
      clearTimeout(timer);
    },
    kill() {
      if (!s.ended) child.kill("SIGTERM");
    },
    forceAfter(ms, always = false) {
      if (!always) s.stopping = true;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!s.ended && (always || s.busy)) child.kill("SIGTERM");
      }, ms);
      timer.unref?.();
    },
  };
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderr = piece(stderr + chunk, Math.max(0, stderr.length + chunk.length - 800));
  });
  child.stdin?.on("error", () => {});
  child.on("error", (err) => s.emit("error", err.message));
  child.once("close", (code) => {
    s.ended = true;
    clearTimeout(timer);
    if (s.busy) {
      s.busy = false;
      if (!s.stopping)
        o.notify(
          "error",
          oneLine(stderr.trim(), 600) ||
            "The session ended. Check sign-in or open the interactive terminal.",
        );
      o.notify("done", { stopped: s.stopping, error: null });
    }
    o.exit?.(code);
  });
  return s;
}

function open(o, launch = spawn) {
  const s =
    o.provider === "claude"
      ? openClaude(o, launch)
      : o.provider === "codex"
        ? openCodex(o, launch)
        : o.provider === "antigravity"
          ? openAntigravity(o, launch)
          : null;
  if (!s) throw Error("Choose a chat model.");
  const send = s.send;
  s.send = (message) => {
    if (s.ended) throw Error("This chat session has ended. Start a new message to reopen it.");
    return send(message);
  };
  return s;
}

const askId = (asks, said) => (asks.has(said) ? said : [...asks.keys()].find((id) => String(id) === said));
function run({ exe, provider, args, cwd, env, text, notify, finish }, launch) {
  const texts = new Map();
  let ended = false,
    killed = false,
    s;
  const end = (stopped) => {
    if (ended) return;
    ended = true;
    finish(stopped || killed);
    s?.close();
  };
  s = open(
    {
      provider,
      exe,
      args,
      cwd,
      env,
      notify(kind, value) {
        if (kind === "text")
          texts.set(
            value.id,
            value.text ?? (texts.get(value.id) || "") + (value.delta || ""),
          );
        else if (kind === "usage") notify(kind, value);
        else if (kind === "ask") s?.answer(value.id, false);
        else if (kind === "error") notify("error", String(value));
        else if (kind === "done") {
          const answer = [...texts.values()].join("\n\n").trim();
          if (answer && !value.stopped) notify("reply", answer);
          if (value.error) notify("error", String(value.error));
          end(!!value.stopped);
        }
      },
      exit: () => end(false),
    },
    launch,
  );
  s.send({ text });
  return {
    kill() {
      killed = true;
      s.kill();
    },
  };
}

module.exports = {
  run,
  open,
  claudeArgs,
  claudeParser,
  claudeWindow: contextWindow,
  codexItem,
  codexOverrides,
  describe,
  toolName,
  diffFromEdit,
  diffFromText,
};
