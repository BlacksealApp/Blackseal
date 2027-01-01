import type { Point } from "../graph.js";
import type { Edit } from "../note-save.js";
import { REVEAL } from "../system.js";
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
import { modelSummary } from "../models.js";
import { onSwipe, swipeRow } from "../swipe.js";
import { attach } from "./compose.js";
import { short } from "./folders.js";
import { toolbarFor } from "./toolbar.js";

const SAVE_MS = 700;
const ROWS = 200;
const TAGS_SHOWN = 12;
const HIDDEN = /^(AGENTS|CLAUDE|README|BLACKSEAL)$/;
const ICONS: Record<string, string> = { Notes: "notebook", Briefs: "clipboard-list", Roles: "users-round", Projects: "folder", Deliveries: "inbox" };

interface Note {
  name: string;
  text: string;
  at: number;
  rev: string;
}
let notes: Note[] = [],
  loaded = false;
const titleOf = (n: { name: string }) => n.name.split("/").pop()!;
const folderOf = (n: { name: string }) => (n.name.includes("/") ? n.name.split("/")[0]! : "Shared");
const noteNamed = (name: string | null | undefined) => notes.find((n) => n.name === name);
const chosen = () => noteNamed(ui.notes.selected);

function take(list: Note[]) {
  notes = list;
  loaded = true;
  draw();
}
const refresh = async () => take(await call<Note[]>("notes"));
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
function row(n: Note) {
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
function tagBar(n: Note) {
  const { tags } = frontmatter(n.text);
  const chips = tags.map((t) => `<span class="yaml-tag-wrap"><button type="button" class="yaml-chip yaml-chip--tag" data-act="filterTag" data-tag="${esc(t)}" aria-pressed="${ui.notes.tag === t}" title="Show notes tagged ${esc(t)}">#${esc(t)}</button><button type="button" class="yaml-tag-x" data-act="removeTag" data-tag="${esc(t)}" aria-label="Remove tag ${esc(t)}">${icon("x")}</button></span>`);
  const add = ui.notes.tagging
    ? `<form class="yaml-add-wrap" data-form="addTag"><span class="yaml-hash">#</span><input class="yaml-tag-input" name="tag" maxlength="40" autocomplete="off" aria-label="New tag"></form>`
    : `<button type="button" class="yaml-chip yaml-chip--add" data-act="startTag">${icon("plus")}<span>Add tag</span></button>`;
  return `<div class="note-yaml">${chips.join("")}${add}</div>`;
}
function detail(n: Note) {
  const { source } = ui.notes,
    { body } = frontmatter(n.text),
    base = titleOf(n).toLowerCase(),
    back = notes.filter((x) => x !== n && linksOf(x.text).some((l) => l === n.name.toLowerCase() || l.split("/").pop() === base));
  const text = body.replace(/^\s*#\s+(.+)\n?/, (all, title: string) => (title.trim().toLowerCase() === base ? "" : all));
  return `<header class="note-vault-head"><div class="note-vault-top"><span class="note-vault-meta">${esc(folderOf(n))} · ${editing?.dirty ? "Saving…" : "Updated " + agoPhrase(n.at)}</span>
      <div class="note-vault-acts"><button type="button" class="btn btn--pill note-send-btn" data-act="sendNote" aria-haspopup="menu">${icon("send")}<span>Send to agent</span>${icon("chevron-down")}</button>
        <button type="button" class="btn btn--pill note-source-toggle${source ? " on" : ""}" data-act="editNote" aria-pressed="${source}">${icon(source ? "check" : "pencil")}<span>${source ? "Done" : "Edit"}</span></button>
        <button type="button" class="ib" data-act="copyNote" data-tip="Copy Markdown" aria-label="Copy Markdown">${icon("copy")}</button>
        <button type="button" class="ib" data-act="noteMore" data-tip="More" aria-label="More" aria-haspopup="menu">${icon("ellipsis")}</button></div></div>${tagBar(n)}</header>
    <div class="note-body-host" data-key="${esc(n.name)}-${source ? "edit" : "read"}"><div class="note-editor-shell">
      <h1 class="note-title-inp">${esc(titleOf(n))}</h1>
      ${source ? `<textarea class="note-source-edit" data-live spellcheck="true" aria-label="Note text"></textarea>` : `<article class="note-page md selectable">${text.trim() ? markdown(text, { wiki: true }) : `<p class="note-blank">Empty. Choose Edit to start writing.</p>`}</article>`}
      ${back.length && !source ? `<div class="note-backlinks"><h4>Linked from</h4><div class="bl-row">${back.slice(0, 20).map((b) => `<button type="button" class="btn btn--pill" data-act="openNote" data-name="${esc(b.name)}">${icon("file-text")}<span>${esc(titleOf(b))}</span></button>`).join("")}</div></div>` : ""}
    </div></div>`;
}
page("notes", {
  html() {
    const items = listed(),
      { folder, search, tag } = ui.notes,
      n = chosen();
    const blank = !loaded ? "" : `<div class="empty"><div class="e-icon">${icon(search ? "search" : "notebook")}</div><h3>${search || tag ? "No matches" : "No notes here"}</h3><p>${search || tag ? "Try another search." : "Notes are shared with every agent."}</p></div>`;
    return `<div class="split"><div class="split-list scroll">
        <div class="notes-list-bar"><button class="popup popup--plain" data-act="noteFolders" aria-haspopup="menu">${icon(ICONS[folder] || "folder")}<span>${esc(folder === "All" ? "All notes" : folder)}</span>${icon("chevrons-up-down")}</button></div>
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
    const area = $<HTMLTextAreaElement>(".note-source-edit", host);
    if (!area || area.dataset.ready) return;
    area.dataset.ready = "1";
    const n = chosen()!;
    const edit: EditState = editing = { name: n.name, rev: n.rev, text: n.text, dirty: false, root: desk.workspace.brain };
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
    flush(edit).catch((error: Error) => {
      sheet(`<div class="sheet-body"><h2>Unsaved changes to ${esc(edit.name)}</h2><p>${esc(error.message)}</p>
        <textarea class="field" readonly rows="10" aria-label="Unsaved note">${esc(edit.text)}</textarea></div>
        <div class="sheet-foot"><button class="btn" data-close>Close</button><button class="btn btn--primary" data-act="copyUnsaved">Copy edits</button></div>`);
    });
  },
});

type EditState = Edit & { root: string };
let editing: EditState | null = null;
const save = debounce(() => attempt(flush), SAVE_MS);
async function flush(edit = editing) {
  if (!edit?.dirty) return;
  await saveEdits(edit, async patch => {
    const list = await call<Note[]>("saveNote", { ...patch, root: edit.root });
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
async function select(name: string | null | undefined) {
  await finishEditing();
  Object.assign(ui.notes, { selected: name, tagging: false });
  draw(() => $(".split-detail")?.scrollTo(0, 0));
}
async function write(n: Note, text: string) {
  take(await call<Note[]>("saveNote", { name: n.name, text, rev: n.rev }));
}
async function changeTags(fn: (tags: string[]) => string[]) {
  await finishEditing();
  const n = chosen();
  await write(n!, withTags(n!.text, fn(frontmatter(n!.text).tags)));
}
export async function newNote() {
  await finishEditing();
  let n = 1,
    name = "New Note";
  if (!loaded) await refresh();
  while (noteNamed("Notes/" + name) || noteNamed(name)) name = "New Note " + ++n;
  const before = new Set(notes.map((x) => x.name));
  const list = await call<Note[]>("saveNote", { name, text: "" });
  go("notes");
  take(list);
  await select(list.find((x) => !before.has(x.name))?.name);
  ui.notes.folder = folderOf(chosen()!);
  renameSheet(chosen()!, () => {
    ui.notes.source = true;
    draw();
  });
}
function renameSheet(n: Note, then?: () => unknown) {
  const s = sheet(`<form class="sheet-body"><h2>Name this note</h2><div class="field"><input name="name" maxlength="80" value="${esc(titleOf(n))}" aria-label="Note name" autocomplete="off"></div></form><div class="sheet-foot"><button class="btn btn--wide" data-close>Cancel</button><button class="btn btn--primary btn--wide" data-save>Save</button></div>`, { onClose: then });
  const input = $<HTMLInputElement>("input", s)!;
  input.select();
  const go = () =>
    attempt(async () => {
      const to = input.value.trim();
      if (to && to !== titleOf(n)) {
        const r = await call<{ notes: Note[]; name: string }>("renameNote", { name: n.name, to, rev: noteNamed(n.name)!.rev });
        take(r.notes);
        ui.notes.selected = r.name;
      }
      s.close();
    });
  $("[data-save]", s)!.addEventListener("click", go);
  $("form", s)!.addEventListener("submit", go);
}
async function remove(name: string) {
  if (editing?.name === name) await finishEditing();
  const items = listed(),
    n = items.findIndex((x) => x.name === name),
    next = items[n + 1]?.name || items[n - 1]?.name || null;
  const undo = await call("removeNote", { name, rev: noteNamed(name)?.rev });
  await refresh();
  if (ui.notes.selected === name) await select(next);
  toast("Deleted " + name.split("/").pop(), { icon: "trash-2", undo: async () => take(await call<Note[]>("restoreNote", undo as object)) });
}
onSwipe("note", remove);
async function openNamed(name: string) {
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
  const xs = all.map((p) => p.x!),
    ys = all.map((p) => p.y!);
  const full = { x: Math.min(...xs) - 96, y: Math.min(...ys) - 64,
    w: Math.max(...xs) - Math.min(...xs) + 192, h: Math.max(...ys) - Math.min(...ys) + 128 };
  for (const [axis, size, min] of [["x", "w", 720], ["y", "h", 400]] as ["x" | "y", "w" | "h", number][]) {
    if (full[size] >= min) continue;
    full[axis] -= (min - full[size]) / 2;
    full[size] = min;
  }
  let view = { ...full };
  let activeFolder: string | null = null;
  const colors: Record<string, string> = { Notes: "var(--accent)", Briefs: "var(--indigo)", Deliveries: "var(--teal)", Roles: "var(--purple)" };
  const color = (p: Point) => colors[folderOf(p)] || "var(--mint)";
  const folderList = [...new Set(all.map(folderOf))].sort();
  const legendHtml = folderList.map(f => `<button type="button" class="vg-leg-btn" data-folder="${esc(f)}" aria-pressed="false"><i style="background:${colors[f] || "var(--mint)"}"></i><span>${esc(f)}</span></button>`).join("");
  const s = sheet(`<div class="sheet-body"><div class="graph-bar"><h2>Vault map</h2><span class="graph-count">${count(all.length, "note")} · ${count(pairs.length, "link")}</span></div>
    <div class="vg-controls"><div class="field vg-search">${icon("search")}<input type="search" placeholder="Filter notes…" aria-label="Filter vault map"></div>
      <div class="vg-tools"><div class="vg-zoom-grp" role="group" aria-label="Zoom">
      <button class="ib vg-zbtn" data-zoom="out" aria-label="Zoom out">${icon("minus")}</button><span class="vg-zpct"></span>
      <button class="ib vg-zbtn" data-zoom="in" aria-label="Zoom in">${icon("plus")}</button></div>
      <button class="btn btn--pill" data-fit>Fit</button></div></div>
    <div class="vg-wrap"><div class="vg-legend">${legendHtml}</div>
      <div class="vg-canvas"><div class="vg-hover-card" aria-hidden="true"></div></div></div></div>
    <div class="sheet-foot"><button class="btn btn--pill btn--primary btn--wide" data-close>Done</button></div>`, { cls: "graph-sheet glass", autoFocus: false });
  const edge = ([a, b]: [Point, Point]) => {
    const dx = b.x! - a.x!, dy = b.y! - a.y!, len = Math.max(1, Math.hypot(dx, dy));
    const curve = Math.min(28, len * 0.12);
    const x = (a.x! + b.x!) / 2 - (dy / len) * curve;
    const y = (a.y! + b.y!) / 2 + (dx / len) * curve;
    return `<path class="vg-edge" data-a="${esc(a.name)}" data-b="${esc(b.name)}" d="M${a.x},${a.y} Q${x.toFixed(1)},${y.toFixed(1)} ${b.x},${b.y}"/>`;
  };
  const radiusOf = (p: Point) => Math.round((4.8 + Math.min(p.degree, 8) * 1.15) * 10) / 10;
  const trimTitle = (t: string) => {
    const chars = Array.from(t);
    return chars.length > 22 ? chars.slice(0, 21).join("") + "…" : t;
  };
  const node = (p: Point) => {
    const r = radiusOf(p);
    const hub = p.degree >= 2;
    return `<g class="vg-node${hub ? " hub" : ""}${ui.notes.selected === p.name ? " active" : ""}" data-name="${esc(p.name)}" data-folder="${esc(folderOf(p))}" transform="translate(${p.x} ${p.y})" tabindex="0" role="button" aria-label="${esc(p.name)}">
      <circle class="vg-halo" r="${(r + 5).toFixed(1)}" fill="${color(p)}"/><circle class="vg-dot" r="${r}" fill="${color(p)}"/><text class="vg-label" y="${(r + 13).toFixed(1)}" text-anchor="middle">${esc(trimTitle(titleOf(p)))}</text></g>`;
  };
  const svg = element(`<svg class="vault-map vg-svg" role="group" aria-label="Map of linked notes">${pairs.map(edge).join("")}${all.map(node).join("")}</svg>`) as Element as SVGSVGElement;
  $(".vg-canvas", s)!.prepend(svg);
  const look = () => {
    svg.setAttribute("viewBox", [view.x, view.y, view.w, view.h].join(" "));
    $(".vg-zpct", s)!.textContent = Math.round(full.w / view.w * 100) + "%";
  };
  const zoom = (factor: number, x = view.x + view.w / 2, y = view.y + view.h / 2) => {
    const w = Math.max(120, Math.min(full.w * 3, view.w * factor)), ratio = w / view.w;
    view = { x: x + (view.x - x) * ratio, y: y + (view.y - y) * ratio, w, h: view.h * ratio };
    look();
  };
  for (const button of $$("[data-zoom]", s)) button.onclick = () => zoom(button.dataset.zoom === "in" ? 0.8 : 1.25);
  $("[data-fit]", s)!.onclick = () => { view = { ...full }; look(); };
  look();
  svg.addEventListener("wheel", e => {
    e.preventDefault();
    const matrix = svg.getScreenCTM()!.inverse();
    if (e.ctrlKey || e.metaKey) {
      const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix);
      zoom(Math.exp(e.deltaY * 0.01), p.x, p.y);
    } else {
      view.x += e.deltaX * matrix.a;
      view.y += e.deltaY * matrix.d;
      look();
    }
  }, { passive: false });
  const input = $<HTMLInputElement>("input", s)!, card = $(".vg-hover-card", s)!;
  function highlight(g: SVGElement | null | undefined) {
    const name = g?.dataset.name, q = input.value.trim().toLowerCase();
    const matches = name ? new Set(edges.filter(e => e.includes(name)).flat().concat(name))
      : new Set(shown.filter(n => (!activeFolder || folderOf(points.get(n.name)!) === activeFolder) && (!q || (n.name + " " + n.text).toLowerCase().includes(q))).map(n => n.name));
    for (const el of $$(".vg-node", svg)) {
      el.classList.toggle("dim", !matches.has(el.dataset.name!));
      el.classList.toggle("hot", name === el.dataset.name);
    }
    for (const el of $$(".vg-edge", svg)) {
      const { a, b } = el.dataset;
      el.classList.toggle("dim", !matches.has(a!) || !matches.has(b!));
      el.classList.toggle("hot", name === a || name === b);
    }
    card.classList.toggle("on", !!name);
    if (!name) return;
    const p = points.get(name)!, { tags, body } = frontmatter(noteNamed(name)?.text);
    card.innerHTML = `<div class="vg-hc-head"><span class="vg-hc-folder"><i style="background:${color(p)}"></i>${esc(folderOf(p))}</span><span class="vg-hc-links">${count(p.degree, "link")}</span></div>
      <div class="vg-hc-title">${esc(titleOf(p))}</div><p class="vg-hc-excerpt">${esc(plain(body, 130))}</p><div class="vg-hc-foot"><div class="vg-hc-tags">${tags.slice(0, 3).map(t => `<span>#${esc(t)}</span>`).join("")}</div><span class="vg-hc-open">Click to open</span></div>`;
  }
  for (const btn of $$(".vg-leg-btn", s)) {
    btn.onclick = () => {
      const f = btn.dataset.folder!;
      activeFolder = activeFolder === f ? null : f;
      for (const b of $$(".vg-leg-btn", s)) {
        const on = b.dataset.folder === activeFolder;
        b.classList.toggle("on", on);
        b.setAttribute("aria-pressed", String(on));
      }
      highlight(null);
    };
  }
  input.oninput = () => highlight(null);
  svg.onpointerover = e => { if ((e.target as Element).closest("g") !== (e.relatedTarget as Element | null)?.closest?.("g")) highlight((e.target as Element).closest<SVGElement>("g")); };
  svg.onpointerleave = () => highlight(null);
  svg.addEventListener("focusin", e => highlight((e.target as Element).closest<SVGElement>("g")));
  svg.addEventListener("focusout", () => highlight(null));
  let held: { x: number; y: number; view: typeof full; moved: boolean } | undefined;
  svg.onpointerdown = e => { held = { x: e.clientX, y: e.clientY, view, moved: false }; };
  svg.onpointermove = e => {
    if (!held || !e.buttons || Math.hypot(e.clientX - held.x, e.clientY - held.y) < 4 && !held.moved) return;
    if (!held.moved) {
      svg.setPointerCapture(e.pointerId);
      svg.classList.add("grabbing");
      held.moved = true;
      highlight(null);
    }
    const scale = svg.getScreenCTM()!.inverse().a;
    view = { ...held.view, x: held.view.x - (e.clientX - held.x) * scale, y: held.view.y - (e.clientY - held.y) * scale };
    look();
  };
  svg.onlostpointercapture = () => svg.classList.remove("grabbing");
  const open = (g: SVGElement) => {
    s.close();
    attempt(() => openNamed(g.dataset.name!));
  };
  svg.onclick = e => (e.target as Element).closest("g") && !held?.moved && open((e.target as Element).closest<SVGElement>("g")!);
  svg.onkeydown = e => {
    if (!["Enter", " "].includes(e.key) || !(e.target as Element).closest("g")) return;
    e.preventDefault();
    e.stopPropagation();
    open((e.target as Element).closest<SVGElement>("g")!);
  };
}
toolbarFor("notes", () => `<div class="capsule glass"><button class="ib" data-act="noteMap" data-tip="Vault map" aria-label="Vault map">${icon("network")}</button><button class="ib" data-act="newNote" data-tip="New note" aria-label="New note"${hint("newNote")}>${icon("square-pen")}</button></div>`);
const shareNote = async () => {
  await finishEditing();
  draw();
  await call("shareNote", { name: chosen()!.name });
};
const useFolder = async (folder: string) => {
  Object.assign(ui.notes, { folder, tag: null, search: "" });
  await select(listed()[0]?.name || null);
};
act({
  copyUnsaved: t => copy($<HTMLTextAreaElement>("textarea", t.closest(".sheet")!)!.value),
  newNote,
  "key:newNote": newNote,
  noteMap: map,
  shareNote,
  openNote: (t) => openNamed(t.dataset.name!),
  openNoteNamed: (t) => openNamed(t.dataset.name!),
  noteSearch: (t) => {
    ui.notes.search = (t as HTMLInputElement).value;
    draw();
  },
  noteFolders: (t) =>
    menu(t, [
      { label: "All notes", sub: count(notes.length, "note"), check: ui.notes.folder === "All", run: () => useFolder("All") },
      "-",
      ...folders().map((f) => ({ label: f, sub: count(notes.filter((n) => folderOf(n) === f).length, "note"), check: ui.notes.folder === f, run: () => useFolder(f) })),
      "-",
      { icon: "hard-drive", label: "Change vault folder", sub: short(desk.workspace.brain), run: changeVault },
      { icon: "folder-search", label: REVEAL, run: () => call("revealFolder", { path: desk.workspace.brain }) },
    ]),
  editNote: async () => {
    if (ui.notes.source) await finishEditing();
    else ui.notes.source = true;
    draw();
  },
  filterTag: (t) => {
    ui.notes.tag = ui.notes.tag === t.dataset.tag ? null : t.dataset.tag!;
    draw();
  },
  startTag: () => {
    ui.notes.tagging = true;
    draw(() => $(".yaml-tag-input")?.focus());
  },
  addTag: (form): Promise<void> | void => {
    const tag = ((form as HTMLFormElement).elements as unknown as { tag: HTMLInputElement }).tag.value.trim().replace(/^#+/, "").replace(/[\s,[\]]+/g, "-");
    ui.notes.tagging = false;
    draw();
    if (tag) return changeTags((tags) => [...new Set([...tags, tag])].slice(0, TAGS_SHOWN * 2));
  },
  removeTag: (t) => changeTags((tags) => tags.filter((x) => x !== t.dataset.tag)),
  sendNote: (t) =>
    menu(t, [{ header: "Send to" }, ...agents().filter((a) => a.chatty).map((a) => ({ avatar: avatar(a, "avatar--xs", { still: true }), label: a.name, sub: a.role || modelSummary(a), run: () => attach(a.id, [{ kind: "note", name: ui.notes.selected!, meta: "Note" }]) }))], "end"),
  copyNote: () => copy((editing as EditState | null)?.text ?? chosen()!.text),
  noteMore: (t) => {
    const n = chosen()!;
    menu(t, [
      { icon: "pencil", label: "Rename", run: async () => (await finishEditing(), renameSheet(chosen()!)) },
      { icon: "share", label: "Share", run: shareNote },
      "-",
      { icon: "trash-2", label: "Delete note", danger: true, run: () => remove(n.name) },
    ], "end");
  },
});
async function changeVault() {
  await finishEditing();
  const path = await call<string | null>("chooseFolder", { title: "Choose a notes folder", start: desk.workspace.brain, message: "Any folder of Markdown notes works, such as an Obsidian vault." });
  if (!path) return;
  confirm({
    title: "Use this folder for shared notes?",
    text: short(path) + " becomes the notes every agent reads and writes. Your current notes stay where they are.",
    actions: [{ label: "Use folder", style: "btn--primary", run: async () => (await call("setBrain", { path }), refresh()) }, { label: "Cancel" }],
  });
}
