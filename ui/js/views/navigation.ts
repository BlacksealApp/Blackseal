import { $, esc, icon } from "../dom.js";
import { act, go } from "../app.js";
import { avatar, stateWord } from "../avatar.js";
import { dots } from "../format.js";
import { kbd } from "../keys.js";
import { attempt, sheet, toast } from "../overlay.js";
import { agents, agent, call, desk, on } from "../store.js";
import { assignTask, newAgent } from "./agents.js";
import { openMail } from "./inbox.js";
import { newNote } from "./notes.js";
import { SECTIONS, openSettings } from "./settings.js";
import { PLACES } from "./sidebar.js";

interface Target {
  page?: string;
  mail?: string;
  agent?: string;
}
interface Entry {
  label: string;
  sub?: string;
  art: string;
  key?: string;
  run: () => unknown;
}
interface Diff {
  files: { fresh?: boolean; binary?: boolean; added?: number; removed?: number; file: string }[];
  patch: string;
  cut?: boolean;
}

let destination: Target | null | undefined;
function navigate(target: Target) {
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
  const input = $<HTMLInputElement>("input", panel)!, results = $(".sp-results", panel)!;
  const pages: [string, string, string, string?][] = [...PLACES, ["activity", "arrow-left-right", "Activity"], ["workspace", "layout-grid", "Workspace", "grid"]];
  const entries: Entry[] = [
    ...agents().map((a) => ({ label: a.name, sub: dots(a.role, a.model, stateWord(a)), art: avatar(a, "avatar--sm"), run: () => go("agent", a.id) })),
    ...pages.map(([id, art, label, key]) => ({ label, art: icon(art), key, run: () => go(id) })),
    { label: "New Agent…", art: icon("user-round-plus"), key: "newAgent", run: newAgent },
    { label: "New Note", art: icon("square-pen"), key: "newNote", run: newNote },
    { label: "Assign a Task…", art: icon("arrow-up-right"), run: () => assignTask() },
    ...SECTIONS.map(([id, label, art]) => ({ label, art: icon(art), sub: "Settings", run: () => openSettings(id) })),
  ];
  let selected: HTMLElement | null | undefined;
  function highlight(button: HTMLElement | null) {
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
      button.innerHTML = art + `<span class="t">${esc(label)}</span><span class="sub">${esc(sub)}</span><kbd>${esc(kbd(key!))}</kbd>`;
      button.onclick = () => {
        panel.close();
        attempt(entry.run);
      };
      results.append(button);
    }
    highlight(results.firstElementChild as HTMLElement | null);
    if (!selected) results.innerHTML = '<div class="sp-none">No results</div>';
  }
  input.oninput = search;
  input.onkeydown = (event) => {
    if (!selected || event.isComposing) return;
    if (event.key === "Enter") selected.click();
    else if (event.key === "ArrowDown") highlight((selected.nextElementSibling || results.firstElementChild) as HTMLElement | null);
    else if (event.key === "ArrowUp") highlight((selected.previousElementSibling || results.lastElementChild) as HTMLElement | null);
    else return;
    event.preventDefault();
  };
  search();
  input.focus();
}

async function changes(t: HTMLElement) {
  const diff = await call<Diff | null>("worktreeDiff", { id: t.dataset.id });
  if (!diff) return toast("This separate copy is no longer available.");
  const files = diff.files.map((f) => (f.fresh ? "Untracked" : f.binary ? "Binary" : "+" + f.added + " −" + f.removed) + "  " + f.file);
  sheet(`<div class="sheet-body scroll"><h2>Changes</h2><pre>${esc(files.join("\n") || "No changes")}</pre><pre>${esc(diff.patch)}</pre>${diff.cut ? "<p>Preview truncated</p>" : ""}</div>
    <div class="sheet-foot"><button class="btn btn--pill" data-close>Done</button></div>`);
}
act({ palette, "key:commands": palette, changes });
