// Incremental, local-only accounting. Never scan old conversations for message bodies.
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const home = os.homedir();
function files(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true });
  } catch {
    return [];
  }
}
function day(t) {
  return [
    t.getFullYear(),
    String(t.getMonth() + 1).padStart(2, "0"),
    String(t.getDate()).padStart(2, "0"),
  ].join("/");
}
function meter(deliver, notify, opts = {}) {
  const started = Date.now(),
    cursors = new Map(),
    ids = new Set();
  const stats = {
    since: started,
    codex: { input: 0, cached: 0, output: 0, calls: 0 },
    claude: { input: 0, cached: 0, output: 0, calls: 0 },
    gemini: { input: 0, cached: 0, output: 0, calls: 0 },
  };
  function ingest(provider, d, c) {
    const ts = Date.parse(d.timestamp);
    if (provider === "codex" && d.type === "session_meta") {
      c.cwd = d.payload?.cwd;
      return;
    }
    if (!Number.isFinite(ts) || ts < started) return;
    const bucket = stats[provider];
    if (!bucket) return;
    if (provider === "codex") {
      const p = d.payload || {};
      if (d.type !== "event_msg") return;
      if (p.type !== "token_count") return;
      if (p.rate_limits?.primary)
        bucket.limits = {
          primary: p.rate_limits.primary,
          secondary: p.rate_limits.secondary,
          at: ts,
        };
      const u = p.info?.last_token_usage,
        total = p.info?.total_token_usage?.total_tokens;
      if (!u || (total != null && total === c.last)) return;
      c.last = total;
      bucket.input += u.input_tokens || 0;
      bucket.cached += u.cached_input_tokens || 0;
      bucket.output += u.output_tokens || 0;
    } else if (provider === "claude") {
      const m = d.message,
        u = m?.usage;
      if (d.type !== "assistant" || !u || !m.id || ids.has(m.id)) return;
      ids.add(m.id);
      bucket.input +=
        (u.input_tokens || 0) +
        (u.cache_read_input_tokens || 0) +
        (u.cache_creation_input_tokens || 0);
      bucket.cached += u.cache_read_input_tokens || 0;
      bucket.output += u.output_tokens || 0;
    } else if (provider === "gemini") {
      const id = d.id || null;
      if (id && ids.has("g:" + id)) return;
      let input = 0,
        cached = 0,
        output = 0;
      if (d.type === "gemini" && d.tokens && typeof d.tokens === "object") {
        input = Number(d.tokens.input) || 0;
        cached = Number(d.tokens.cached) || 0;
        output = (Number(d.tokens.output) || 0) + (Number(d.tokens.thoughts) || 0);
      } else if (d.provider === "gemini" || d.kind === "gemini_usage") {
        input = Number(d.input) || 0;
        cached = Number(d.cached) || 0;
        output = Number(d.output) || 0;
      } else return;
      if (!input && !output) return;
      if (id) ids.add("g:" + id);
      bucket.input += input;
      bucket.cached += Math.min(cached, input);
      bucket.output += output;
    }
    bucket.calls++;
  }
  function scan(p, provider) {
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      return;
    }
    if (st.mtimeMs < started) return;
    const c = cursors.get(p) || {
      pos: 0,
      rest: "",
      decoder: new (require("node:string_decoder").StringDecoder)(),
    };
    if (st.size <= c.pos) return;
    const fd = fs.openSync(p, "r");
    try {
      const b = Buffer.alloc(Math.min(4 * 1024 * 1024, st.size - c.pos));
      const n = fs.readSync(fd, b, 0, b.length, c.pos);
      c.pos += n;
      const rows = (c.rest + c.decoder.write(b.subarray(0, n))).split("\n");
      c.rest = rows.pop();
      for (const line of rows) {
        try {
          ingest(provider, JSON.parse(line), c);
        } catch {}
      }
      cursors.set(p, c);
    } finally {
      fs.closeSync(fd);
    }
  }
  function tick() {
    const codex = path.join(
      process.env.CODEX_HOME || path.join(home, ".codex"),
      "sessions",
    );
    const claude = path.join(
      process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
      "projects",
    );
    for (const date of new Set([
      day(new Date()),
      day(new Date(Date.now() - 86400000)),
      day(new Date(Date.now() + 86400000)),
    ])) {
      const root = path.join(codex, date);
      for (const f of files(root))
        if (f.name.endsWith(".jsonl"))
          try {
            scan(path.join(root, f.name), "codex");
          } catch {}
    }
    for (const dir of files(claude))
      if (dir.isDirectory()) {
        const root = path.join(claude, dir.name);
        for (const f of files(root))
          if (f.name.endsWith(".jsonl"))
            try {
              scan(path.join(root, f.name), "claude");
            } catch {}
      }
    if (opts.geminiFile)
      try {
        scan(opts.geminiFile, "gemini");
      } catch {}
    const geminiTmp = path.join(home, ".gemini", "tmp");
    for (const dir of files(geminiTmp))
      if (dir.isDirectory()) {
        const chats = path.join(geminiTmp, dir.name, "chats");
        for (const f of files(chats))
          if (f.name.endsWith(".jsonl"))
            try {
              scan(path.join(chats, f.name), "gemini");
            } catch {}
      }
    notify(stats);
  }
  return { tick, stats, ingest };
}
module.exports = { meter };
