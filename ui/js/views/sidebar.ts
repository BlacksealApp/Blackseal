import type { Agent } from "../model.js";
import { DEVICE } from "../system.js";
import { esc, icon } from "../dom.js";
import { act, draw, go, region } from "../app.js";
import { avatar } from "../avatar.js";
import { ago, baseName, count } from "../format.js";
import { hint } from "../keys.js";
import { toast } from "../overlay.js";
import { agents, call, desk, openAgents, remember, reorderAgent, ui, unread } from "../store.js";

const DRAG_TYPE = "application/x-blackseal-agent";
let draggingId: string | null = null;

function statusLine(a: Agent) {
  if (a.status === "working") return `<span class="status working">${esc(a.activity || "Working")}</span>`;
  if (a.status === "needs-you") return `<span class="status needs">Needs you</span>`;
  if (a.status === "stopped") return `<span class="status stopped">Stopped</span>`;
  if (a.folder?.missing) return `<span class="status stopped">Folder missing</span>`;
  return `<span class="status">${a.last?.at ? "Finished " + esc(ago(a.last.at)) : "Ready"}</span>`;
}
const row = (a: Agent) => {
  const chosen = ui.page === "agent" && ui.agent === a.id;
  return `<div class="row row--agent${chosen ? " sel" : ""}" data-key="${a.id}" role="button" tabindex="0" draggable="true" data-agent="${a.id}" data-ctx="agent" aria-label="${esc(a.name)}"${chosen ? ' aria-current="page"' : ""}>${avatar(a, "avatar--md")}<span class="meta"><span class="name">${esc(a.name)}</span>${statusLine(a)}</span><span class="arc-acts"><button class="ib arc-split" data-act="openBeside" data-id="${a.id}" data-tip="Open in Workspace" aria-label="Open ${esc(a.name)} in Workspace">${icon("columns-2")}</button><button class="ib arc-close" data-act="closePanel" data-id="${a.id}" data-tip="Close" aria-label="Close ${esc(a.name)}">${icon("x")}</button></span></div>`;
};
const closedRow = (a: Agent) =>
  `<div class="row row--agent row--closed" data-key="closed-${a.id}" role="button" tabindex="0" data-agent="${a.id}" data-ctx="agent" aria-label="Reopen ${esc(a.name)}">${avatar(a, "avatar--md", { still: true })}<span class="meta"><span class="name">${esc(a.name)}</span>${statusLine(a)}</span><button class="ib arc-reopen" data-act="reopenAgent" data-id="${a.id}" data-tip="Show in Sidebar" aria-label="Show ${esc(a.name)} in Sidebar">${icon("plus")}</button></div>`;
export const PLACES: [string, string, string, string][] = [
  ["home", "house", "Home", "home"],
  ["inbox", "inbox", "Inbox", "mail"],
  ["notes", "notebook", "Notes", "brain"],
  ["usage", "chart-no-axes-column", "Usage", "usage"],
];
region(".sidebar", () => {
  const places = PLACES.map(([id, art, label, key]) => {
    const n = id === "inbox" ? unread() : 0;
    const chosen = ui.page === id;
    return `<button class="arc-fav${chosen ? " sel" : ""}" data-go="${id}"${hint(key)}${chosen ? ' aria-current="page"' : ""}>${icon(art)}<span>${label}</span>${n ? `<span class="arc-badge" aria-label="${count(n, "new item")}">${n}</span>` : ""}</button>`;
  }).join("");
  const team = agents(),
    open = team.filter((a) => ui.panels.includes(a.id)),
    closed = team.filter((a) => !ui.panels.includes(a.id)),
    live = team.filter((a) => a.status === "working").length,
    closedNeeds = closed.filter((a) => a.status === "needs-you").length;
  const folder = desk.workspace.focusProject ? baseName(desk.workspace.folder) : "Organization";
  const closedBlock = closed.length
    ? `<button type="button" class="side-closed-toggle" data-act="toggleClosed" aria-expanded="${ui.closedOpen}">${icon(ui.closedOpen ? "chevron-down" : "chevron-right")}<span>Closed</span><span class="side-closed-count">${closed.length}</span>${closedNeeds ? `<span class="side-closed-dot" aria-label="${count(closedNeeds, "agent")} needs you"></span>` : ""}</button>${ui.closedOpen ? `<div class="side-closed-list">${closed.map(closedRow).join("")}</div>` : ""}`
    : "";
  const list = !team.length
    ? `<button class="row" data-act="newAgent">${icon("plus")}<span class="name">New Agent…</span></button>`
    : open.map(row).join("");
  return `<div class="sidebar-top"></div>
    <div class="sidebar-scroll">
      <button class="side-search" data-act="palette"${hint("commands")}>${icon("search")}<span>Search</span></button>
      <div class="arc-favs">${places}</div>
      <button class="row arc-activity${ui.page === "workspace" ? " sel" : ""}" data-go="workspace"${hint("grid")}${ui.page === "workspace" ? ' aria-current="page"' : ""}>${icon("layout-grid")}<span class="name">Workspace</span></button>
      <button class="row arc-activity${ui.page === "activity" ? " sel" : ""}" data-go="activity">${icon("arrow-left-right")}<span class="name">Activity</span>${live ? `<span class="arc-live" aria-label="${count(live, "agent")} working">${live}</span>` : ""}</button>
      <div class="side-section"><span>Team</span><span class="sec-acts"><button class="ib" data-act="newAgent" data-tip="New Agent" aria-label="New Agent"${hint("newAgent")}>${icon("plus")}</button></span></div>
      ${list}
      ${closedBlock}
    </div>
    <div class="sidebar-foot arc-foot">
      <button class="arc-space-label" data-act="folderMenu" data-tip="Switch Working Folder">${icon("folder")}<span class="name">${esc(folder)}</span>${icon("chevrons-up-down", "chev-ud")}</button>
      <button class="ib foot-awake${desk.prefs.keepAwake ? " on" : ""}" data-act="toggleAwake" data-tip="Keep Awake: ${desk.prefs.keepAwake ? "On" : "Off"}" aria-label="Keep This ${DEVICE} Awake" aria-pressed="${!!desk.prefs.keepAwake}">${icon("coffee")}</button>
      <button class="ib foot-gear" data-act="settings" data-tip="Settings" aria-label="Settings"${hint("settings")}>${icon("settings")}</button>
    </div>`;
});
function clearMarks() {
  document.querySelectorAll(".sidebar .row--agent").forEach((el) => {
    el.classList.remove("is-dragging", "drop-before", "drop-after");
  });
}
document.addEventListener("dragstart", (e) => {
  const target = (e.target as Element).closest?.<HTMLElement>(".sidebar .row--agent[draggable='true']");
  if (!target?.dataset.agent || !e.dataTransfer) return;
  draggingId = target.dataset.agent;
  e.dataTransfer.setData(DRAG_TYPE, draggingId);
  e.dataTransfer.effectAllowed = "move";
  target.classList.add("is-dragging");
});
document.addEventListener("dragover", (e) => {
  if (!draggingId) return;
  const over = (e.target as Element).closest?.<HTMLElement>(".sidebar .row--agent[draggable='true']");
  if (!over || over.dataset.agent === draggingId) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  const rect = over.getBoundingClientRect();
  const after = e.clientY > rect.top + rect.height / 2;
  document.querySelectorAll(".sidebar .row--agent").forEach((el) => el.classList.remove("drop-before", "drop-after"));
  over.classList.add(after ? "drop-after" : "drop-before");
});
document.addEventListener("drop", (e) => {
  if (!draggingId) return;
  const from = draggingId;
  const over = (e.target as Element).closest?.<HTMLElement>(".sidebar .row--agent[draggable='true']");
  draggingId = null;
  clearMarks();
  if (!over?.dataset.agent || over.dataset.agent === from) return;
  e.preventDefault();
  const rect = over.getBoundingClientRect();
  const after = e.clientY > rect.top + rect.height / 2;
  reorderAgent(from, over.dataset.agent, after);
  toast("Order saved", { icon: "check" });
});
document.addEventListener("dragend", () => {
  if (!draggingId) return;
  draggingId = null;
  clearMarks();
});
export function showSidebar() {
  document.querySelector(".window")!.classList.toggle("sidebar-hidden", ui.sidebarHidden);
}
function toggleSidebar() {
  ui.sidebarHidden = !ui.sidebarHidden;
  remember();
  showSidebar();
}
act({
  async toggleAwake() {
    const on = !desk.prefs.keepAwake;
    await call("pref", { key: "keepAwake", value: on });
    toast(on ? `Your ${DEVICE} stays awake while agents work` : "Keep Awake is off", { icon: "coffee" });
  },
  toggleClosed() {
    ui.closedOpen = !ui.closedOpen;
    remember();
    draw();
  },
  toggleSidebar,
  "key:sidebar": toggleSidebar,
  "key:home": () => go("home"),
  "key:mail": () => go("inbox"),
  "key:brain": () => go("notes"),
  "key:usage": () => go("usage"),
  "key:grid": () => go("workspace"),
  "key:agentNumber": (_, e) => {
    const a = openAgents()[Number((e as KeyboardEvent).code.slice(-1)) - 1];
    if (a) go("agent", a.id);
  },
});
