import type { Agent } from "../model.js";
import { $, esc, icon } from "../dom.js";
import { act, draw, go, region, seg } from "../app.js";
import { avatar, stateWord } from "../avatar.js";
import { chatOf } from "../chats.js";
import { dots } from "../format.js";
import { hint, symbols } from "../keys.js";
import { DEVICE } from "../system.js";
import { agent, call, current, desk, remember, ui } from "../store.js";
import { modelSummary } from "../models.js";

const TITLES: Record<string, string> = { inbox: "Inbox", activity: "Activity", notes: "Notes", usage: "Usage", workspace: "Workspace" };
const extras: Record<string, () => string> = {};
export const toolbarFor = (page: string, html: () => string) => (extras[page] = html);

function timeLeft(until: number) {
  const left = Math.max(0, until - Date.now());
  return Math.floor(left / 60000) + ":" + String(Math.floor((left % 60000) / 1000)).padStart(2, "0");
}
function controlPill() {
  const c = desk.control;
  if (!c) return "";
  const who = c.scope === "organization" ? "Your team" : agent(c.agent)?.name;
  const stopKey = symbols("Cmd+Shift+Esc");
  return `<button class="control-pill glass" data-act="stopControl" data-tip="Stop ${esc(DEVICE)} control" data-kbd="${stopKey}">${icon("mouse-pointer-2")}<span>${esc(who || "An agent")} can use your ${esc(DEVICE)}</span><time data-until="${c.until}">${timeLeft(c.until)}</time></button>`;
}
setInterval(() => {
  const time = $(".control-pill time");
  if (time) time.textContent = timeLeft(Number(time.dataset.until));
}, 1000);

function agentTitle(a: Agent) {
  const title = chatOf(a.id)?.chat.title || "New conversation";
  const sub = ["needs-you", "stopped"].includes(a.status) ? dots(a.role, stateWord(a)) : a.role || modelSummary(a);
  const branch = a.worktree
    ? `<button class="chip toolbar-branch" data-act="changes" data-id="${a.id}" data-tip="Review separate copy">${icon("git-branch")}<span>${esc(a.worktree.branch || "Separate copy")}</span></button>`
    : "";
  return `<button class="title-btn" data-key="title-${esc(a.id)}" data-act="agentMenu" data-id="${a.id}" aria-haspopup="menu">${avatar(a, "avatar--sm")}<span class="stack"><h1>${esc(a.name)}</h1><span class="sub">${esc(sub)}</span></span>${icon("chevrons-up-down", "chev-ud")}</button>
    ${a.chatty ? `<button class="popup popup--plain conv-title" data-act="history" data-tip="Conversations" aria-haspopup="menu"${hint("chats")}><span>${esc(title)}</span>${icon("chevrons-up-down")}</button>` : ""}${branch}`;
}
function agentTools(a: Agent) {
  const view = viewOf(a);
  const views = a.chatty
    ? seg("view", "view", [["chat", icon("message-circle"), 'data-tip="Conversation" aria-label="Conversation"'], ["terminal", icon("square-terminal"), `data-tip="Terminal" aria-label="Terminal"${hint("terminal")}`]], view, "seg--glass", "View") + '<span class="cap-sep"></span>'
    : "";
  return `<div class="capsule glass">${views}
    ${a.chatty ? `<button class="ib" data-act="changes" data-id="${a.id}" data-tip="Review changes" aria-label="Review changes">${icon("git-compare")}</button>` : ""}
    <button class="ib" data-go="workspace" data-tip="Show in Workspace" aria-label="Show in Workspace"${hint("grid")}>${icon("layout-grid")}</button>
    <button class="ib${ui.inspector ? " on" : ""}" data-act="inspector" data-tip="Agent info" aria-label="Agent info" aria-pressed="${ui.inspector}"${hint("inspector")}>${icon("info")}</button>
    <button class="ib" data-act="agentMore" data-id="${a.id}" data-tip="More" aria-label="More" aria-haspopup="menu">${icon("ellipsis")}</button>
  </div>`;
}
export const viewOf = (a: Agent) => (a.chatty ? ui.view[a.id] || "chat" : "terminal");

region(".toolbar", () => {
  const a = current();
  const title = a ? agentTitle(a) : TITLES[ui.page] ? `<h1>${TITLES[ui.page]}</h1>` : "";
  const side = extras[ui.page]?.() || "";
  return `<div class="toolbar-title">${title}</div><div class="spacer"></div>${controlPill()}${a ? agentTools(a) : side}`;
});
function setView(to: string) {
  const a = current();
  if (!a?.chatty) return;
  ui.view[a.id] = to;
  remember();
  draw();
}
const toggleInspector = () => {
  if (!current()) return;
  ui.inspector = !ui.inspector;
  if (ui.inspector) ui.docket = false;
  draw();
};
act({
  view: (t) => setView(t.dataset.v!),
  "key:terminal": () => {
    const a = current();
    if (a) setView(viewOf(a) === "chat" ? "terminal" : "chat");
  },
  inspector: toggleInspector,
  "key:inspector": toggleInspector,
  stopControl: () => call("revoke"),
  "key:closePanel": () => {
    const a = current();
    if (!a) return;
    ui.panels = ui.panels.filter((id) => id !== a.id);
    remember();
    go(ui.panels.length ? "workspace" : "home");
  },
});
