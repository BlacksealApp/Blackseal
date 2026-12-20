import { esc } from "./dom.js";
import { agent, desk } from "./store.js";

const number = (n) => Number.isFinite(n) ? n.toLocaleString() : "unknown";

function breakdown(t) {
  const name = agent(t.agent)?.name || "Deleted agent";
  const title = [name, t.background ? "Background" : "Request", ...[...new Set([...(t.links || []), t.docket])].filter(Boolean).map(id => "#" + id), new Date(t.at).toLocaleString()].filter(Boolean).join(" · ");
  const volume = t.measured ? `${number(t.bytes)} bytes · ${number(t.lines)} lines` : "unknown";
  return `<details data-key="task-${esc(t.id)}"><summary>${esc(title)}</summary>
    <div>Tokens · ${number(t.uncached)} uncached input · ${number(t.cached)} cached input · ${number(t.output)} output</div>
    <div>Model requests · ${number(t.requests || null)} · Tool calls · ${number(t.calls)}</div>
    <div>Tool output (${t.measured} of ${t.calls} measured) · ${volume}</div></details>`;
}

export function taskUsage(id) {
  const rows = (desk.taskUsage || []).filter((t) => id == null || t.docket === id || t.links?.includes(id));
  if (!rows.length) return "";
  return `<details class="task-usage${id == null ? " card" : ""}" data-key="tasks-${id ?? "all"}"><summary>${id == null ? "Recent task usage" : "Task usage"} (${rows.length})</summary>${rows.map(breakdown).join("")}</details>`;
}
