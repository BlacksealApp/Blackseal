(function (root, make) {
  if (typeof module === "object" && module.exports) module.exports = make();
  else root.Transcript = make();
})(typeof self === "undefined" ? this : self, function () {
  const OUTPUT_CHARS = 12000;
  const STREAMED = new Set(["text", "think", "tool"]);

  function create(saved = {}) {
    const t = {
      items: saved.items || [],
      asks: saved.asks || [],
      todos: saved.todos || null,
      usage: saved.usage || null,
      model: saved.model || null,
      status: saved.status || "",
      busy: !!saved.busy,
      startedAt: saved.startedAt || null,
      count: saved.count || 0,
    };
    const open = new Map();
    for (const it of t.items) if (STREAMED.has(it.kind)) open.set(it.kind + ":" + it.id, it);
    Object.defineProperty(t, "open", { value: open, enumerable: false });
    return t;
  }

  function add(t, item, at) {
    item.key ||= "n" + ++t.count;
    item.at ??= at;
    t.items.push(item);
    if (STREAMED.has(item.kind)) t.open.set(item.kind + ":" + item.id, item);
    return item;
  }
  const running = (t, kind) => t.items.filter((it) => it.kind === kind && it.status === "running");

  const CHANGES = {
    user(t, v, at) {
      return [add(t, { kind: "user", ...v }, at)];
    },
    landed(t, v) {
      const it = t.items.find((x) => x.kind === "user" && x.key === v.key);
      if (it) it.pending = false;
      return it ? [it] : [];
    },
    returned(t, v) {
      const keys = new Set(v.keys);
      t.items = t.items.filter((x) => x.kind !== "user" || !keys.has(x.key));
      return null;
    },
    text(t, v, at) {
      const it = t.open.get("text:" + v.id) || add(t, { kind: "text", id: v.id, text: "" }, at);
      if (v.text != null) it.text = v.text;
      else it.text += v.delta || "";
      it.streaming = v.text == null;
      return [it];
    },
    think(t, v, at) {
      const it = t.open.get("think:" + v.id) || add(t, { kind: "think", id: v.id, text: "" }, at);
      if (v.text) it.text = v.text;
      else it.text += v.delta || "";
      if (v.sealed) it.sealed = true;
      if (v.ms != null) it.ms = v.ms;
      if (v.done) it.done = true;
      return [it];
    },
    tool(t, v, at) {
      const known = t.open.get("tool:" + v.id);
      if (!known && !v.name) return [];
      const it = known || add(t, { kind: "tool", id: v.id, name: v.name, label: "", status: "running" }, at);
      const { append, id, ...rest } = v;
      for (const [k, value] of Object.entries(rest))
        if (value !== undefined && !(k === "label" && !value)) it[k] = value;
      if (append) it.output = ((it.output || "") + append).slice(-OUTPUT_CHARS).replace(/^[\uDC00-\uDFFF]/, "");
      return [it];
    },
    todos(t, v) {
      t.todos = v;
      return [];
    },
    ask(t, v) {
      if (!t.asks.some((a) => a.id === v.id)) t.asks.push(v);
      return [];
    },
    asked(t, v) {
      t.asks = t.asks.filter((a) => a.id !== v.id);
      return [];
    },
    usage(t, v) {
      t.usage = { ...t.usage, ...Object.fromEntries(Object.entries(v).filter(([, x]) => x != null)) };
      return [];
    },
    model(t, v) {
      t.model = v;
      return [];
    },
    status(t, v) {
      t.status = v;
      return [];
    },
    mail(t, v, at) {
      return [add(t, { ...v, kind: "mail" }, at)];
    },
    note(t, v, at) {
      return [add(t, { kind: "note", text: v }, at)];
    },
    error(t, v, at) {
      t.status = "";
      return [add(t, { kind: "error", text: v }, at)];
    },
    start(t, v, at) {
      t.busy = true;
      t.startedAt = at;
      t.status = "";
      t.todos = null;
      return [];
    },
    turn(t, v, at) {
      return [add(t, { kind: "turn", ms: v?.ms ?? null }, at)];
    },
    done(t, v, at) {
      const changed = [];
      for (const it of t.items)
        if ((it.kind === "think" && !it.done) || (it.kind === "text" && it.streaming)) {
          if (it.kind === "think") {
            it.done = true;
            it.ms ??= Math.max(0, at - it.at);
          } else it.streaming = false;
          changed.push(it);
        }
      for (const it of running(t, "tool")) {
        it.status = v?.stopped ? "stopped" : "done";
        changed.push(it);
      }
      if (v?.error) changed.push(add(t, { kind: "error", text: v.error }, at));
      if (v?.stopped) changed.push(add(t, { kind: "note", text: "Stopped" }, at));
      if (t.startedAt) changed.push(add(t, { kind: "turn", ms: at - t.startedAt }, at));
      t.busy = false;
      t.startedAt = null;
      t.asks = [];
      t.status = "";
      return changed;
    },
  };

  function apply(t, kind, value, at = Date.now()) {
    const change = CHANGES[kind];
    return change ? change(t, value, at) : [];
  }
  function fromEvents(events, extra = {}) {
    const t = create(extra);
    for (const e of events) apply(t, e.kind, e.value, e.at ?? null);
    for (const it of t.items) {
      if (it.kind === "text") it.streaming = false;
      if (it.kind === "think") it.done = true;
    }
    return t;
  }
  return { create, apply, fromEvents };
});
