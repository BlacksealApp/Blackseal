import type { Agent } from "../model.js";
import { DEVICE } from "../system.js";
import { $, esc, icon } from "../dom.js";
import { act, draw, region, seg } from "../app.js";
import { avatar } from "../avatar.js";
import { chatOf } from "../chats.js";
import { compact, dots } from "../format.js";
import { confirm, toast } from "../overlay.js";
import { PROVIDERS, agent, call, current, ui } from "../store.js";
import { LEVELS, ruleName } from "./agents.js";
import { effortName } from "./compose.js";
import { folderName, short } from "./folders.js";
import { openNote } from "./notes.js";

let tab = "info";
const li = (label: string, control: string, note = "") => `<div class="li"><span class="label"><b>${label}</b>${note ? `<small>${note}</small>` : ""}</span>${control}</div>`;
const popup = (text: string, action: string, id: string) => `<button class="popup" data-act="${action}" data-id="${id}" aria-haspopup="menu"><span>${esc(text)}</span>${icon("chevrons-up-down")}</button>`;
const link = (art: string, label: string, action: string, id: string) => `<button class="li link" data-act="${action}" data-id="${id}">${icon(art, "li-ic")}<span class="label"><b>${label}</b></span>${icon("chevron-right", "chev")}</button>`;

function facts(a: Agent, id: string) {
  const copy = a.worktree;
  const model = a.chatty ? li("Model", popup(a.label, "modelMenu", id)) : "";
  const effort = a.chatty && a.kind !== "gemini" ? li("Effort", popup(effortName(a.effort), "effortMenu", id)) : "";
  return `<div class="list">${model}${effort}
      ${li(a.roles.length > 1 ? "Roles" : "Role", popup(a.role || "None", "roleMenu", id))}
      <div class="li"><span class="label"><b>Folder</b></span><button class="popup popup--plain" data-act="agentFolder" data-id="${id}" title="${esc(short(a.folder.path))}" aria-haspopup="menu">${icon("folder")}<span>${esc(folderName(a.ownFolder))}</span></button></div></div>
    ${copy ? `<div class="list">${li("Separate Copy", `<span class="insp-pair"><button class="btn btn--pill" data-act="changes" data-id="${id}">Changes</button><button class="btn btn--pill btn--primary" data-act="mergeCopy" data-id="${id}">Merge…</button></span>`, esc(copy.branch || ""))}</div>` : ""}
    <div class="list">${a.chatty ? link("notebook", "Brief", "openBrief", id) : ""}${link("image", "Recent Files", "recentFiles", id)}
      ${li("Account", `<span class="value">${esc(PROVIDERS[a.kind]?.via || "This " + DEVICE)}</span>`)}</div>`;
}
function setup(a: Agent, id: string) {
  const level = LEVELS.find(([n]) => n === a.tier)?.[1];
  return `${a.chatty ? `<div class="list">
      ${li("Work on a separate copy", `<button class="switch" role="switch" data-act="separateCopy" data-id="${id}" aria-checked="${!!a.worktree}" aria-label="Work on a separate copy"></button>`, "Needs a Git project")}
      ${li("Can assign to", popup(ruleName(a.assign), "assignMenu", id))}
      ${li("Continue after usage resets", `<button class="switch" role="switch" data-act="resumeRule" data-id="${id}" aria-checked="${!!a.resumes}" aria-label="Continue after usage resets"></button>`, a.resumes ? "Starts again when the limit resets" : "Waits for you")}
      ${level ? li("Team level", `<span class="value">${level}</span>`) : ""}</div>` : ""}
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
  return `<div class="insp-head unit-head"><div class="uh-top">${avatar(a, "avatar--lg")}<div class="uh-meta"><div class="uh-title"><h2>${esc(a.name)}</h2><button class="ib" data-act="editAgent" data-id="${id}" data-tip="Edit Agent" aria-label="Edit Agent">${icon("pencil")}</button></div><p class="uh-sub">${esc(dots(a.role, provider, a.label === provider ? "" : a.label))}</p></div><button class="ib" data-act="inspector" data-tip="Close" aria-label="Close Agent Info">${icon("x")}</button></div>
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
  resumeRule: (t) => call("resumeRule", { id: t.dataset.id, on: !agent(t.dataset.id)!.resumes }),
  mergeCopy: (t) => {
    const a = agent(t.dataset.id)!;
    confirm({
      title: `Merge ${a.name}’s changes?`,
      text: "The commits on the separate copy move into your project. If a check or conflict stops it, your project stays as it is.",
      actions: [{ label: "Merge", style: "btn--primary", run: () => merge(a) }, { label: "Cancel" }],
    });
  },
});
