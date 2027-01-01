import type { Align, MenuEntry } from "../overlay.js";
import { DEVICE, REVEAL, SEPARATOR, WINDOWS } from "../system.js";
import { $, esc, icon } from "../dom.js";
import { act } from "../app.js";
import { baseName } from "../format.js";
import { menu, sheet, toast } from "../overlay.js";
import { agent, call, desk } from "../store.js";

export const short = (dir: string | null | undefined) => String(dir || "").replace(desk.workspace.home, "~");
const choose = (title: string) => call<string | null>("chooseFolder", { title, start: desk.workspace.folder });

function folderItems(current: string | null | undefined, pick: (path: string) => unknown): MenuEntry[] {
  const { projects = [], locations = [], organization } = desk.workspace;
  const item = (path: string, name?: string) => ({ label: name || baseName(path), sub: short(path), check: path === current, run: () => pick(path) });
  const extra = locations.filter((l) => !projects.includes(l.path));
  return [
    { header: "Projects" },
    ...projects.filter((p) => p !== organization).map((p) => item(p)),
    item(organization, "Organization"),
    ...(extra.length ? ["-" as const, { header: "Places" }, ...extra.map((l) => item(l.path, l.name))] : []),
  ];
}
async function useFolder(path: string) {
  await call("setFolder", { path });
  toast("Working in " + baseName(path), { icon: "folder" });
}
function folderMenu(t: HTMLElement) {
  menu(t, [
    ...folderItems(desk.workspace.folder, useFolder),
    "-",
    { icon: "folder-open", label: "Choose folder", run: async () => {
      const path = await choose("Choose a project folder");
      if (path) await useFolder(path);
    } },
    { icon: "git-branch", label: "Clone from GitHub", run: cloneSheet },
    { icon: "folder-search", label: REVEAL, run: () => call("revealFolder", { path: desk.workspace.folder }) },
  ]);
}
async function setAgentFolder(id: string, path: string | null) {
  await call("agentFolder", { id, path });
  toast(agent(id)!.name + " works in " + (path ? baseName(path) : "the team folder"), { icon: "folder" });
}
export function chooseFolderMenu(t: HTMLElement, current: string | null | undefined, pick: (path: string | null) => unknown, align: Align = "start") {
  menu(t, [
    { label: "Team folder", sub: short(desk.workspace.folder), check: !current, run: () => pick(null) },
    "-",
    ...folderItems(current, pick),
    "-",
    { icon: "folder-open", label: "Choose folder", run: async () => {
      const path = await choose("Choose a folder");
      if (path) await pick(path);
    } },
  ], align);
}
async function cloneSheet() {
  const s = sheet(
    `<form class="sheet-body"><h2>Clone from GitHub</h2><p class="lead">Uses the GitHub account signed in on this ${DEVICE}.</p>
      <div class="field"><input name="repo" list="repos" placeholder="owner/repository" autocomplete="off" spellcheck="false" aria-label="Repository"><datalist id="repos"></datalist></div>
      <div class="list"><div class="li"><span class="label"><b>Save in</b></span><button type="button" class="popup popup--plain" data-where>${icon("folder")}<span></span>${icon("chevrons-up-down")}</button></div></div></form>
      <div class="sheet-foot"><button class="btn btn--wide" data-close>Cancel</button><button class="btn btn--primary btn--wide" data-clone>Clone</button></div>`,
  );
  let parent = desk.workspace.folder.split(SEPARATOR).slice(0, -1).join(WINDOWS ? "\\" : "/");
  const show = () => ($("[data-where] span", s)!.textContent = short(parent));
  show();
  $("[data-where]", s)!.addEventListener("click", async () => {
    const path = await choose("Choose where to save it");
    if (path) parent = path;
    show();
  });
  const go = async () => {
    const button = $<HTMLButtonElement>("[data-clone]", s),
      repo = $<HTMLInputElement>("input", s)!.value.trim();
    button!.disabled = true;
    button!.textContent = "Cloning…";
    try {
      await call("clone", { repo, parent });
      s.close();
      toast("Cloned " + repo, { icon: "git-branch" });
    } catch (e) {
      button!.disabled = false;
      button!.textContent = "Clone";
      toast((e as Error).message, { icon: "triangle-alert", alert: true, stay: 8000 });
    }
  };
  $("[data-clone]", s)!.addEventListener("click", go);
  $("form", s)!.addEventListener("submit", go);
  const repos = await call<string[]>("repos").catch((e: Error) => toast(e.message, { icon: "info", stay: 6000 }));
  if (repos) $("datalist", s)!.innerHTML = repos.map((r) => `<option value="${esc(r)}"></option>`).join("");
}
act({
  folderMenu,
  agentFolder: (t) => {
    const { id } = t.dataset;
    chooseFolderMenu(t, agent(id)!.ownFolder, (path) => setAgentFolder(id!, path), t.closest(".inspector") ? "end" : "start");
  },
});
export const folderName = (path?: string | null) => (path ? baseName(path) : "Team folder");
