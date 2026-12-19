import { $, esc, icon } from "../dom.js";
import { act, go, region } from "../app.js";
import { avatar, stateWord } from "../avatar.js";
import { dots } from "../format.js";
import { kbd } from "../keys.js";
import { attempt, sheet, toast } from "../overlay.js";
import { PROVIDERS, agents, agent, call, current, desk, on, ui } from "../store.js";
import { assignTask, newAgent } from "./agents.js";
import { short } from "./folders.js";
import { openMail } from "./inbox.js";
import { newNote } from "./notes.js";
import { SECTIONS, openSettings } from "./settings.js";
import { PLACES } from "./sidebar.js";

let destination;
function navigate(target) {
  if (!desk.connected) {
    destination = target;
    return;
  }
  if (target.page === "settings") return openSettings();
  if (target.mail && openMail(target.mail)) return;
  if (agent(target.agent)) go("agent", target.agent);
  else toast("This item is no longer available.");
}
on("navigate", navigate);
on("ready", () => {
  if (destination) navigate(destination);
  destination = null;
});

function palette() {
  const panel = sheet(`<div class="sp-field">${icon("search")}<input placeholder="Search agents, pages, settings and actions…" aria-label="Search" role="combobox" aria-expanded="true" aria-controls="results"></div><div class="sp-results scroll" role="listbox" id="results"></div>`,
    { cls: "=spotlight glass", label: "Search", clear: true });
  const input = $("input", panel), results = $(".sp-results", panel);
  const pages = [...PLACES, ["activity", "arrow-left-right", "Activity"], ["workspace", "layout-grid", "Workspace", "grid"]];
  const entries = [
    ...agents().map((a) => ({ label: a.name, sub: dots(a.role, a.model, stateWord(a)), art: avatar(a, "avatar--sm"), run: () => go("agent", a.id) })),
    ...pages.map(([id, art, label, key]) => ({ label, art: icon(art), key, run: () => go(id) })),
    { label: "New Agent…", art: icon("user-round-plus"), key: "newAgent", run: newAgent },
    { label: "New Note", art: icon("square-pen"), key: "newNote", run: newNote },
    { label: "Assign a Task…", art: icon("arrow-up-right"), run: () => assignTask() },
    ...SECTIONS.map(([id, label, art]) => ({ label, art: icon(art), sub: "Settings", run: () => openSettings(id) })),
  ];
  let selected;
  function highlight(button) {
    selected?.classList.remove("hl");
    selected?.setAttribute("aria-selected", "false");
    selected = button;
    if (!selected) return input.removeAttribute("aria-activedescendant");
    selected.classList.add("hl");
    selected.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", selected.id);
    selected.scrollIntoView({ block: "nearest" });
  }
  function search() {
    const query = input.value.trim().toLowerCase();
    results.replaceChildren();
    for (const [i, entry] of entries.entries()) {
      const { label, sub = "", art, key } = entry;
      if (!(label + " " + sub).toLowerCase().includes(query)) continue;
      const button = document.createElement("button");
      button.id = "result-" + i;
      button.role = "option";
      button.tabIndex = -1;
      button.className = "mi";
      button.innerHTML = art + `<span class="t">${esc(label)}</span><span class="sub">${esc(sub)}</span><kbd>${esc(kbd(key))}</kbd>`;
      button.onclick = () => {
        panel.close();
        attempt(entry.run);
      };
      results.append(button);
    }
    highlight(results.firstElementChild);
    if (!selected) results.innerHTML = '<div class="sp-none">No results</div>';
  }
  input.oninput = search;
  input.onkeydown = (event) => {
    if (!selected || event.isComposing) return;
    if (event.key === "Enter") selected.click();
    else if (event.key === "ArrowDown") highlight(selected.nextElementSibling || results.firstElementChild);
    else if (event.key === "ArrowUp") highlight(selected.previousElementSibling || results.lastElementChild);
    else return;
    event.preventDefault();
  };
  search();
  input.focus();
}

region(".inspector", () => {
  const a = ui.inspector && current();
  $(".window").classList.toggle("inspecting", !!a);
  if (!a) return "";
  const id = esc(a.id);
  const row = (label, value) => `<div class="li"><span class="label"><b>${label}</b><small>${esc(value)}</small></span></div>`;
  return `<div class="insp-head">${avatar(a, "avatar--xxl")}<h2>${esc(a.name)}</h2><p>${esc(stateWord(a))}</p>
    <div class="insp-actions"><button class="btn btn--pill" data-act="editAgent" data-id="${id}">Edit Agent</button>
    <button class="btn btn--pill" data-act="inspector">Done</button></div></div>
    <div class="insp-body scroll"><div class="list">${row("Provider", PROVIDERS[a.kind]?.name || a.kind)}
    ${a.chatty ? row("Model", a.model || "Default") + row("Effort", a.effort || "Default") : ""}
    ${row("Role", a.role || "None")}
    <button class="li link" data-act="agentFolder" data-id="${id}"><span class="label"><b>Folder</b><small>${esc(short(a.folder.path))}</small></span>${icon("chevrons-up-down")}</button>
    <button class="li link" data-act="recentFiles" data-id="${id}"><span class="label"><b>Recent Files</b><small>Images, documents and videos in this folder</small></span>${icon("chevron-right")}</button>
    ${a.worktree ? `<button class="li link" data-act="changes" data-id="${id}">Review Changes</button>` : ""}</div>
    <button class="btn btn--pill btn--danger insp-delete" data-act="deleteAgent" data-id="${id}">Delete Agent…</button></div>`;
});

async function changes(t) {
  const diff = await call("worktreeDiff", { id: t.dataset.id });
  if (!diff) return toast("This separate copy is no longer available.");
  const files = diff.files.map((f) => (f.fresh ? "Untracked" : f.binary ? "Binary" : "+" + f.added + " −" + f.removed) + "  " + f.file);
  sheet(`<div class="sheet-body scroll"><h2>Changes</h2><pre>${esc(files.join("\n") || "No changes")}</pre><pre>${esc(diff.patch)}</pre>${diff.cut ? "<p>Preview truncated</p>" : ""}</div>
    <div class="sheet-foot"><button class="btn btn--pill" data-close>Done</button></div>`);
}
act({ palette, "key:commands": palette, changes });
