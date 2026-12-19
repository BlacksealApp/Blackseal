// Long-lived chat sessions that behave like the CLIs: one process per conversation,
// streamed text and thinking, tool calls with their output, messages sent mid-turn
// steer the running turn, Stop interrupts it, and permission prompts come to the user.
//   Claude Code: -p --input-format/--output-format stream-json (control protocol on stdio)
//   Codex: `codex app-server` (JSON-RPC on stdio: thread/start, turn/start, turn/steer)
// Everything is normalized to the small event vocabulary below.
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");

// Events emitted through notify(kind, value):
//   session  provider conversation id         model    model actually used
//   turn     { phase: "start" }                done     { stopped, error }
//   text     { id, delta } | { id, text }       think    { id, delta } | { id, text, sealed, ms, done }
//   tool     { id, name, label, status, output, lines, diff, error } | { id, append }
//   todos    [{ text, status }]                 landed   { text }  (a sent message reached the model)
//   ask      { id, tool, label, detail }        asked    { id }   (prompt resolved or withdrawn)
//   usage    { used, window } | { cost }        status   text     note  text     error  text

const clip = (s, n) => {
  s = String(s ?? "");
  return s.length > n
    ? s.slice(0, n) + "\n… " + (s.length - n) + " more characters"
    : s;
};
const oneLine = (s, n = 140) => {
  s = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
};
const countLines = (s) =>
  s ? String(s).replace(/\n$/, "").split("\n").length : 0;
function rel(p, cwd) {
  if (typeof p !== "string") return "";
  if (cwd && p.startsWith(cwd + path.sep)) return p.slice(cwd.length + 1);
  return p.replace(os.homedir(), "~");
}

// How the CLI labels a tool call: `Bash  npm test`, `Read  core/main.cjs`, `blackseal.deliver`.
function toolName(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(name || "");
  return m ? m[1] + "." + m[2] : name || "tool";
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

// Diff summaries (+plus −minus and the lines) from Claude edits and Codex patches.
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
  /\[1m\]|-1m\b/i.test(model || "") ? 1000000 : 200000;

// ---------------------------------------------------------------- Claude Code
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
    // Print mode otherwise starts in manual mode and asks about every edit and command.
    // Auto mode matches the interactive CLI: routine actions run, and risky ones still
    // come to the user as a prompt in the chat.
    ...(base.includes("--permission-mode")
      ? []
      : ["--permission-mode", "auto"]),
    ...(fast ? ["--settings", JSON.stringify({ fastMode: true })] : []),
    ...(session ? ["--resume", session] : []),
    // Only new chats get a title; a resumed one keeps whatever it was named.
    ...(!session && title ? ["-n", title] : []),
  ];
}

// Maps streamed blocks and the final message blocks that repeat them to one id.
function claudeParser({ cwd, model, emit }) {
  const st = {
    blocks: new Map(),
    counts: new Map(),
    finals: new Map(),
    tools: new Map(),
    seen: new Map(), // message id → fresh tokens already reported
    streamed: false,
    window: contextWindow(model),
  };
  const key = (msg, type, counter) => {
    const k = msg + ":" + type;
    const n = counter.get(k) || 0;
    counter.set(k, n + 1);
    return k + ":" + n;
  };
  let msg = "";
  return function parse(e) {
    if (!e || typeof e !== "object") return;
    // Chats never run a status line, so this is their only report of plan usage.
    if (e.type === "rate_limit_event" && e.rate_limit_info)
      return emit("limits", e.rate_limit_info);
    if (e.type === "stream_event") {
      if (e.parent_tool_use_id) return;
      const ev = e.event || {};
      if (ev.type === "message_start") msg = ev.message?.id || msg;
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
        if (typeof e.model === "string" && /^[\w.:\[\]-]{1,80}$/.test(e.model))
          emit("model", e.model);
      } else if (e.subtype === "compact_boundary")
        emit("note", "Context compacted");
      else if (e.subtype === "status" && e.status === "compacting")
        emit("status", "Compacting conversation…");
      else if (e.subtype === "api_retry")
        emit("status", "Retrying after a provider error…");
      return;
    }
    if (e.type === "assistant") {
      // Subagent traffic stays inside its Task row, as in the CLI.
      if (e.parent_tool_use_id) return;
      const m = e.message || {};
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
      const u = m.usage;
      if (u) {
        // Claude repeats the same message's usage on every content block (thinking, text,
        // each tool_use). Report it once per message id: the first event counts as a model
        // call, later ones only add any growth in tokens and are marked as repeats.
        const fresh = (u.input_tokens || 0) + (u.output_tokens || 0);
        const before = m.id ? st.seen.get(m.id) : undefined;
        if (m.id) st.seen.set(m.id, Math.max(fresh, before || 0));
        emit("usage", {
          used:
            (u.input_tokens || 0) +
            (u.cache_read_input_tokens || 0) +
            (u.cache_creation_input_tokens || 0),
          // Uncached input plus output: what a turn adds beyond rereading cached context.
          fresh: before === undefined ? fresh : Math.max(0, fresh - before),
          ...(before !== undefined && { repeat: true }),
          window: st.window,
        });
      }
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
        const out = resultText(b.content);
        const tool = {
          id: b.tool_use_id,
          status: b.is_error ? "error" : "done",
          output: clip(out, 8000),
          lines: countLines(out),
        };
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
      if (typeof e.total_cost_usd === "number")
        emit("usage", { cost: e.total_cost_usd });
      const interrupted = e.subtype === "error_during_execution";
      st.streamed = false;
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
      const data = fs.readFileSync(file);
      if (data.length > 5e6) continue;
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
  // Messages sent mid-turn that miss the turn are run by the CLI as the next turn, so
  // the turn stays open until every sent message has been delivered (replayed).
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
  createInterface({ input: child.stdout }).on("line", (line) => {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (e.type === "control_request" && e.request?.subtype === "can_use_tool")
      asks.set(e.request_id, e.request);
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
  // Plan mode is Claude's "plan" permission mode; off returns to the launch mode.
  const launchMode = o.args.includes("--permission-mode")
    ? o.args[o.args.indexOf("--permission-mode") + 1]
    : "auto";
  s.setPlan = (on) =>
    write({
      type: "control_request",
      request_id: "mode-" + ++n,
      request: { subtype: "set_permission_mode", mode: on ? "plan" : launchMode },
    });
  s.answer = (id, allow) => {
    const r = asks.get(id);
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

// ---------------------------------------------------------------------- Codex
// Turns `-c key=value` and `--model` launch arguments into app-server overrides.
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
        tool.lines = countLines(out);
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
        const out = resultText(item.result.content);
        tool.output = clip(out, 8000);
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
    held = [];
  let seq = 0,
    thread = null,
    turn = null,
    lastTotal = null, // codex re-sends the same running total; count it once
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
  createInterface({ input: child.stdout }).on("line", (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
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
    // MCP tool approvals (and other MCP prompts) come as elicitations. A form that only
    // needs a yes/no is shown as a prompt; anything that needs typed input is declined.
    if (m.method === "mcpServer/elicitation/request") {
      const props = p.requestedSchema?.properties || {};
      const required = p.requestedSchema?.required || [];
      const content = {};
      for (const [k, v] of Object.entries(props))
        if (v?.default !== undefined) content[k] = v.default;
        else if (v?.type === "boolean") content[k] = true;
      if (p.mode !== "url" && required.every((k) => k in content)) {
        asks.set(m.id, { elicit: content });
        return s.emit("ask", {
          id: m.id,
          tool: p.serverName ? "mcp__" + p.serverName : "MCP",
          label: oneLine(p.message || "Use an MCP tool", 300),
          detail: "",
        });
      }
      return write({ id: m.id, result: { action: "decline" } });
    }
    // Extra sandbox access (another folder, the network) for this turn.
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
    // Other prompts (free-form questions) are declined rather than left hanging.
    write({
      id: m.id,
      error: {
        code: -32000,
        message:
          "Not supported in Blackseal chat. Use the interactive terminal.",
      },
    });
  }
  function steer(input) {
    const expected = turn;
    call("turn/steer", { threadId: thread, expectedTurnId: expected, input })
      // The turn ended before the message arrived: it starts the next turn instead.
      .catch(() => startTurn(input));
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
        // Uncached input plus output for this response, as for Claude.
        const fresh =
          Math.max(0, (u.last?.inputTokens || 0) - (u.last?.cachedInputTokens || 0)) +
          (u.last?.outputTokens || 0);
        // An unchanged running total is the same response reported again: emit only growth.
        const total = u.total?.totalTokens ?? null,
          repeat = total !== null && total === lastTotal;
        const delta = repeat ? Math.max(0, fresh - lastFresh) : fresh;
        if (total !== null) lastTotal = total;
        lastFresh = repeat ? Math.max(fresh, lastFresh) : fresh;
        return s.emit("usage", {
          used: u.last?.totalTokens ?? null,
          fresh: delta,
          ...(repeat && { repeat: true }),
          window: u.modelContextWindow ?? null,
        });
      }
      case "model/rerouted":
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
        for (const id of asks.keys()) s.emit("asked", { id });
        asks.clear();
        s.turnEnded();
        // A failed turn already reported its error through `error`.
        return s.emit("done", {
          stopped: t.status === "interrupted",
          error: null,
        });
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
    });
    write({ method: "initialized", params: {} });
    // The Codex equivalent of Claude's auto mode: work inside the workspace freely, ask
    // to go beyond it, and let Codex's reviewer decide routine requests so only risky
    // ones reach the user. Explicit sandbox or approval settings still win.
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
          // Codex plan mode is a collaboration mode, sent with every turn once used.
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
        if (r?.turn?.id && !turn) {
          turn = r.turn.id;
          while (held.length) steer(held.shift());
        }
      })
      .catch((e) => {
        if (!s.busy) return;
        s.turnEnded();
        s.emit("done", { stopped: false, error: oneLine(e.message, 600) });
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
    if (thread && turn)
      call("turn/interrupt", { threadId: thread, turnId: turn }).catch(
        () => {},
      );
    s.forceAfter(8000);
  };
  s.answer = (id, allow) => {
    const a = asks.get(id);
    if (!a) return;
    asks.delete(id);
    if (a.elicit)
      write({
        id,
        result: allow
          ? { action: "accept", content: a.elicit }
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
  s.close = () => {
    if (!s.ended) child.stdin.end();
    s.forceAfter(3000, true);
  };
  return s;
}

// Shared process bookkeeping: busy state, stderr tail, exit handling, forced stop.
// ---------------------------------------------------------------- Antigravity
// `agy -p= --input-format stream-json --output-format stream-json` keeps one process per
// conversation: each {"event":"user"} line on stdin runs a turn, and step_update events
// stream the reply and tool steps. A message sent mid-turn runs as the next turn, so the
// turn stays open until every sent message has had its result. Headless agy can't ask
// for approval: tools outside its auto mode are declined, and the reply says so.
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
  // Some builds report input_tokens excluding cache_read_tokens, others inclusive.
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
  const steps = new Map(),
    usageSeen = new Map(), // step id -> fresh tokens already counted
    unlanded = []; // sent texts agy hasn't picked up yet
  // A message has reached the model once agy starts a step for it; the composer only
  // gets back messages that never landed.
  const land = (n = 1) => {
    for (const text of unlanded.splice(0, n)) s.emit("landed", { text });
  };
  createInterface({ input: child.stdout }).on("line", (line) => {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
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
        if (!steps.has(id)) steps.set(id, true), land();
        return;
      }
      if (u.step_type === "agent_response") {
        if (u.thinking_delta) s.emit("think", { id: id + ":think", delta: u.thinking_delta });
        if (u.text_delta) s.emit("text", { id, delta: u.text_delta });
        if (u.state === "DONE" && u.usage) {
          const stats = agyUsage(u.usage, id);
          if (stats) {
            turnUsageSeen = true;
            // agy can report DONE for the same step more than once: count the step once.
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
          s.emit("tool", {
            id,
            name,
            label: agyLabel(raw, params, o.cwd),
            status: failed ? "error" : done ? "done" : "running",
            ...(done || failed ? { output: clip(String(u.tool_info?.output ?? ""), 12000) } : {}),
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
      if (r.status === "SUCCESS") land();
      if (pending) return;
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
    // Images go as paths the agent can open with its own tools.
    const body = images.length ? text + "\n\nAttached: " + images.join(", ") : text;
    if (!s.ended)
      child.stdin.write(
        JSON.stringify({ event: "user", message: { role: "user", content: body } }) + "\n",
      );
    return { steered };
  };
  // No interrupt message in agy's stream protocol: Stop ends the process, and the
  // conversation resumes by id on the next message.
  s.interrupt = () => {
    if (!s.busy) return;
    s.stopping = true;
    child.kill("SIGINT");
    s.forceAfter(4000);
  };
  s.answer = () => {};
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
    // An interrupt that doesn't land in time ends the process; the conversation resumes later.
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
    stderr = (stderr + chunk).slice(-800);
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

// open({ provider, exe, args, cwd, env, session, model, effort, fast, notify, exit })
function open(o, launch = spawn) {
  if (o.provider === "claude") return openClaude(o, launch);
  if (o.provider === "codex") return openCodex(o, launch);
  if (o.provider === "antigravity") return openAntigravity(o, launch);
  throw Error("Choose a chat model.");
}

// One bounded turn on its own process, for consultations: the reply, then exit.
// notify("reply" | "error", text); finish(stopped) once. Returns { kill }.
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
        // An advisor has no one to approve tools, so every request is declined.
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
  codexItem,
  codexOverrides,
  describe,
  toolName,
  diffFromEdit,
  diffFromText,
};
