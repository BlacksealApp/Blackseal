import type { Agent } from "../model.js";
import type { AgentFolder } from "../store.js";
import { DEVICE } from "../system.js";
import { $, esc, icon } from "../dom.js";
import { act, draw, go, region } from "../app.js";
import { avatar } from "../avatar.js";
import { ago, baseName, count } from "../format.js";
import { hint, kbd } from "../keys.js";
import { at, closeLayers, menu, sheet, toast } from "../overlay.js";
import { agents, call, createAgentFolder, deleteAgentFolder, desk, moveAgentToFolder, openAgents, releaseInfo, remember, renameAgentFolder, reorderAgent, reorderFolder, toggleAgentFolder, ui, unread } from "../store.js";

const DRAG_TYPE = "application/x-blackseal-agent";
const FOLDER_DRAG_TYPE = "application/x-blackseal-folder";
let draggingId: string | null = null;
let draggingFolderId: string | null = null;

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
  `<div class="row row--agent row--closed" data-key="closed-${a.id}" role="button" tabindex="0" draggable="true" data-act="reopenAgent" data-id="${a.id}" data-agent="${a.id}" data-ctx="agent" aria-label="Reopen ${esc(a.name)}">${avatar(a, "avatar--md", { still: true })}<span class="meta"><span class="name">${esc(a.name)}</span>${statusLine(a)}</span></div>`;
const folderBlock = (f: AgentFolder, members: Agent[]) => {
  const open = f.open !== false;
  const needs = members.filter((a) => a.status === "needs-you").length;
  const busy = members.filter((a) => a.status === "working").length;
  const badge = needs ? `<span class="side-folder-dot needs" aria-label="${count(needs, "agent")} needs you"></span>` : busy ? `<span class="side-folder-dot live" aria-label="${count(busy, "agent")} working"></span>` : "";
  const body = members.map((a) => (ui.panels.includes(a.id) ? row(a) : closedRow(a))).join("") || `<div class="side-folder-empty">Drag agents here</div>`;
  return `<div class="side-folder" data-key="folder-${f.id}"><button type="button" class="side-folder-head" draggable="true" data-act="toggleAgentFolder" data-folder="${f.id}" data-ctx="folder" aria-expanded="${open}">${icon(open ? "chevron-down" : "chevron-right", "sf-chev")}${icon(open ? "folder-open" : "folder", "sf-ic")}<span class="sf-name">${esc(f.name)}</span>${badge}<span class="side-folder-count">${members.length}</span></button>${open ? `<div class="side-folder-body">${body}</div>` : ""}</div>`;
};
export const PLACES: [string, string, string, string][] = [
  ["home", "house", "Home", "home"],
  ["inbox", "inbox", "Inbox", "mail"],
  ["notes", "notebook", "Notes", "brain"],
  ["usage", "chart-no-axes-column", "Usage", "usage"],
];
const NAV: [string, string, string, string?][] = [
  ["home", "house", "Home", "home"],
  ["inbox", "inbox", "Inbox", "mail"],
  ["workspace", "layout-grid", "Workspace", "grid"],
  ["notes", "notebook", "Notes", "brain"],
  ["activity", "arrow-left-right", "Activity"],
  ["usage", "chart-no-axes-column", "Usage", "usage"],
];
region(".sidebar", () => {
  const team = agents(),
    live = team.filter((a) => a.status === "working").length,
    foldered = new Set(ui.agentFolders.flatMap((f) => f.agents)),
    closed = team.filter((a) => !ui.panels.includes(a.id) && !foldered.has(a.id)),
    closedNeeds = closed.filter((a) => a.status === "needs-you").length;
  const nav = NAV.map(([id, art, label, key]) => {
    const chosen = ui.page === id;
    const badge = id === "inbox" && unread()
      ? `<span class="arc-badge" aria-label="${count(unread(), "new item")}">${unread()}</span>`
      : id === "activity" && live
        ? `<span class="arc-live" aria-label="${count(live, "agent")} working">${live}</span>`
        : "";
    return `<button class="side-nav-row${chosen ? " sel" : ""}" data-go="${id}"${key ? hint(key) : ""}${chosen ? ' aria-current="page"' : ""}>${icon(art)}<span class="name">${label}</span>${badge}</button>`;
  }).join("");
  const folderHtml = ui.agentFolders.map((f) => {
    const set = new Set(f.agents);
    return folderBlock(f, team.filter((a) => set.has(a.id)));
  }).join("");
  const ungrouped = team.filter((a) => ui.panels.includes(a.id) && !foldered.has(a.id));
  const folder = desk.workspace.focusProject ? baseName(desk.workspace.folder) : "Organization";
  const closedBlock = closed.length
    ? `<button type="button" class="side-closed-toggle" data-act="toggleClosed" aria-expanded="${ui.closedOpen}">${icon(ui.closedOpen ? "chevron-down" : "chevron-right")}<span>Closed</span><span class="side-closed-count">${closed.length}</span>${closedNeeds ? `<span class="side-closed-dot" aria-label="${count(closedNeeds, "agent")} needs you"></span>` : ""}</button>${ui.closedOpen ? `<div class="side-closed-list">${closed.map(closedRow).join("")}</div>` : ""}`
    : "";
  const list = !team.length
    ? `<button class="row" data-act="newAgent">${icon("plus")}<span class="name">New agent</span></button>`
    : folderHtml + ungrouped.map(row).join("");
  const searchKey = kbd("commands");
  return `<div class="sidebar-top"></div>
    <div class="sidebar-scroll">
      <button class="side-search" data-act="palette"${hint("commands")}>${icon("search")}<span>Search</span>${searchKey ? `<kbd>${esc(searchKey)}</kbd>` : ""}</button>
      <div class="side-nav">${nav}</div>
      <div class="side-div" aria-hidden="true"></div>
      <div class="side-section" data-drop="ungrouped"><span>Team</span><span class="sec-acts"><button class="ib" data-act="newAgentFolder" data-tip="New folder" aria-label="New folder">${icon("folder-plus")}</button><button class="ib" data-act="newAgent" data-tip="New agent" aria-label="New agent"${hint("newAgent")}>${icon("plus")}</button></span></div>
      <div class="side-team-scroll scroll">${list}${closedBlock}</div>
    </div>
    <div class="sidebar-foot arc-foot">
      <button class="arc-space-label" data-act="folderMenu" data-tip="Switch working folder">${icon("folder")}<span class="name">${esc(folder)}</span>${icon("chevrons-up-down", "chev-ud")}</button>
      <button class="ib foot-awake${desk.prefs.keepAwake ? " on" : ""}" data-act="toggleAwake" data-tip="Keep awake: ${desk.prefs.keepAwake ? "on" : "off"}" aria-label="Keep this ${DEVICE} awake" aria-pressed="${!!desk.prefs.keepAwake}">${icon("coffee")}</button>
      <button class="ib foot-gear${releaseInfo?.available ? " has-update" : ""}" data-act="settings" data-tip="${releaseInfo?.available ? esc("Update available: " + releaseInfo.latest) : "Settings"}" aria-label="${releaseInfo?.available ? "Settings, update available" : "Settings"}"${hint("settings")}>${icon("settings")}${releaseInfo?.available ? `<span class="upd-dot" aria-hidden="true"></span>` : ""}</button>
    </div>`;
});
export function promptFolder(title: string, initial: string, onSave: (name: string) => void) {
  const s = sheet(`<form class="sheet-body"><h2>${esc(title)}</h2><div class="field"><input name="name" value="${esc(initial)}" placeholder="e.g. Review" maxlength="40" aria-label="Folder name" spellcheck="false" autocomplete="off"></div></form><div class="sheet-foot"><button type="button" class="btn btn--wide" data-close>Cancel</button><button type="button" class="btn btn--primary btn--wide" data-save>${initial ? "Save" : "Create"}</button></div>`);
  const input = $<HTMLInputElement>("input", s)!;
  const save = () => {
    const value = input.value.trim();
    if (!value) return input.focus();
    onSave(value);
    s.close();
    draw();
  };
  $("[data-save]", s)!.addEventListener("click", save);
  $("form", s)!.addEventListener("submit", (e) => {
    e.preventDefault();
    save();
  });
  input.focus({ preventScroll: true });
  input.select();
}
function folderCtxMenu(folder: AgentFolder, e: MouseEvent) {
  menu(at(e.clientX, e.clientY), [
    { icon: "pencil", label: "Rename folder", run: () => promptFolder("Rename folder", folder.name, (name) => renameAgentFolder(folder.id, name)) },
    "-",
    { icon: "trash-2", label: "Delete folder", danger: true, run: () => {
      deleteAgentFolder(folder.id);
      draw();
      toast(`Removed “${folder.name}”`, { icon: "trash-2" });
    } },
  ]);
}
document.addEventListener("contextmenu", (e) => {
  const head = (e.target as Element).closest?.<HTMLElement>('[data-ctx="folder"]');
  if (!head) return;
  const folder = ui.agentFolders.find((f) => f.id === head.dataset.folder);
  if (!folder) return;
  e.preventDefault();
  folderCtxMenu(folder, e as MouseEvent);
});
function clearMarks() {
  document.querySelectorAll(".sidebar .row--agent, .sidebar .side-folder-head, .sidebar .side-section").forEach((el) => {
    el.classList.remove("is-dragging", "drop-before", "drop-after", "drop-into");
  });
}
document.addEventListener("dragstart", (e) => {
  const folderHead = (e.target as Element).closest?.<HTMLElement>(".sidebar .side-folder-head[draggable='true']");
  if (folderHead?.dataset.folder && e.dataTransfer) {
    draggingFolderId = folderHead.dataset.folder;
    draggingId = null;
    e.dataTransfer.setData(FOLDER_DRAG_TYPE, draggingFolderId);
    e.dataTransfer.effectAllowed = "move";
    folderHead.classList.add("is-dragging");
    return;
  }
  const target = (e.target as Element).closest?.<HTMLElement>(".sidebar .row--agent[draggable='true']");
  if (!target?.dataset.agent || !e.dataTransfer) return;
  draggingId = target.dataset.agent;
  draggingFolderId = null;
  e.dataTransfer.setData(DRAG_TYPE, draggingId);
  e.dataTransfer.effectAllowed = "move";
  target.classList.add("is-dragging");
});
document.addEventListener("dragover", (e) => {
  if (draggingFolderId) {
    const overFolder = (e.target as Element).closest?.<HTMLElement>(".sidebar .side-folder-head[data-folder]");
    if (!overFolder || overFolder.dataset.folder === draggingFolderId) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    const rect = overFolder.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    clearMarks();
    overFolder.classList.add(after ? "drop-after" : "drop-before");
    return;
  }
  if (!draggingId) return;
  const overFolder = (e.target as Element).closest?.<HTMLElement>(".sidebar .side-folder-head[data-folder]");
  if (overFolder) {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    clearMarks();
    overFolder.classList.add("drop-into");
    return;
  }
  const overTeam = (e.target as Element).closest?.<HTMLElement>('.sidebar .side-section[data-drop="ungrouped"]');
  if (overTeam) {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    clearMarks();
    overTeam.classList.add("drop-into");
    return;
  }
  const over = (e.target as Element).closest?.<HTMLElement>(".sidebar .row--agent[draggable='true']");
  if (!over || over.dataset.agent === draggingId) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  const rect = over.getBoundingClientRect();
  const after = e.clientY > rect.top + rect.height / 2;
  document.querySelectorAll(".sidebar .row--agent, .sidebar .side-folder-head, .sidebar .side-section").forEach((el) => el.classList.remove("drop-before", "drop-after", "drop-into"));
  over.classList.add(after ? "drop-after" : "drop-before");
});
document.addEventListener("drop", (e) => {
  if (draggingFolderId) {
    const from = draggingFolderId;
    const overFolder = (e.target as Element).closest?.<HTMLElement>(".sidebar .side-folder-head[data-folder]");
    draggingFolderId = null;
    clearMarks();
    if (!overFolder?.dataset.folder || overFolder.dataset.folder === from) return;
    e.preventDefault();
    const rect = overFolder.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    reorderFolder(from, overFolder.dataset.folder, after);
    draw();
    return;
  }
  if (!draggingId) return;
  const from = draggingId;
  const overFolder = (e.target as Element).closest?.<HTMLElement>(".sidebar .side-folder-head[data-folder]");
  const overTeam = (e.target as Element).closest?.<HTMLElement>('.sidebar .side-section[data-drop="ungrouped"]');
  const over = (e.target as Element).closest?.<HTMLElement>(".sidebar .row--agent[draggable='true']");
  draggingId = null;
  clearMarks();
  if (overFolder?.dataset.folder) {
    e.preventDefault();
    moveAgentToFolder(from, overFolder.dataset.folder);
    draw();
    return;
  }
  if (overTeam) {
    e.preventDefault();
    moveAgentToFolder(from, null);
    draw();
    return;
  }
  if (!over?.dataset.agent || over.dataset.agent === from) return;
  e.preventDefault();
  const rect = over.getBoundingClientRect();
  const after = e.clientY > rect.top + rect.height / 2;
  reorderAgent(from, over.dataset.agent, after);
  draw();
  toast("Order saved", { icon: "check" });
});
document.addEventListener("dragend", () => {
  if (!draggingId && !draggingFolderId) return;
  draggingId = null;
  draggingFolderId = null;
  clearMarks();
});
export function showSidebar() {
  document.querySelector(".window")!.classList.toggle("sidebar-hidden", ui.sidebarHidden);
}
function toggleSidebar() {
  closeLayers();
  ui.sidebarHidden = !ui.sidebarHidden;
  remember();
  showSidebar();
}
act({
  async toggleAwake() {
    const on = !desk.prefs.keepAwake;
    await call("pref", { key: "keepAwake", value: on });
    toast(on ? `Your ${DEVICE} stays awake while agents work` : "Keep awake is off", { icon: "coffee" });
  },
  newAgentFolder: () => promptFolder("New folder", "", (name) => createAgentFolder(name)),
  toggleAgentFolder: (t) => {
    toggleAgentFolder(t.dataset.folder!);
    draw();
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
