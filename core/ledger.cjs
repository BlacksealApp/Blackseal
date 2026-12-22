const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os"),
  { StringDecoder } = require("node:string_decoder");
const home = os.homedir();
const MAX_IDS = 5000;
const TAIL = 4 * 1024 * 1024;
const count = (n) => (typeof n === "number" ? n : 0);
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
  const remember = (key) => {
    ids.add(key);
    if (ids.size > MAX_IDS) ids.delete(ids.values().next().value);
  };
  const seen = new Set();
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
      bucket.input += count(u.input_tokens);
      bucket.cached += count(u.cached_input_tokens);
      bucket.output += count(u.output_tokens);
    } else if (provider === "claude") {
      const m = d.message,
        u = m?.usage;
      if (d.type !== "assistant" || !u || !m.id || ids.has(m.id)) return;
      remember(m.id);
      bucket.input +=
        count(u.input_tokens) +
        count(u.cache_read_input_tokens) +
        count(u.cache_creation_input_tokens);
      bucket.cached += count(u.cache_read_input_tokens);
      bucket.output += count(u.output_tokens);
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
      if (id) remember("g:" + id);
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
    seen.add(p);
    let c = cursors.get(p);
    if (!c) {
      c = {
        pos: Math.max(0, st.size - TAIL),
        rest: "",
        decoder: new StringDecoder("utf8"),
      };
      c.dropFirst = c.pos > 0;
    } else if (st.size < c.pos) {
      c = { pos: 0, rest: "", decoder: new StringDecoder("utf8"), dropFirst: false };
    }
    cursors.set(p, c);
    if (st.size <= c.pos) return;
    const fd = fs.openSync(p, "r");
    try {
      const b = Buffer.alloc(Math.min(TAIL, st.size - c.pos));
      const n = fs.readSync(fd, b, 0, b.length, c.pos);
      c.pos += n;
      const rows = (c.rest + c.decoder.write(b.subarray(0, n))).split("\n");
      c.rest = rows.pop();
      if (c.dropFirst) {
        rows.shift();
        c.dropFirst = false;
      }
      for (const line of rows) {
        try {
          ingest(provider, JSON.parse(line), c);
        } catch {}
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  function tick() {
    seen.clear();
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
    for (const p of cursors.keys()) if (!seen.has(p)) cursors.delete(p);
    notify(stats);
  }
  return { tick, stats, ingest };
}
module.exports = { meter };
