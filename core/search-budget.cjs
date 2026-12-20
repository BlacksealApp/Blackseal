const { randomUUID, createHash } = require("node:crypto");

const limit = 16000;
const states = new WeakMap();
const size = value => JSON.stringify(value).length;
const key = row => JSON.stringify([row.file, row.line, row.id, row.n]);

function run(owner, name, args, execute) {
  let state = states.get(owner);
  if (!state) {
    state = { left: limit, pending: new Map(), queue: Promise.resolve() };
    states.set(owner, state);
  }
  const operation = state.queue.then(async () => {
    const { cursor, ...params } = args;
    const signature = createHash("sha256").update(JSON.stringify([name, Object.entries(params).sort()])).digest("hex");
    const page = cursor == null ? { signature, seen: new Set(), start: 0 } : state.pending.get(cursor);
    if (page?.signature !== signature) throw Error("Invalid continuation. Repeat the original arguments in the same request.");
    if (cursor != null) {
      state.pending.delete(cursor);
      if (page.refill) state.left = limit;
    }
    function next(result, refill) {
      const cursor = randomUUID();
      page.refill = refill;
      state.pending.set(cursor, page);
      if (state.pending.size > 12) state.pending.delete(state.pending.keys().next().value);
      return { ...result, cursor, hint: "Repeat the same arguments with this cursor to continue." };
    }
    const pause = () => next({ paused: true }, true);
    if (state.left < 512) return pause();
    page.advance = 0;
    const result = await execute(page, state.left);
    const field = ["hits", "matches", "messages", "tests"].find(k => Array.isArray(result[k]));
    const rows = field ? result[field] : Array.isArray(result) ? result : null;
    if (!rows) {
      const cost = size(result);
      if (cost > limit) throw Error("Result too large. Request fewer lines.");
      if (cost > state.left) return pause();
      state.left -= cost;
      return result;
    }
    const items = field ? result : { conversations: rows };
    const list = field || "conversations";
    const selected = [];
    let remaining = state.left - size({ ...items, [list]: [] }) - 200;
    let cut = false;
    for (const row of rows) {
      const id = typeof row === "string" ? row : key(row);
      if (page.seen.has(id)) continue;
      remaining -= size(row) + 1;
      if (remaining < 0) {
        cut = true;
        break;
      }
      selected.push(row);
      page.seen.add(id);
    }
    if ((cut || remaining < 0) && !selected.length) {
      if (state.left === limit) throw Error("Result too large. Narrow the requested range.");
      return pause();
    }
    let out = { ...items, [list]: selected };
    if (field === "messages" && selected.length) {
      out.from = selected[0].n;
      out.to = selected.at(-1).n;
    }
    if (cut || result.partial || result.more) {
      if (!cut && page.advance) {
        page.start = page.advance;
        page.advance = 0;
        page.seen.clear();
      }
      out = next(out, cut);
    } else if (!field) out = selected;
    state.left -= size(out);
    return out;
  });
  state.queue = operation.catch(() => {});
  return operation;
}

module.exports = { run, key };
