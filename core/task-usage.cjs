const fields = ["uncached", "cached", "output"];

function begin(state, agent, id, background, parentId) {
  const rows = state.taskUsage ??= [];
  const existing = rows.find((r) => r.id === id && r.agent === agent);
  if (existing) return existing;
  const doing = (state.docket || []).filter((d) => d.state === "doing" && d.who === agent);
  const row = {
    id, agent, background, at: Date.now(), docket: doing.length === 1 ? doing[0].id : null,
    requests: 0, calls: 0, measured: 0, bytes: 0, lines: 0,
  };
  if (parentId && parentId !== id) {
    const parent = rows.find(r => r.id === parentId);
    row.rootId = parent?.rootId || parentId;
    if (parent) row.docket = parent.docket;
  }
  rows.unshift(row);
  if (rows.length > 200) rows.length = 200;
  return row;
}

function record(session, kind, value) {
  const row = session.turn?.task;
  if (!row) return;
  if (kind === "usage" && value.request) {
    const { request } = value;
    const seen = session.requests ??= new Map();
    const previous = seen.get(request.id);
    const target = previous?.row || row;
    if (!previous) target.requests++;
    const counts = previous?.counts || {};
    for (const field of fields) {
      const n = request[field];
      if (!Number.isFinite(n) || n < 0) {
        if (counts[field] === undefined) target[field] = null;
        continue;
      }
      const old = counts[field] || 0;
      if (target[field] !== null) target[field] = (target[field] || 0) + Math.max(0, n - old);
      counts[field] = Math.max(n, old);
    }
    if (request.id != null) seen.set(request.id, { row: target, counts });
    if (seen.size > 1024) seen.delete(seen.keys().next().value);
  }
  if (kind === "tool" && value.id != null) {
    const tools = session.turn.tools ??= new Map();
    if (!tools.has(value.id)) {
      row.calls++;
      tools.set(value.id, { row, measured: false });
    }
    const call = tools.get(value.id);
    if (!call.measured && Number.isFinite(value.bytes) && Number.isFinite(value.lines)) {
      call.measured = true;
      call.row.measured++;
      call.row.bytes += value.bytes;
      call.row.lines += value.lines;
    }
  }
}

module.exports = { begin, record };
