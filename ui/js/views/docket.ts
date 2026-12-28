import type { DocketFolder, DocketItem } from "../model.js";
import { taskUsage } from "../task-usage.js";
import { $, esc, icon } from "../dom.js";
import { act, draw, region } from "../app.js";
import { avatar } from "../avatar.js";
import { ago } from "../format.js";
import { closeLayers, menu, popover } from "../overlay.js";
import type { MenuEntry } from "../overlay.js";
import { agent, call, desk, remember, ui } from "../store.js";

const MAX_TEXT = 300;
const MAX_FOLDER = 60;
const ITEM_DRAG = "application/x-blackseal-docket-item";
const FOLDER_DRAG = "application/x-blackseal-docket-folder";
let draft = "";
let draggingItemId: number | null = null;
let draggingFolderId: string | null = null;

const folders = () => (Array.isArray(desk.docketFolders) ? desk.docketFolders : []);
const folderById = (id?: string | null) => (id ? folders().find((f) => f.id === id) : undefined);
const find = (id?: string) => desk.docket.find((d) => d.id === Number(id));
function detail(d: DocketItem) {
  if (d.state === "done") {
    const tag = folderById(d.folder)?.name;
    const base = `Done by ${d.doneBy ? agent(d.doneBy)?.name || "a deleted agent" : "you"} · ${ago(d.doneAt!)}`;
    return tag ? `${base} · ${tag}` : base;
  }
  if (d.state === "doing") return agent(d.who) ? agent(d.who)!.name + " is on this" : "In progress";
  return "";
}
function row(d: DocketItem) {
  const note = detail(d),
    who = d.state === "doing" && agent(d.who);
  return `<li class="dk-item dk-item--${d.state}" data-key="docket-${d.id}" draggable="true" data-docket-id="${d.id}">
    <button type="button" class="dk-check" role="checkbox" data-act="docketCheck" data-id="${d.id}" aria-checked="${d.state === "done"}" aria-label="${esc(d.text)}">${d.state === "done" ? icon("check") : ""}</button>
    <div class="dk-body"><span class="dk-text">${esc(d.text)}</span>${note ? `<small>${esc(note)}</small>` : ""}${taskUsage(d.id)}</div>
    ${who ? avatar(who, "avatar--xs", { still: true }) : ""}
    <div class="dk-acts">
      <button type="button" class="ib" data-act="docketMenu" data-id="${d.id}" aria-haspopup="menu" aria-label="More for ${esc(d.text)}">${icon("ellipsis")}</button>
      <button type="button" class="ib dk-del" data-act="docketRemove" data-id="${d.id}" data-tip="Remove" aria-label="Remove ${esc(d.text)}">${icon("x")}</button>
    </div>
  </li>`;
}
const list = (items: DocketItem[]) => `<ul class="dk-list">${items.map(row).join("")}</ul>`;
function section(title: string, items: DocketItem[], extra = "", drop = "") {
  if (!items.length) return "";
  return `<section class="dk-sec"${drop ? ` data-dk-drop="${esc(drop)}"` : ""}><div class="dk-sec-head"><span>${title}</span>${extra || `<em>${items.length}</em>`}</div>${list(items)}</section>`;
}
function folderSection(f: DocketFolder, items: DocketItem[]) {
  const open = f.open !== false;
  const active = items.filter((d) => d.state === "doing"),
    waiting = items.filter((d) => d.state === "open"),
    ordered = [...active, ...waiting];
  return `<section class="dk-folder" data-key="docket-folder-${esc(f.id)}" data-dk-drop="${esc(f.id)}">
    <div class="dk-folder-head" draggable="true" data-dk-folder="${esc(f.id)}">
      <button type="button" class="dk-folder-toggle" data-act="docketFolderToggle" data-id="${esc(f.id)}" aria-expanded="${open}">
        ${icon(open ? "chevron-down" : "chevron-right", "dk-chev")}
        ${icon(open ? "folder-open" : "folder", "dk-fic")}
        <span class="dk-fname">${esc(f.name)}</span>
        ${ordered.length ? `<em>${ordered.length}</em>` : ""}
      </button>
      <span class="dk-folder-acts">
        <button type="button" class="ib" data-act="docketFolderQuickAdd" data-id="${esc(f.id)}" data-tip="Add item" aria-label="Add item to ${esc(f.name)}">${icon("plus")}</button>
        <button type="button" class="ib" data-act="docketFolderMenu" data-id="${esc(f.id)}" aria-haspopup="menu" aria-label="More for ${esc(f.name)}">${icon("ellipsis")}</button>
      </span>
    </div>
    ${open ? (ordered.length ? list(ordered) : `<p class="dk-folder-empty">Drag items here</p>`) : ""}
  </section>`;
}

export const docketButton = () =>
  `<button class="ib${ui.docket ? " on" : ""}" data-act="docketToggle" data-tip="Docket" aria-label="Docket" aria-pressed="${ui.docket}">${icon("list-checks")}</button>`;
export function docketPanel() {
  if (!ui.docket) return "";
  const allFolders = folders();
  const folderIds = new Set(allFolders.map((f) => f.id));
  const of = (state: DocketItem["state"]) => desk.docket.filter((d) => d.state === state),
    inFolder = (id: string) => desk.docket.filter((d) => d.state !== "done" && d.folder === id),
    unfiled = (state: DocketItem["state"]) => desk.docket.filter((d) => d.state === state && (!d.folder || !folderIds.has(d.folder))),
    doing = unfiled("doing"),
    open = unfiled("open"),
    totalLeft = of("doing").length + of("open").length,
    done = of("done").sort((a, b) => b.doneAt! - a.doneAt!);
  const folderHtml = allFolders.map((f) => folderSection(f, inFolder(f.id))).join("");
  const rootHtml = doing.length || open.length
    ? section("In Progress", doing, "", "root") + section("Up Next", open, "", "root")
    : allFolders.length
      ? `<div class="dk-root-drop" data-dk-drop="root"></div>`
      : "";
  const empty = !totalLeft && !allFolders.length
    ? `<p class="dk-empty">${done.length ? "Everything is done." : "Add what needs doing. Agents add their work here and check it off too."}</p>`
    : "";
  return `<aside class="dk card" data-key="docket" aria-label="Docket">
    <div class="dk-head"><b>Docket</b><span>${totalLeft ? totalLeft + " left" : ""}</span><button type="button" class="ib" data-act="docketFolderAdd" data-tip="New Folder" aria-label="New Folder">${icon("folder-plus")}</button><button type="button" class="ib" data-act="docketToggle" aria-label="Close Docket" data-tip="Close">${icon("x")}</button></div>
    <form class="field dk-add" data-form="docketAdd">${icon("plus")}<input data-input="docketDraft" value="${esc(draft)}" placeholder="Add an item" aria-label="Add an item" maxlength="${MAX_TEXT}" autocomplete="off"></form>
    <div class="dk-scroll scroll" data-dk-drop="root">
      ${folderHtml}${rootHtml}${empty}
      ${section("Done", done, `<button type="button" class="btn btn--plain" data-act="docketClear">Clear</button>`)}
    </div>
  </aside>`;
}

function edit(anchor: Element, d: DocketItem) {
  const p = popover(anchor, `<form class="field dk-edit" data-form="docketEdit" data-id="${d.id}"><input value="${esc(d.text)}" maxlength="${MAX_TEXT}" aria-label="Docket item" autocomplete="off"></form>`, "end", "pop-name");
  if (!p) return;
  const input = $<HTMLInputElement>("input", p);
  input!.focus({ preventScroll: true });
  input!.select();
}
function folderPrompt(anchor: Element, title: string, value: string, formName: string, id = "") {
  const p = popover(anchor, `<form class="field dk-edit" data-form="${formName}"${id ? ` data-id="${esc(id)}"` : ""}><input value="${esc(value)}" placeholder="${esc(title)}" maxlength="${MAX_FOLDER}" aria-label="${esc(title)}" autocomplete="off"></form>`, "end", "pop-name");
  if (!p) return;
  const input = $<HTMLInputElement>("input", p);
  input!.focus({ preventScroll: true });
  input!.select();
}
function quickAddPrompt(anchor: Element, f: DocketFolder) {
  const p = popover(anchor, `<form class="field dk-edit" data-form="docketAddIn" data-id="${esc(f.id)}"><input placeholder="Add to ${esc(f.name)}" maxlength="${MAX_TEXT}" aria-label="Add item to ${esc(f.name)}" autocomplete="off"></form>`, "end", "pop-name");
  if (!p) return;
  const input = $<HTMLInputElement>("input", p);
  input!.focus({ preventScroll: true });
}
function clearMarks() {
  document.querySelectorAll(".dk .dk-item, .dk .dk-folder-head, .dk .dk-folder, .dk .dk-sec, .dk .dk-scroll, .dk .dk-root-drop").forEach((el) => {
    el.classList.remove("is-dragging", "drop-into", "drop-before", "drop-after");
  });
}
document.addEventListener("dragstart", (e) => {
  const folderHead = (e.target as Element).closest?.<HTMLElement>(".dk .dk-folder-head[draggable='true']");
  if (folderHead?.dataset.dkFolder && e.dataTransfer) {
    draggingFolderId = folderHead.dataset.dkFolder;
    draggingItemId = null;
    e.dataTransfer.setData(FOLDER_DRAG, draggingFolderId);
    e.dataTransfer.effectAllowed = "move";
    folderHead.classList.add("is-dragging");
    return;
  }
  const item = (e.target as Element).closest?.<HTMLElement>(".dk .dk-item[draggable='true']");
  if (!item?.dataset.docketId || !e.dataTransfer) return;
  draggingItemId = Number(item.dataset.docketId);
  draggingFolderId = null;
  e.dataTransfer.setData(ITEM_DRAG, String(draggingItemId));
  e.dataTransfer.effectAllowed = "move";
  item.classList.add("is-dragging");
});
document.addEventListener("dragover", (e) => {
  if (draggingFolderId) {
    const overFolder = (e.target as Element).closest?.<HTMLElement>(".dk .dk-folder-head[data-dk-folder]");
    if (!overFolder || overFolder.dataset.dkFolder === draggingFolderId) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    const rect = overFolder.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    clearMarks();
    overFolder.classList.add(after ? "drop-after" : "drop-before");
    return;
  }
  if (draggingItemId === null) return;
  const target = (e.target as Element).closest?.<HTMLElement>(".dk [data-dk-drop]");
  if (!target) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  clearMarks();
  target.classList.add("drop-into");
});
document.addEventListener("drop", (e) => {
  if (draggingFolderId) {
    const from = draggingFolderId;
    const overFolder = (e.target as Element).closest?.<HTMLElement>(".dk .dk-folder-head[data-dk-folder]");
    draggingFolderId = null;
    clearMarks();
    if (!overFolder?.dataset.dkFolder || overFolder.dataset.dkFolder === from) return;
    e.preventDefault();
    const all = folders();
    const to = overFolder.dataset.dkFolder;
    const rect = overFolder.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    const idx = all.findIndex((f) => f.id === to);
    const before = after ? all[idx + 1]?.id ?? null : to;
    void call("docketFolderOrder", { id: from, before });
    return;
  }
  if (draggingItemId === null) return;
  const itemId = draggingItemId;
  const target = (e.target as Element).closest?.<HTMLElement>(".dk [data-dk-drop]");
  draggingItemId = null;
  clearMarks();
  if (!target) return;
  e.preventDefault();
  const dest = target.dataset.dkDrop;
  void call("docketMove", { id: itemId, folder: dest && dest !== "root" ? dest : null });
});
document.addEventListener("dragend", () => {
  if (draggingItemId === null && !draggingFolderId) return;
  draggingItemId = null;
  draggingFolderId = null;
  clearMarks();
});

region(".docket-dock", () => {
  $(".window")?.classList.toggle("docket-open", !!ui.docket);
  return ui.docket ? docketPanel() : "";
});

act({
  homeStartDocket: (t) => call("docketMark", { id: Number(t.dataset.id), to: "doing" }),
  docketToggle: () => {
    ui.docket = !ui.docket;
    if (ui.docket) ui.inspector = false;
    remember();
    draw(() => draw());
  },
  docketDraft: (t) => {
    draft = (t as HTMLInputElement).value;
  },
  docketAdd: async (t) => {
    const text = draft.trim();
    if (!text) return;
    await call("docketAdd", { text });
    draft = "";
    $<HTMLInputElement>("input", t)!.value = "";
  },
  docketAddIn: async (t) => {
    const text = $<HTMLInputElement>("input", t)!.value.trim();
    if (text) await call("docketAdd", { text, folder: t.dataset.id });
    closeLayers();
  },
  docketEdit: async (t) => {
    const text = $<HTMLInputElement>("input", t)!.value.trim();
    if (text) await call("docketEdit", { id: t.dataset.id, text });
    closeLayers();
  },
  docketCheck: (t) => call("docketMark", { id: t.dataset.id, to: find(t.dataset.id)!.state === "done" ? "open" : "done" }),
  docketRemove: (t) => call("docketRemove", { id: t.dataset.id }),
  docketFolderAdd: (t) => folderPrompt(t, "Folder name", "", "docketFolderCreate"),
  docketFolderCreate: async (t) => {
    const name = $<HTMLInputElement>("input", t)!.value.trim();
    if (name) await call("docketFolderAdd", { name });
    closeLayers();
  },
  docketFolderRenameSave: async (t) => {
    const name = $<HTMLInputElement>("input", t)!.value.trim();
    if (name) await call("docketFolderRename", { id: t.dataset.id, name });
    closeLayers();
  },
  docketFolderToggle: (t) => call("docketFolderToggle", { id: t.dataset.id }),
  docketFolderQuickAdd: (t) => {
    const f = folderById(t.dataset.id);
    if (f) quickAddPrompt(t, f);
  },
  docketFolderMenu: (t) => {
    const f = folderById(t.dataset.id);
    if (!f) return;
    menu(t, [
      { icon: "plus", label: "Add item here…", run: () => quickAddPrompt(t, f) },
      { icon: "pencil", label: "Rename…", run: () => folderPrompt(t, "Folder name", f.name, "docketFolderRenameSave", f.id) },
      "-",
      { icon: "trash-2", label: "Delete folder", danger: true, run: () => call("docketFolderRemove", { id: f.id }) },
    ], "end");
  },
  docketMenu: (t) => {
    const d = find(t.dataset.id)!;
    const moveItems: MenuEntry[] = [
      ...folders()
        .filter((f) => f.id !== d.folder)
        .map((f): MenuEntry => ({ icon: "folder", label: `Move to ${f.name}`, run: () => call("docketMove", { id: d.id, folder: f.id }) })),
      d.folder ? { icon: "arrow-up", label: "Move out of folder", run: () => call("docketMove", { id: d.id, folder: null }) } : false,
    ];
    const items: MenuEntry[] = [
      d.state !== "done" && { icon: "clock", label: d.state === "doing" ? "Mark Not Started" : "Mark In Progress", run: () => call("docketMark", { id: d.id, to: d.state === "doing" ? "open" : "doing" }) },
      { icon: "pencil", label: "Edit…", run: () => edit(t, d) },
      ...(moveItems.some(Boolean) ? (["-", ...moveItems] as MenuEntry[]) : []),
      "-",
      { icon: "trash-2", label: "Delete", danger: true, run: () => call("docketRemove", { id: d.id }) },
    ];
    menu(t, items, "end");
  },
  docketClear: () => call("docketClear"),
});
