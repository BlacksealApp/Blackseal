import { $, $$, element, esc, icon } from "../dom.js";
import { act, draw, go, page } from "../app.js";
import { avatar } from "../avatar.js";
import { agoPhrase, ago, count, debounce } from "../format.js";
import { connect, linksOf, spread } from "../graph.js";
import { saveEdits } from "../note-save.js";
import { hint } from "../keys.js";
import { frontmatter, markdown, plain, withTags } from "../markdown.js";
import { attempt, confirm, copy, menu, sheet, toast } from "../overlay.js";
import { agents, call, desk, on, ui } from "../store.js";
import { onSwipe, swipeRow } from "../swipe.js";
import { attach } from "./compose.js";
import { short } from "./folders.js";
import { toolbarFor } from "./toolbar.js";

const SAVE_MS = 700;
const ROWS = 200;
const TAGS_SHOWN = 12;
const HIDDEN = /^(AGENTS|CLAUDE|README|BLACKSEAL)$/;
const ICONS = { Notes: "notebook", Briefs: "clipboard-list", Roles: "users-round", Projects: "folder", Deliveries: "inbox" };

let notes = [],
  loaded = false;
const titleOf = (n) => n.name.split("/").pop();
const folderOf = (n) => (n.name.includes("/") ? n.name.split("/")[0] : "Shared");
const noteNamed = (name) => notes.find((n) => n.name === name);
const chosen = () => noteNamed(ui.notes.selected);

function take(list) {
  notes = list;
  loaded = true;
  draw();
}
const refresh = async () => take(await call("notes"));
const reload = () => ui.page === "notes" && !editing && refresh().catch(() => {});
on("finished", reload);
addEventListener("focus", reload);

const folders = () => [...new Set(["Notes", ...notes.map(folderOf)])];
function listed() {
  const { folder, search, tag } = ui.notes,
    q = search.trim().toLowerCase();
  return notes
    .filter((n) => (q || tag || folder === "All" || folderOf(n) === folder) && !(HIDDEN.test(n.name) && !q && folder !== "Shared" && folder !== "All"))
    .filter((n) => !tag || frontmatter(n.text).tags.includes(tag))
    .filter((n) => !q || n.name.toLowerCase().includes(q) || n.text.toLowerCase().includes(q))
    .sort((a, b) => b.at - a.at);
}
function row(n) {
  const sel = n.name === ui.notes.selected,
    where = ui.notes.search || ui.notes.tag ? folderOf(n) + " · " : "";
  return swipeRow({
    kind: "note",
    id: esc(n.name),
    danger: true,
    icon: icon("trash-2"),
    label: "Delete",
    body: `<button type="button" data-own="style" class="note-row${sel ? " sel" : ""}" data-act="openNote" data-name="${esc(n.name)}"${sel ? ' aria-current="true"' : ""}><b>${esc(titleOf(n))}</b><span><time>${ago(n.at)}</time> ${esc(where + (plain(n.text, 110) || "Empty"))}</span></button>`,
  });
}
function tagBar(n) {
  const { tags } = frontmatter(n.text);
  const chips = tags.map((t) => `<span class="yaml-tag-wrap"><button type="button" class="yaml-chip yaml-chip--tag" data-act="filterTag" data-tag="${esc(t)}" aria-pressed="${ui.notes.tag === t}" title="Show notes tagged ${esc(t)}">#${esc(t)}</button><button type="button" class="yaml-tag-x" data-act="removeTag" data-tag="${esc(t)}" aria-label="Remove tag ${esc(t)}">${icon("x")}</button></span>`);
  const add = ui.notes.tagging
    ? `<form class="yaml-add-wrap" data-form="addTag"><span class="yaml-hash">#</span><input class="yaml-tag-input" name="tag" maxlength="40" autocomplete="off" aria-label="New tag"></form>`
    : `<button type="button" class="yaml-chip yaml-chip--add" data-act="startTag">${icon("plus")}<span>Add Tag</span></button>`;
  return `<div class="note-yaml">${chips.join("")}${add}</div>`;
}
function detail(n) {
  const { source } = ui.notes,
    { body } = frontmatter(n.text),
    base = titleOf(n).toLowerCase(),
    back = notes.filter((x) => x !== n && linksOf(x.text).some((l) => l === n.name.toLowerCase() || l.split("/").pop() === base));
  const text = body.replace(/^\s*#\s+(.+)\n?/, (all, title) => (title.trim().toLowerCase() === base ? "" : all));
  return `<header class="note-vault-head"><div class="note-vault-top"><span class="note-vault-meta">${esc(folderOf(n))} · ${editing?.dirty ? "Saving…" : "Updated " + agoPhrase(n.at)}</span>
      <div class="note-vault-acts"><button type="button" class="btn btn--pill note-send-btn" data-act="sendNote" aria-haspopup="menu">${icon("send")}<span>Send to Agent…</span></button>
        <button type="button" class="btn btn--pill note-source-toggle${source ? " on" : ""}" data-act="editNote" aria-pressed="${source}">${icon(source ? "check" : "pencil")}<span>${source ? "Done" : "Edit"}</span></button>
        <button type="button" class="ib" data-act="copyNote" data-tip="Copy Markdown" aria-label="Copy Markdown">${icon("copy")}</button>
        <button type="button" class="ib" data-act="noteMore" data-tip="More" aria-label="More" aria-haspopup="menu">${icon("ellipsis")}</button></div></div>${tagBar(n)}</header>
    <div class="note-body-host" data-key="${esc(n.name)}-${source ? "edit" : "read"}"><div class="note-editor-shell">
      <h1 class="note-title-inp">${esc(titleOf(n))}</h1>
      ${source ? `<textarea class="note-source-edit" data-live spellcheck="true" aria-label="Note text"></textarea>` : `<article class="note-page md selectable">${text.trim() ? markdown(text, { wiki: true }) : `<p class="note-blank">Empty. Choose Edit to start writing.</p>`}</article>`}
      ${back.length && !source ? `<div class="note-backlinks"><h4>Linked From</h4><div class="bl-row">${back.slice(0, 20).map((b) => `<button type="button" class="btn btn--pill" data-act="openNote" data-name="${esc(b.name)}">${icon("file-text")}${esc(titleOf(b))}</button>`).join("")}</div></div>` : ""}
    </div></div>`;
}
page("notes", {
  html() {
    const items = listed(),
      { folder, search, tag } = ui.notes,
      n = chosen();
    const blank = !loaded ? "" : `<div class="empty"><div class="e-icon">${icon(search ? "search" : "notebook")}</div><h3>${search || tag ? "No matches" : "No notes here"}</h3><p>${search || tag ? "Try another search." : "Notes are shared with every agent."}</p></div>`;
    return `<div class="split"><div class="split-list scroll">
        <div class="notes-list-bar"><button class="popup popup--plain" data-act="noteFolders" aria-haspopup="menu">${icon(ICONS[folder] || "folder")}<span>${esc(folder === "All" ? "All Notes" : folder)}</span>${icon("chevrons-up-down")}</button></div>
        <div class="list-search notes-search"><div class="field">${icon("search")}<input type="search" data-input="noteSearch" value="${esc(search)}" placeholder="Search all notes" aria-label="Search notes"></div></div>
        ${tag ? `<div class="notes-tag-filter"><span class="ntf-lbl">Tag</span><button type="button" class="ntf-chip" data-act="filterTag" data-tag="${esc(tag)}" aria-label="Clear tag ${esc(tag)}"><span>${esc(tag)}</span>${icon("x")}</button></div>` : ""}
        ${items.slice(0, ROWS).map(row).join("") || blank}</div>
      <div class="split-detail scroll">${n ? detail(n) : `<div class="empty"><div class="e-icon">${icon("notebook")}</div><h3>Choose a note</h3><p>Pick one from the list or start a new one.</p></div>`}</div></div>`;
  },
  enter() {
    attempt(async () => {
      await refresh();
      if (!chosen()) select(listed()[0]?.name || null);
    });
  },
  update(host) {
    const area = $(".note-source-edit", host);
    if (!area || area.dataset.ready) return;
    area.dataset.ready = "1";
    const n = chosen();
    const edit = editing = { name: n.name, rev: n.rev, text: n.text, dirty: false, root: desk.workspace.brain };
    area.value = n.text;
    area.addEventListener("input", () => {
      edit.text = area.value;
      if (!edit.dirty) {
        edit.dirty = true;
        draw();
      }
      save.soon();
    });
    area.focus();
  },
  leave() {
    const edit = editing;
    editing = null;
    ui.notes.source = false;
    save.cancel();
    if (!edit?.dirty) return;
    flush(edit).catch(error => {
      sheet(`<div class="sheet-body"><h2>Unsaved changes to ${esc(edit.name)}</h2><p>${esc(error.message)}</p>
        <textarea readonly rows="10" aria-label="Unsaved note">${esc(edit.text)}</textarea></div>
        <div class="sheet-foot"><button class="btn" data-close>Close</button><button class="btn btn--primary" data-act="copyUnsaved">Copy edits</button></div>`);
    });
  },
});

let editing = null;
const save = debounce(() => attempt(flush), SAVE_MS);
async function flush(edit = editing) {
  if (!edit?.dirty) return;
  await saveEdits(edit, async patch => {
    const list = await call("saveNote", { ...patch, root: edit.root });
    if (edit.root === desk.workspace.brain) take(list);
    return list.find(n => n.name === edit.name)?.rev;
  });
}
async function finishEditing() {
  save.cancel();
  const edit = editing;
  await flush(edit);
  if (editing !== edit) return;
  editing = null;
  ui.notes.source = false;
}
async function select(name) {
  await finishEditing();
  Object.assign(ui.notes, { selected: name, tagging: false });
  draw(() => $(".split-detail")?.scrollTo(0, 0));
}
async function write(n, text) {
  take(await call("saveNote", { name: n.name, text, rev: n.rev }));
}
async function changeTags(fn) {
  await finishEditing();
  const n = chosen();
  await write(n, withTags(n.text, fn(frontmatter(n.text).tags)));
}
export async function newNote() {
  await finishEditing();
  let n = 1,
    name = "New Note";
  if (!loaded) await refresh();
  while (noteNamed("Notes/" + name) || noteNamed(name)) name = "New Note " + ++n;
  const before = new Set(notes.map((x) => x.name));
  const list = await call("saveNote", { name, text: "" });
  go("notes");
  take(list);
  await select(list.find((x) => !before.has(x.name))?.name);
  ui.notes.folder = folderOf(chosen());
  renameSheet(chosen(), () => {
    ui.notes.source = true;
    draw();
  });
}
function renameSheet(n, then) {
  const s = sheet(`<form class="sheet-body"><h2>Name This Note</h2><div class="field"><input name="name" maxlength="80" value="${esc(titleOf(n))}" aria-label="Note name" autocomplete="off"></div></form><div class="sheet-foot"><button class="btn btn--wide" data-close>Cancel</button><button class="btn btn--primary btn--wide" data-save>Save</button></div>`, { onClose: then });
  const input = $("input", s);
  input.select();
  const go = () =>
    attempt(async () => {
      const to = input.value.trim();
      if (to && to !== titleOf(n)) {
        const r = await call("renameNote", { name: n.name, to, rev: noteNamed(n.name).rev });
        take(r.notes);
        ui.notes.selected = r.name;
      }
      s.close();
    });
  $("[data-save]", s).addEventListener("click", go);
  $("form", s).addEventListener("submit", go);
}
async function remove(name) {
  if (editing?.name === name) await finishEditing();
  const items = listed(),
    n = items.findIndex((x) => x.name === name),
    next = items[n + 1]?.name || items[n - 1]?.name || null;
  const undo = await call("removeNote", { name, rev: noteNamed(name)?.rev });
  await refresh();
  if (ui.notes.selected === name) await select(next);
  toast("Deleted " + name.split("/").pop(), { icon: "trash-2", undo: async () => take(await call("restoreNote", undo)) });
}
onSwipe("note", remove);
async function openNamed(name) {
  const q = name.toLowerCase();
  if (!loaded) await refresh();
  const n = notes.find((x) => x.name.toLowerCase() === q) || notes.find((x) => titleOf(x).toLowerCase() === q.split("/").pop());
  if (!n) return toast("No note named " + name, { icon: "info" });
  if (folderOf(n) !== ui.notes.folder) ui.notes.folder = folderOf(n);
  Object.assign(ui.notes, { search: "", tag: null });
  await select(n.name);
  go("notes");
}
export const openNote = openNamed;
export const allNotes = async () => {
  if (!loaded) await refresh();
  return notes;
};

function map() {
  const shown = notes.filter((n) => !HIDDEN.test(n.name)),
    edges = connect(shown),
    { points, pairs } = spread(shown.map((n) => n.name), edges),
    all = [...points.values()];
  if (!all.length) return toast("No notes to show yet", { icon: "network" });
  const xs = all.map((p) => p.x),
    ys = all.map((p) => p.y),
    pad = 70;
  const full = { x: Math.min(...xs) - pad, y: Math.min(...ys) - pad, w: Math.max(...xs) - Math.min(...xs) + pad * 2, h: Math.max(...ys) - Math.min(...ys) + pad * 2 };
  let view = { ...full };
  const s = sheet(`<div class="sheet-body"><div class="graph-bar"><h2>Vault Map</h2><span class="graph-count">${count(all.length, "note")}, ${count(pairs.length, "link")}</span><button class="btn btn--pill" data-fit>Fit</button></div>
      <div class="field">${icon("search")}<input type="search" placeholder="Find a note" aria-label="Find a note"></div><div class="vault-map-host"></div></div>
      <div class="sheet-foot"><button class="btn btn--pill btn--primary btn--wide" data-close>Done</button></div>`, { cls: "graph-sheet glass" });
  const svg = element(`<svg class="vault-map" role="img" aria-label="Map of linked notes">${pairs.map(([a, b]) => `<line data-a="${esc(a.name)}" data-b="${esc(b.name)}" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}"/>`).join("")}${all.map((p) => `<g data-name="${esc(p.name)}" transform="translate(${p.x} ${p.y})" tabindex="0" role="button" aria-label="${esc(p.name)}"><circle r="${5 + Math.min(9, p.degree * 1.4)}"/><text y="${20 + Math.min(9, p.degree * 1.4)}">${esc(p.name.split("/").pop().slice(0, 28))}</text></g>`).join("")}</svg>`);
  $(".vault-map-host", s).append(svg);
  const look = () => svg.setAttribute("viewBox", [view.x, view.y, view.w, view.h].join(" "));
  look();
  svg.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = svg.getBoundingClientRect(),
      scale = Math.max(view.w / r.width, view.h / r.height);
    if (e.ctrlKey || e.metaKey) {
      const k = Math.exp(e.deltaY * 0.01),
        px = (e.clientX - r.left) / r.width,
        py = (e.clientY - r.top) / r.height,
        w = Math.max(120, Math.min(full.w * 3, view.w * k)),
        h = (w / view.w) * view.h;
      view = { x: view.x + (view.w - w) * px, y: view.y + (view.h - h) * py, w, h };
    } else view = { ...view, x: view.x + e.deltaX * scale, y: view.y + e.deltaY * scale };
    look();
  }, { passive: false });
  let held = null;
  svg.addEventListener("pointerdown", (e) => (held = { x: e.clientX, y: e.clientY, view, moved: false }));
  svg.addEventListener("pointermove", (e) => {
    if (!held || !e.buttons) return;
    const r = svg.getBoundingClientRect(),
      scale = Math.max(view.w / r.width, view.h / r.height);
    if (Math.hypot(e.clientX - held.x, e.clientY - held.y) > 4) held.moved = true;
    view = { ...held.view, x: held.view.x - (e.clientX - held.x) * scale, y: held.view.y - (e.clientY - held.y) * scale };
    look();
  });
  const near = (name) => new Set([name, ...edges.filter((e) => e.includes(name)).flat()]);
  const light = (names) => {
    for (const g of $$("g", svg)) g.classList.toggle("dim", !!names && !names.has(g.dataset.name));
    for (const l of $$("line", svg)) l.classList.toggle("dim", !!names && !(names.has(l.dataset.a) && names.has(l.dataset.b)));
  };
  svg.addEventListener("pointerover", (e) => light(e.target.closest("g") ? near(e.target.closest("g").dataset.name) : null));
  const open = (g) => {
    s.close();
    attempt(() => openNamed(g.dataset.name));
  };
  svg.addEventListener("click", (e) => e.target.closest("g") && !held?.moved && open(e.target.closest("g")));
  svg.addEventListener("keydown", (e) => e.key === "Enter" && e.target.closest("g") && open(e.target.closest("g")));
  $("[data-fit]", s).addEventListener("click", () => ((view = { ...full }), look()));
  $("input", s).addEventListener("input", (e) => {
    const q = e.target.value.trim().toLowerCase();
    light(q ? new Set(all.map((p) => p.name).filter((n) => n.toLowerCase().includes(q))) : null);
  });
}
toolbarFor("notes", () => `<div class="capsule glass"><button class="ib" data-act="noteMap" data-tip="Vault Map" aria-label="Vault Map">${icon("network")}</button><button class="ib" data-act="newNote" data-tip="New Note" aria-label="New Note"${hint("newNote")}>${icon("square-pen")}</button>${chosen() ? `<button class="ib" data-act="shareNote" data-tip="Share" aria-label="Share">${icon("share")}</button>` : ""}</div>`);
const useFolder = async (folder) => {
  Object.assign(ui.notes, { folder, tag: null, search: "" });
  await select(listed()[0]?.name || null);
};
act({
  copyUnsaved: t => copy($("textarea", t.closest(".sheet")).value),
  newNote,
  "key:newNote": newNote,
  noteMap: map,
  shareNote: async () => {
    await finishEditing();
    draw();
    await call("shareNote", { name: chosen().name });
  },
  openNote: (t) => openNamed(t.dataset.name),
  openNoteNamed: (t) => openNamed(t.dataset.name),
  noteSearch: (t) => {
    ui.notes.search = t.value;
    draw();
  },
  noteFolders: (t) =>
    menu(t, [
      { label: "All Notes", sub: count(notes.length, "note"), check: ui.notes.folder === "All", run: () => useFolder("All") },
      "-",
      ...folders().map((f) => ({ label: f, sub: count(notes.filter((n) => folderOf(n) === f).length, "note"), check: ui.notes.folder === f, run: () => useFolder(f) })),
      "-",
      { icon: "hard-drive", label: "Change Vault Folder…", sub: short(desk.workspace.brain), run: changeVault },
      { icon: "folder-search", label: "Show in Finder", run: () => call("revealFolder", { path: desk.workspace.brain }) },
    ]),
  editNote: async () => {
    if (ui.notes.source) await finishEditing();
    else ui.notes.source = true;
    draw();
  },
  filterTag: (t) => {
    ui.notes.tag = ui.notes.tag === t.dataset.tag ? null : t.dataset.tag;
    draw();
  },
  startTag: () => {
    ui.notes.tagging = true;
    draw(() => $(".yaml-tag-input")?.focus());
  },
  addTag: (form) => {
    const tag = form.elements.tag.value.trim().replace(/^#+/, "").replace(/[\s,[\]]+/g, "-");
    ui.notes.tagging = false;
    draw();
    if (tag) return changeTags((tags) => [...new Set([...tags, tag])].slice(0, TAGS_SHOWN * 2));
  },
  removeTag: (t) => changeTags((tags) => tags.filter((x) => x !== t.dataset.tag)),
  sendNote: (t) =>
    menu(t, [{ header: "Send to" }, ...agents().filter((a) => a.chatty).map((a) => ({ avatar: avatar(a, "avatar--xs", { still: true }), label: a.name, sub: a.role || a.label, run: () => attach(a.id, [{ kind: "note", name: ui.notes.selected, meta: "Note" }]) }))], "end"),
  copyNote: () => copy(editing?.text ?? chosen().text),
  noteMore: (t) => {
    const n = chosen();
    menu(t, [
      { icon: "pencil", label: "Rename…", run: async () => (await finishEditing(), renameSheet(chosen())) },
      "-",
      { icon: "trash-2", label: "Delete Note", danger: true, run: () => remove(n.name) },
    ], "end");
  },
});
async function changeVault() {
  await finishEditing();
  const path = await call("chooseFolder", { title: "Choose a notes folder", start: desk.workspace.brain, message: "Any folder of Markdown notes works, such as an Obsidian vault." });
  if (!path) return;
  confirm({
    title: "Use this folder for shared notes?",
    text: short(path) + " becomes the notes every agent reads and writes. Your current notes stay where they are.",
    actions: [{ label: "Use Folder", style: "btn--primary", run: async () => (await call("setBrain", { path }), refresh()) }, { label: "Cancel" }],
  });
}
