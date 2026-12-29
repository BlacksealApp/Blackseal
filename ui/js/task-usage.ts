import type { TaskUsage } from "./model.js";
import { esc } from "./dom.js";
import { agent, desk } from "./store.js";

const number = (n: number | null | undefined) => Number.isFinite(n) ? n!.toLocaleString() : "unknown";

function linkedUsage(t: TaskUsage) {
  if (t.rootId) return "";
  const rows = (desk.taskUsage || []).filter(row => row.id === t.id || row.rootId === t.id);
  if (rows.length < 2) return "";
  const sum = (key: "uncached" | "cached" | "output" | "requests" | "calls") => number(rows.every(row => Number.isFinite(row[key])) ? rows.reduce((n, row) => n + row[key]!, 0) : null);
  return `<div>Including linked work · ${rows.length} recorded ${rows.length === 1 ? "turn" : "turns"} · ${sum("requests")} model requests · ${sum("calls")} tool calls</div>
    <div>Combined recorded tokens · ${sum("uncached")} uncached input · ${sum("cached")} cached input · ${sum("output")} output</div>`;
}

function breakdown(t: TaskUsage) {
  const name = agent(t.agent)?.name || "Deleted agent";
  const title = [name, t.background ? "Background" : "Request", ...[...new Set([...(t.links || []), t.docket])].filter(Boolean).map(id => "#" + id), new Date(t.at).toLocaleString()].filter(Boolean).join(" · ");
  const volume = t.measured ? `${number(t.bytes)} bytes · ${number(t.lines)} lines` : "unknown";
  const allKnown = [t.uncached, t.cached, t.output].every((n) => Number.isFinite(n));
  return `<details data-key="task-${esc(t.id)}"><summary>${esc(title)}</summary>
    <div>${allKnown ? "Recorded tokens" : "Tokens"} · ${number(t.uncached)} uncached input · ${number(t.cached)} cached input · ${number(t.output)} output</div>
    <div>Model requests · ${number(t.requests || null)} · Tool calls · ${number(t.calls)}</div>
    <div>Tool output (${t.measured} of ${t.calls} measured) · ${volume}</div>${linkedUsage(t)}</details>`;
}

export function taskUsage(id?: number | null) {
  const rows = (desk.taskUsage || []).filter((t) => id == null || t.docket === id || t.links?.includes(id!));
  if (!rows.length) return "";
  return `<details class="task-usage${id == null ? " card" : ""}" data-key="tasks-${id ?? "all"}"><summary>${id == null ? "Recent task usage" : "Task usage"} (${rows.length}) · Recorded</summary>${rows.map(breakdown).join("")}</details>`;
}
