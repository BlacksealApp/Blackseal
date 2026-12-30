import type { Agent, Subagent } from "../model.js";
import { DEVICE } from "../system.js";
import { $, esc, icon, settingRow as li } from "../dom.js";
import { act, draw, region, seg } from "../app.js";
import { avatar } from "../avatar.js";
import { chatOf } from "../chats.js";
import { ago, compact, dots, when } from "../format.js";
import { closeLayers, confirm, menu, popover, toast } from "../overlay.js";
import { PROVIDERS, agent, call, current, desk, ui } from "../store.js";
import { LEVELS, ruleName } from "./agents.js";
import { effortName, effortOf, levelsOf, modelDisplayName, modelSummary } from "../models.js";
import { folderName, short } from "./folders.js";
import { openNote } from "./notes.js";

let tab = "info";
const popup = (text: string, action: string, id: string) => `<button class="popup" data-act="${action}" data-id="${id}" aria-haspopup="menu"><span>${esc(text)}</span>${icon("chevrons-up-down")}</button>`;
const link = (art: string, label: string, action: string, id: string) => `<button class="li link" data-act="${action}" data-id="${id}">${icon(art, "li-ic")}<span class="label"><b>${label}</b></span>${icon("chevron-right", "chev")}</button>`;

function facts(a: Agent, id: string) {
  const copy = a.worktree;
  const model = a.chatty ? li("Model", popup(modelDisplayName(a), "modelMenu", id)) : "";
  const effort = a.chatty && levelsOf(a).length ? li("Effort", popup(effortName(effortOf(a)), "effortMenu", id)) : "";
  return `<div class="list">${model}${effort}
      ${li(a.roles.length > 1 ? "Roles" : "Role", popup(a.role || "None", "roleMenu", id))}
      <div class="li"><span class="label"><b>Folder</b></span><button class="popup popup--plain" data-act="agentFolder" data-id="${id}" title="${esc(short(a.folder.path))}" aria-haspopup="menu">${icon("folder")}<span>${esc(folderName(a.ownFolder))}</span></button></div></div>
    ${copy ? `<div class="list">${li("Separate Copy", `<span class="insp-pair"><button class="btn btn--pill" data-act="changes" data-id="${id}">Changes</button><button class="btn btn--pill btn--primary" data-act="mergeCopy" data-id="${id}">Merge…</button></span>`, esc(copy.branch || ""))}</div>` : ""}
    <div class="list">${a.chatty ? link("notebook", "Brief", "openBrief", id) : ""}${link("image", "Recent Files", "recentFiles", id)}
      ${a.handoffs ? li("Handoffs", `<span class="value">${a.handoffs}</span>`, a.lastHandoffAt ? "Latest " + ago(a.lastHandoffAt) : "") : ""}
      ${li("Account", `<span class="value">${esc(PROVIDERS[a.kind]?.via || "This " + DEVICE)}</span>`)}</div>${reminderList(id)}`;
}
function subagentCapLabel(value: Agent["maxSubagents"]) {
  if (value === "max") return "Uncapped";
  if (typeof value === "number" && value > 0) return String(value);
  return "Default";
}
function subagentList(a: Agent, id: string) {
  const items = Array.isArray(a.subagents) ? a.subagents : [];
  const active = Array.isArray(a.activeChildren) ? a.activeChildren : [];
  const liveRows = active.map((c) => {
    const native = !!c.source && c.source !== "blackseal";
    const state =
      c.status === "working"
        ? "Running"
        : c.status === "needs-you"
          ? "Needs you"
          : c.status === "done"
            ? "Done"
            : c.status === "error"
              ? "Error"
              : "Queued";
    const origin = native ? c.source!.charAt(0).toUpperCase() + c.source!.slice(1) : "";
    const sub = dots(state, origin, c.step || c.branch);
    const acts = native
      ? ""
      : `<span class="sa-acts"><button type="button" class="ib" data-act="openChildAgent" data-id="${esc(c.id)}" aria-label="Open ${esc(c.name)}">${icon("arrow-up-right")}</button>${c.status === "working" ? `<button type="button" class="ib" data-act="stopChildAgent" data-id="${esc(c.id)}" aria-label="Stop ${esc(c.name)}">${icon("square")}</button>` : ""}</span>`;
    return `<div class="li sa-row"><span class="label"><b>${esc(c.name)}</b><small>${esc(sub)}</small></span>${acts}</div>`;
  }).join("");
  const rows = items.map((s) => {
    const meta = dots(s.role, s.model);
    return `<div class="li sa-row"><span class="label"><b>${esc(s.name)}</b>${meta ? `<small>${esc(meta)}</small>` : ""}</span><span class="sa-acts"><button type="button" class="ib" data-act="editSubagent" data-id="${id}" data-sub="${esc(s.id)}" aria-label="Edit ${esc(s.name)}">${icon("pencil")}</button><button type="button" class="ib" data-act="removeSubagent" data-id="${id}" data-sub="${esc(s.id)}" aria-label="Remove ${esc(s.name)}">${icon("x")}</button></span></div>`;
  }).join("");
  return `<div class="list">${li("Subagent cap", popup(subagentCapLabel(a.maxSubagents), "subagentLimitMenu", id), "Subagents = temporary workers inside this chat. Delegate = sidebar teammate. Consult = quick second opinion.")}${liveRows}${rows}<button type="button" class="li link" data-act="addSubagent" data-id="${id}">${icon("plus", "li-ic")}<span class="label"><b>Add Subagent…</b></span></button></div>`;
}
function customLimitPrompt(anchor: Element, a: Agent) {
  const current = typeof a.maxSubagents === "number" ? String(a.maxSubagents) : "";
  const p = popover(anchor, `<form class="field sa-form" data-form="subagentLimitSave" data-id="${esc(a.id)}"><input type="number" min="1" max="2147483647" step="1" value="${esc(current)}" placeholder="Up to 2147483647" aria-label="Max subagents"></form>`, "end", "pop-name");
  if (!p) return;
  const input = $<HTMLInputElement>("input", p);
  input!.focus({ preventScroll: true });
  input!.select();
}
function subagentForm(anchor: Element, a: Agent, existing?: Subagent) {
  const p = popover(
    anchor,
    `<form class="sa-sheet" data-form="${existing ? "updateSubagentSave" : "addSubagentSave"}" data-id="${esc(a.id)}"${existing ? ` data-sub="${esc(existing.id)}"` : ""}>
      <label class="field"><input name="name" value="${esc(existing?.name || "")}" placeholder="Name (e.g. Reviewer)" maxlength="60" aria-label="Subagent name" autocomplete="off" required></label>
      <label class="field"><input name="role" value="${esc(existing?.role || "")}" placeholder="Specialty (optional)" maxlength="80" aria-label="Subagent specialty" autocomplete="off"></label>
      <label class="field"><input name="model" value="${esc(existing?.model || "")}" placeholder="Model override (optional)" maxlength="80" aria-label="Subagent model" autocomplete="off"></label>
      <textarea name="instructions" rows="3" placeholder="Instructions (optional)" aria-label="Subagent instructions">${esc(existing?.instructions || "")}</textarea>
      <div class="sa-btns"><button type="button" class="btn btn--pill" data-act="cancelSubagent">Cancel</button><button type="submit" class="btn btn--pill btn--primary">${existing ? "Save" : "Add"}</button></div>
    </form>`,
    "end",
    "pop-name",
  );
  if (!p) return;
  const input = $<HTMLInputElement>("input[name='name']", p);
  input!.focus({ preventScroll: true });
}
function reminderList(id: string) {
  const rows = (desk.timers || [])
    .filter((t) => t.kind === "remind" && t.toId === id)
    .sort((a, b) => a.at - b.at)
    .map((t) => `<div class="li sa-row"><span class="label"><b>${esc(t.body || "Reminder")}</b><small>${esc(when(t.at))}</small></span><button type="button" class="ib" data-act="cancelReminder" data-id="${esc(t.id)}" data-tip="Delete reminder" aria-label="Delete reminder">${icon("x")}</button></div>`)
    .join("");
  return rows ? `<div class="list">${rows}</div>` : "";
}
function accessList(a: Agent, id: string) {
  const grants = Array.isArray(a.accessGrants) ? a.accessGrants : [];
  if (!grants.length) return "";
  const rows = grants.map((g) => `<div class="li sa-row"><span class="label"><b>${esc(g.target)}</b><small class="selectable">${esc(g.mode === "read" ? "Read-only" : "Read & Write")} · ${esc(g.path)}</small></span><button type="button" class="ib" data-act="revokeAccess" data-id="${id}" data-grant="${esc(g.id)}" aria-label="Revoke ${esc(g.target)}">${icon("x")}</button></div>`).join("");
  return `<div class="list">${rows}</div>`;
}
function setup(a: Agent, id: string) {
  const level = LEVELS.find(([n]) => n === a.tier)?.[1];
  return `${a.chatty ? `<div class="list">
      ${li("Work on a separate copy", `<button class="switch" role="switch" data-act="separateCopy" data-id="${id}" aria-checked="${!!a.worktree}" aria-label="Work on a separate copy"></button>`, "Needs a Git project")}
      ${li("Can assign to", popup(ruleName(a.assign), "assignMenu", id))}
      ${li("Continue after usage resets", `<button class="switch" role="switch" data-act="resumeRule" data-id="${id}" aria-checked="${!!a.resumes}" aria-label="Continue after usage resets"></button>`, a.resumes ? "Starts again when the limit resets" : "Waits for you")}
      ${level ? li("Team level", `<span class="value">${level}</span>`) : ""}</div>${subagentList(a, id)}` : ""}${accessList(a, id)}
    <div class="list">${link("pencil", "Name, Icon and Color", "editAgent", id)}</div>
    <button class="btn btn--pill btn--danger insp-delete" data-act="deleteAgent" data-id="${id}">Delete Agent…</button>`;
}
region(".inspector", () => {
  const a = ui.inspector && current();
  $(".window")!.classList.toggle("inspecting", !!a);
  if (!a) return "";
  const id = esc(a.id),
    use = chatOf(a.id)?.t.usage || a.context,
    share = use?.used && use?.window ? Math.min(100, Math.round((use.used / use.window) * 100)) : 0;
  const provider = PROVIDERS[a.kind]?.name || a.kind;
  return `<div class="insp-head unit-head"><div class="uh-top">${avatar(a, "avatar--lg")}<div class="uh-meta"><div class="uh-title"><h2>${esc(a.name)}</h2><button class="ib" data-act="editAgent" data-id="${id}" data-tip="Edit Agent" aria-label="Edit Agent">${icon("pencil")}</button></div><p class="uh-sub">${esc(dots(a.role, provider, a.chatty ? modelSummary(a) : ""))}</p></div><button class="ib" data-act="inspector" data-tip="Close" aria-label="Close Agent Info">${icon("x")}</button></div>
    ${a.chatty ? `<button class="uh-ctx" type="button" data-go="usage" aria-label="Context window. Open Usage"><span class="uh-ctx-row"><span>Context Window</span><b>${share ? share + "% · " + compact(use!.used!) : "Not used yet"}</b></span><span class="uh-ctx-bar"><i style="width:${share}%"></i></span></button>` : ""}
    ${seg("insp-tab", "inspTab", [["info", "Agent"], ["files", "Setup"]], tab, "insp-seg", "Agent Info")}</div>
    <div class="insp-body scroll"><div class="insp-tab-body" data-key="${id}-${tab}">${tab === "info" ? facts(a, id) : setup(a, id)}</div></div>`;
});

async function merge(a: Agent) {
  const result = await call<{ conflict?: boolean; files: string[] } | null>("worktreeMerge", { id: a.id });
  if (!result?.conflict) return toast("Merged " + a.name + "’s changes", { icon: "git-branch" });
  confirm({
    title: "These changes conflict with your project",
    text: `Nothing was merged. Ask ${a.name} to resolve: ${result.files.slice(0, 6).join(", ")}${result.files.length > 6 ? ` and ${result.files.length - 6} more` : ""}.`,
    actions: [{ label: "OK" }],
  });
}
act({
  inspTab: (t) => {
    tab = t.dataset.v!;
    draw();
  },
  openBrief: (t) => openNote("Briefs/" + agent(t.dataset.id)!.name),
  separateCopy: async (t) => {
    const { id } = t.dataset,
      a = agent(id)!;
    if (!a.worktree) {
      await call("worktreeOn", { id });
      return toast(a.name + " works on a separate copy", { icon: "git-branch" });
    }
    confirm({
      title: "Stop using the separate copy?",
      text: `${a.name} goes back to the project folder. Unmerged changes stay on the branch ${a.worktree.branch || "it was using"}.`,
      actions: [{ label: "Stop Using It", style: "btn--primary", run: () => call("worktreeOff", { id }) }, { label: "Cancel" }],
    });
  },
  resumeRule: async (t) => {
    const was = t.getAttribute("aria-checked") === "true";
    t.setAttribute("aria-checked", String(!was));
    try {
      await call("resumeRule", { id: t.dataset.id, on: !was });
    } catch (err) {
      if (t.isConnected) t.setAttribute("aria-checked", String(was));
      throw err;
    }
  },
  subagentLimitMenu: (t) => {
    const a = agent(t.dataset.id)!;
    const pick = (limit: number | "max" | null) => () => call("subagentLimit", { id: a.id, limit });
    menu(t, [
      { label: "Default", check: a.maxSubagents == null, run: pick(null) },
      "-",
      ...[4, 16, 64, 256].map((n) => ({ label: String(n), check: a.maxSubagents === n, run: pick(n) })),
      { label: "Uncapped", check: a.maxSubagents === "max", run: pick("max") },
      "-",
      { label: "Custom…", run: () => customLimitPrompt(t, a) },
    ], "end");
  },
  subagentLimitSave: async (t) => {
    const raw = $<HTMLInputElement>("input", t)!.value.trim();
    const num = Number(raw);
    if (Number.isFinite(num) && num >= 1) await call("subagentLimit", { id: t.dataset.id, limit: Math.min(2147483647, Math.floor(num)) });
    closeLayers();
  },
  addSubagent: (t) => {
    const a = agent(t.dataset.id);
    if (a) subagentForm(t, a);
  },
  editSubagent: (t) => {
    const a = agent(t.dataset.id);
    const existing = a?.subagents?.find((s) => s.id === t.dataset.sub);
    if (a && existing) subagentForm(t, a, existing);
  },
  cancelSubagent: () => closeLayers(),
  addSubagentSave: async (t) => {
    const form = new FormData(t as HTMLFormElement);
    const name = String(form.get("name") || "").trim();
    if (!name) return;
    await call("addSubagent", {
      id: t.dataset.id,
      name,
      role: String(form.get("role") || "").trim(),
      model: String(form.get("model") || "").trim(),
      instructions: String(form.get("instructions") || "").trim(),
    });
    closeLayers();
  },
  updateSubagentSave: async (t) => {
    const form = new FormData(t as HTMLFormElement);
    const name = String(form.get("name") || "").trim();
    if (!name) return;
    await call("updateSubagent", {
      id: t.dataset.id,
      subagentId: t.dataset.sub,
      name,
      role: String(form.get("role") || "").trim(),
      model: String(form.get("model") || "").trim(),
      instructions: String(form.get("instructions") || "").trim(),
    });
    closeLayers();
  },
  removeSubagent: (t) => call("removeSubagent", { id: t.dataset.id, subagentId: t.dataset.sub }),
  revokeAccess: (t) => call("revokeAccess", { id: t.dataset.id, grantId: t.dataset.grant }),
  mergeCopy: (t) => {
    const a = agent(t.dataset.id)!;
    confirm({
      title: `Merge ${a.name}’s changes?`,
      text: "The commits on the separate copy move into your project. If a check or conflict stops it, your project stays as it is.",
      actions: [{ label: "Merge", style: "btn--primary", run: () => merge(a) }, { label: "Cancel" }],
    });
  },
});
