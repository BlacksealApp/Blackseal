import type { Todo, Transcript } from "../transcript.js";
import type { Align } from "../overlay.js";
import type { Agent, Models } from "../model.js";
import type { Chip } from "../store.js";
import { DEVICE } from "../system.js";
import { $, $$, element, esc, icon, patchChildren, spinner } from "../dom.js";
import { act, draw, go, placeThumb, run } from "../app.js";
import { avatar } from "../avatar.js";
import { chatOf, draftKey, draftOf, hasDraft, newChat, openChat, resume, send, setPlan, toBottom } from "../chats.js";
import { convoAt } from "../convo.js";
import { compact, extension, money, size, when } from "../format.js";
import { hint, kbd } from "../keys.js";
import { attempt, closeLayers, copy, menu, popover, sheet, toast } from "../overlay.js";
import { agent, agents, call, current, desk, on, pathFor, rememberDrafts, ui } from "../store.js";

interface PickedFile {
  path: string;
  name?: string;
  size?: number;
}

import { effortName, effortOf, effectiveModelId, formatModelId, LEVEL_SUFFIX, levelsOf, modelChoices, modelDisplayName, modelLevel, modelOf, modelsFor } from "../models.js";
export { effortName, effortOf, levelsOf, modelDisplayName, modelLevel, modelOf, modelsFor };
const LONG_PASTE = 1500;
const LONG_LINES = 25;
const QUOTE = 1200;
const CHIP_ICONS: Record<string, string> = { file: "file-text", image: "image", paste: "clipboard", note: "notebook" };
export const TASK = "task";
const draftAt = (id: string) => (id === TASK ? ui.task : draftOf(id));

export function chips(id: string) {
  const list = draftAt(id).chips;
  if (!list.length) return "";
  const x = (i: number, name?: string) => `<button type="button" class="att-x" data-act="dropChip" data-id="${id}" data-i="${i}" aria-label="Remove ${esc(name)}">${icon("x")}</button>`;
  return `<div class="chips">${list
    .map((c, i) =>
      c.kind === "quote"
        ? `<span class="att att--quote"><span class="att-q">${esc(c.text!.slice(0, 200))}</span>${x(i, "quote")}</span>`
        : `<span class="att"><span class="att-ic">${icon(CHIP_ICONS[c.kind] || "file-text")}</span><span class="att-t"><b>${esc(c.name)}</b><small>${esc(c.meta || "")}</small></span>${x(i, c.name)}</span>`,
    )
    .join("")}</div>`;
}
function plan(id: string) {
  const todos = chatOf(id)?.t.todos;
  if (!todos?.length) return "";
  const done = todos.filter((x) => x.status === "completed").length,
    doing = todos.find((x) => x.status === "in_progress");
  const mark = (x: Todo) => (x.status === "completed" ? icon("check") : x.status === "in_progress" ? spinner() : "");
  const cls = (x: Todo) => (x.status === "completed" ? "done" : x.status === "in_progress" ? "doing" : "");
  return `<div class="todo${ui.todosOpen ? " open" : ""}"><button type="button" class="todo-head" data-act="todos" aria-expanded="${ui.todosOpen}"><span class="todo-ring" style="--p:${(done / todos.length) * 100}"></span><b>${done} of ${todos.length} done</b><span class="todo-now">${esc(doing?.text || doing?.content || "")}</span>${icon("chevron-up", "todo-chev")}</button>
    <ol class="todo-list">${todos.map((x) => `<li class="${cls(x)}"><span class="todo-mark">${mark(x)}</span><span>${esc(x.text || x.content)}</span></li>`).join("")}</ol></div>`;
}
function resumeAt(id: string) {
  const times = [
    ...(desk.timers || []).filter((t) => t.reset && t.toId === id).map((t) => t.at),
    ...desk.mail.filter((m) => m.held && m.heldUntil && m.toId === id).map((m) => m.heldUntil),
  ];
  return times.length ? Math.min(...(times as number[])) : null;
}
const resuming = (a: Agent, at: number) =>
  `<div class="stopped-bar" role="status">${icon("clock")}<span>Usage limit reached. Continues ${when(at)}.</span><button type="button" class="btn btn--pill" data-act="cancelResume" data-id="${a.id}">Don’t continue</button></div>`;
const stopped = (a: Agent) =>
  a.status === "stopped" && !isBusy(a)
    ? `<div class="stopped-bar" role="status">${icon("circle-pause")}<span>${esc(a.name)} stopped before finishing.</span><button type="button" class="btn btn--pill btn--primary" data-act="resume" data-id="${a.id}">Resume</button></div>`
    : "";
export function dictation(id: string) {
  const d = ui.dictating;
  if (d?.id !== id) return "";
  return `<div class="dict-bar glass" role="status"><span class="dict-dot" aria-hidden="true"></span><span class="dict-text">${esc(d!.text || (d.state === "working" ? "Finishing…" : "Listening…"))}</span><button type="button" class="btn btn--pill btn--primary" data-act="dictate" data-id="${id}">Insert</button><button type="button" class="btn btn--pill" data-act="dictateCancel">Discard</button></div>`;
}
const micButton = (id: string) =>
  `<button type="button" class="ib${ui.dictating?.id === id ? " on" : ""}" data-act="dictate" data-id="${id}" data-tip="Dictate" aria-label="Dictate" aria-pressed="${ui.dictating?.id === id}"${hint("dictate")}>${icon("mic")}</button>`;
export { micButton };

const contextShare = (a: Agent) => {
  const t = chatOf(a.id)?.t.usage || a.context;
  return t?.used && t?.window ? Math.min(100, Math.round((t.used / t.window) * 100)) : null;
};
const isBusy = (a: Agent) => !!(chatOf(a.id)?.t.busy ?? (a.status === "working"));
export function composer(a: Agent) {
  const waiting = resumeAt(a.id);
  const d = draftOf(a.id),
    busy = isBusy(a),
    ready = hasDraft(a.id),
    planning = chatOf(a.id)?.plan ?? a.plan,
    fast = ui.fast[a.id];
  const placeholder = busy ? `Add to what ${a.name} is doing` : `Message ${a.name}`;
  const share = contextShare(a);
  const modes = [planning && `<button type="button" class="mode-chip" data-act="planFirst" data-id="${a.id}" data-tip="Turn off Plan first">${icon("list-checks")}<span>Plan first</span></button>`, fast && `<button type="button" class="mode-chip" data-act="fast" data-id="${a.id}" data-tip="Turn off Fast">${icon("zap")}<span>Fast</span></button>`];
  return `<form class="composer glass${busy ? " working" : ""}${ready ? " has-text" : ""}" data-form="sendMessage" data-id="${a.id}">
    ${waiting ? resuming(a, waiting) : stopped(a)}${dictation(a.id)}${plan(a.id)}${chips(a.id)}
    <div class="c-row">
      <button type="button" class="ib" data-act="attachMenu" data-id="${a.id}" data-tip="Attach" aria-label="Attach" aria-haspopup="menu">${icon("paperclip")}</button>
      <textarea rows="1" data-grow="220" data-input="draft" data-id="${a.id}" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}">${esc(d.text)}</textarea>
      ${modes.filter(Boolean).join("")}
      ${desk.settings.usagePilot && ui.taskModes[a.id] ? `<span class="chip">${taskModes[ui.taskModes[a.id]!]}</span>` : ""}
      <button type="button" class="ib modes-btn${share !== null && share >= 80 ? " full" : ""}" data-act="modes" data-id="${a.id}" data-tip="Model, context and modes" aria-label="Model, context and modes" aria-haspopup="dialog">${icon("sliders-horizontal")}</button>
      ${micButton(a.id)}
      <button type="submit" class="send go" aria-label="Send" data-tip="${busy ? `Send now. ${esc(a.name)} reads it at the next step.` : "Send"}"${ready ? "" : " disabled"}>${icon("arrow-up")}</button>
      ${busy ? `<button type="button" class="send stop" data-act="stop" data-id="${a.id}" aria-label="Stop" data-tip="Stop"${hint("stop")}>${icon("square")}</button>` : ""}
    </div>
  </form>`;
}

const fieldOf = (id: string) => $<HTMLTextAreaElement>(`textarea[data-input="draft"][data-id="${id}"]`);
const composing = () => current() && fieldOf(current()!.id) && current();
export function showDraft(id: string, focus = true) {
  const field = fieldOf(id);
  if (field && field.value !== draftAt(id).text) field.value = draftAt(id).text;
  rememberDrafts();
  draw(() => {
    const f = fieldOf(id);
    if (!focus || !f) return;
    f.focus({ preventScroll: true });
    f.setSelectionRange(f.value.length, f.value.length);
  });
}
on("fields", (id: string) => showDraft(id, document.activeElement === fieldOf(id)));
export function attach(id: string, list: Chip[], key = draftKey(id)) {
  const target = id === TASK ? ui.task : draftOf(id, key);
  target.chips.push(...list);
  if (id !== TASK && key !== draftKey(id)) return rememberDrafts();
  if (id !== TASK && !fieldOf(id)) go("agent", id);
  showDraft(id);
}
const asChip = (f: PickedFile): Chip => ({ kind: /\.(png|jpe?g|gif|webp)$/i.test(f.path) ? "image" : "file", name: f.name, path: f.path, meta: size(f.size!) || extension(f.path) });
const agentFor = (id: string) => (id === TASK ? ui.task.to : id);
export async function pickFiles(id: string) {
  const key = draftKey(id);
  const files = await attempt(() => call<PickedFile[]>("chooseFiles", { id: agentFor(id) }));
  if (files?.length) attach(id, files.map(asChip), key);
}
export async function addFiles(id: string, list: File[]) {
  const key = draftKey(id);
  const paths: string[] = [],
    blobs: { name: string; data: Uint8Array }[] = [];
  for (const f of list) {
    const where = pathFor(f);
    if (where) paths.push(where);
    else blobs.push({ name: f.name || "Pasted image.png", data: new Uint8Array(await f.arrayBuffer()) });
  }
  attach(id, (await call<PickedFile[]>("dropFiles", { id: agentFor(id), paths, blobs })).map(asChip), key);
}
const quote = (text: string) => ({ kind: "quote", text: text.length > QUOTE ? text.slice(0, QUOTE).trimEnd() + "…" : text });

async function attachMenu(t: HTMLElement) {
  const { id } = t.dataset as { id: string };
  menu(t, [
    { icon: "paperclip", label: "Add files", kbd: kbd("attach"), run: () => pickFiles(id) },
    { icon: "notebook", label: "Add a note", run: () => noteMenu(t, id) },
    { icon: "layers", label: "Context bundle", run: () => bundleSheet(id) },
  ]);
}
async function noteMenu(t: HTMLElement, id: string) {
  const notes = await call<{ name: string }[]>("notes");
  const recent = notes.filter((n) => !/^(AGENTS|Roles\/)/.test(n.name)).slice(0, 12);
  menu(t, [{ header: "Notes" }, ...recent.map((n) => ({ icon: "file-text", label: n.name.split("/").pop(), sub: n.name.includes("/") ? n.name.split("/").slice(0, -1).join("/") : "", run: () => attach(id, [{ kind: "note", name: n.name, meta: "Note" }]) }))]);
}
const estTokens = (text: string) => Math.max(1, Math.round((text || "").length / 4));
async function bundleSheet(id: string) {
  const raw = await call<{ name: string; text: string }[]>("notes");
  const all = raw.filter((n) => !/^(AGENTS|Roles\/)/.test(n.name));
  const picked = new Set<string>();
  let query = "";
  const s = sheet(
    `<div class="sheet-body">${`<div class="field">${icon("search")}<input type="search" data-bundle-q placeholder="Filter Brain notes" aria-label="Filter Brain notes"></div>`}<div data-bundle-list class="list" style="margin-top:12px;max-height:280px;overflow-y:auto"></div><div data-bundle-preview style="margin-top:12px;font:var(--t-callout);color:var(--label-2)"></div></div><div class="sheet-foot"><span data-bundle-sum style="margin-right:auto;font:var(--t-callout);color:var(--label-2)">0 selected</span><button type="button" class="btn btn--pill" data-close>Cancel</button><button type="button" class="btn btn--pill btn--primary" data-bundle-go disabled>Attach bundle</button></div>`,
    { cls: "glass", label: "Context bundle" },
  );
  const listEl = $("[data-bundle-list]", s)!;
  const sumEl = $("[data-bundle-sum]", s)!;
  const prevEl = $("[data-bundle-preview]", s)!;
  const goBtn = $<HTMLButtonElement>("[data-bundle-go]", s)!;
  const render = () => {
    const q = query.trim().toLowerCase();
    const shown = all.filter((n) => !q || n.name.toLowerCase().includes(q) || n.text.toLowerCase().includes(q));
    listEl.innerHTML = shown.length
      ? shown.map((n) => {
          const on = picked.has(n.name);
          const tok = compact(estTokens(n.text));
          const title = n.name.split("/").pop() || n.name;
          const folder = n.name.includes("/") ? n.name.split("/").slice(0, -1).join("/") : "";
          return `<label class="li" style="cursor:pointer"><input type="checkbox" data-bundle-name="${esc(n.name)}"${on ? " checked" : ""}><span class="label"><b>${esc(title)}</b>${folder ? `<small>${esc(folder)}</small>` : ""}</span><span class="value">~${tok} tok</span></label>`;
        }).join("")
      : `<div class="li"><span class="label"><small>No matching notes.</small></span></div>`;
    const chosen = all.filter((n) => picked.has(n.name));
    const total = chosen.reduce((n, x) => n + estTokens(x.text), 0);
    sumEl.textContent = chosen.length ? `${chosen.length} note${chosen.length === 1 ? "" : "s"} · ~${compact(total)} tokens` : "0 selected";
    prevEl.textContent = chosen.length
      ? "Preview: " + chosen.map((n) => n.name.split("/").pop()).join(", ")
      : "Pick only the Brain notes you want to attach to this message.";
    goBtn.disabled = !chosen.length;
  };
  listEl.addEventListener("change", (e) => {
    const box = (e.target as HTMLInputElement).closest<HTMLInputElement>("[data-bundle-name]");
    if (!box) return;
    if (box.checked) picked.add(box.dataset.bundleName!);
    else picked.delete(box.dataset.bundleName!);
    render();
  });
  $<HTMLInputElement>("[data-bundle-q]", s)?.addEventListener("input", (e) => {
    query = (e.target as HTMLInputElement).value;
    render();
  });
  goBtn.addEventListener("click", () => {
    const chosen = all.filter((n) => picked.has(n.name));
    attach(id, chosen.map((n) => ({ kind: "note", name: n.name, meta: `~${compact(estTokens(n.text))} tok` })));
    s.close();
  });
  render();
}

export function setEffort(a: Agent, level: string) {
  if (a.kind === "gemini") {
    if (!level) return call("model", { id: a.id, effort: "" });
    const id = effectiveModelId(a) || "gemini-4-neon-high";
    const base = id.replace(LEVEL_SUFFIX, "");
    const next = base + "-" + level;
    if (LEVEL_SUFFIX.test(id) && modelsFor(a).some((m) => m.id === next))
      return call("model", { id: a.id, model: next, effort: level });
  }
  return call("model", { id: a.id, effort: level });
}
export function modelMenu(t: HTMLElement, a: Agent, align: Align = "end") {
  const list = modelsFor(a);
  if (!list.length) return run("editAgent", t);
  const pick = (model: string) => {
    if (a.kind === "gemini") return call("model", { id: a.id, model, effort: modelLevel(model) });
    const chosen = list.find((m) => m.id === model);
    const keepEffort = !chosen || !a.effort || chosen.levels.includes(a.effort);
    return call("model", { id: a.id, model, ...(keepEffort ? {} : { effort: "" }) });
  };
  const fallback = a.runs?.model ? formatModelId(a.runs.model, a.kind) : "";
  const choices = modelChoices(list, a.kind, a.model, effortOf(a));
  menu(t, [
    { header: "Model" },
    { label: "Default", sub: fallback ? `Uses ${fallback}` : "Whatever " + (a.kind === "gemini" ? "Antigravity" : "the provider") + " uses", check: !a.model, run: () => pick("") },
    ...choices.map((m) => ({ label: m.label, check: m.selected, run: () => pick(m.id) })),
  ], align);
}
const taskModes: Record<string, string> = { quick: "Quick fix", standard: "Standard", deep: "Deep work" };
function contextRow(a: Agent, always = false) {
  const chat = chatOf(a.id),
    use = (chat?.t.usage || a.context) as Transcript["usage"],
    share = contextShare(a);
  const ctxSummary = use?.used
    ? `${compact(use.used)}${use.window ? " of " + compact(use.window) : ""} tokens${use.cost ? " · about " + money(use.cost) : ""}`
    : "";
  const showCtx = always || share !== null || !!use?.used || canContinue(a);
  if (!showCtx) return "";
  const ctxActs = [
    canContinue(a) ? `<button type="button" class="btn btn--pill${share !== null && share >= 80 ? " btn--primary" : ""}" data-act="focusedHandoff" data-id="${a.id}">Hand off</button>` : "",
    use?.used ? `<button type="button" class="btn btn--pill" data-act="newChat" data-id="${a.id}">New conversation</button>` : "",
  ].filter(Boolean).join("");
  return `<div class="li li--col modes-ctx">
    <div class="modes-ctx-head"><b>Context</b>${share !== null ? `<span class="modes-ctx-val${share >= 80 ? " warn" : ""}">${share}%</span>` : ctxSummary ? `<span class="modes-ctx-note">${ctxSummary}</span>` : ""}</div>
    ${share !== null ? `<div class="modes-ctx-bar${share >= 80 ? " warn" : ""}"><i style="width:${share}%"></i></div>` : ""}
    ${share !== null && ctxSummary ? `<span class="modes-ctx-note">${ctxSummary}</span>` : !ctxSummary ? `<span class="modes-ctx-note">Not used yet. Context fills as you chat.</span>` : ""}
    ${ctxActs ? `<div class="modes-ctx-acts">${ctxActs}</div>` : ""}
  </div>`;
}
function modesHtml(a: Agent) {
  const chat = chatOf(a.id),
    levels = levelsOf(a),
    effort = effortOf(a);
  const gemini = a.kind === "gemini";
  const effortRow = levels.length ? `<div class="li li--col"><span class="label"><b>Effort</b><small>More effort thinks longer and uses more of your limit.</small></span>
      <div class="seg" role="tablist" aria-label="Effort"><span ${levels.includes(effort) ? "" : "hidden"} class="thumb" data-own="style"></span>${levels.map((l) => `<button role="tab" data-act="effort" data-id="${a.id}" data-v="${l}" aria-selected="${effort === l}">${effortName(l)}</button>`).join("")}</div></div>` : "";
  return `<div class="modes">
    ${desk.settings.usagePilot ? `<div class="li li--col"><span class="label"><b>Next request</b><small>Quick fix aims for 3 files or 150 lines. Standard aims for 8 or 500. Deep work has no target. Native reads are unmeasured. Effort stays unchanged.</small></span>
      <div class="seg" role="tablist" aria-label="Task mode"><span ${ui.taskModes[a.id] ? "" : "hidden"} class="thumb" data-own="style"></span>${Object.entries(taskModes).map(([key, label]) => `<button role="tab" data-act="taskMode" data-id="${a.id}" data-v="${key}" aria-selected="${ui.taskModes[a.id] === key}">${label}</button>`).join("")}</div></div>` : ""}
    <div class="li"><span class="label"><b>Model</b></span><button class="popup" data-act="modelMenu" data-id="${a.id}"><span>${esc(modelDisplayName(a))}</span>${icon("chevrons-up-down")}</button></div>
    ${effortRow}
    ${gemini ? "" : `<div class="li"><span class="label"><b>Plan first</b><small>${esc(a.name)} shows a plan before changing files.</small></span>${kbd("plan") ? `<kbd>${kbd("plan")}</kbd>` : ""}<button class="switch" role="switch" data-act="planFirst" data-id="${a.id}" aria-label="Plan first" aria-checked="${!!(chat?.plan ?? a.plan)}"></button></div>
    <div class="li"><span class="label"><b>Fast</b><small>Quicker replies that use your limit faster.</small></span>${kbd("fastMode") ? `<kbd>${kbd("fastMode")}</kbd>` : ""}<button class="switch" role="switch" data-act="fast" data-id="${a.id}" aria-label="Fast" aria-checked="${!!ui.fast[a.id]}"></button></div>`}
    ${contextRow(a)}
  </div>`;
}
const contextHtml = (a: Agent) => `<div class="modes">${contextRow(a, true)}</div>`;
let openModes: { el: HTMLElement; id: string; kind: "modes" | "context" } | null = null;
function modes(t: HTMLElement) {
  const a = agent(t.dataset.id);
  if (!a) return;
  const el = popover(t, modesHtml(a), "end", "pop-modes");
  if (!el) return;
  openModes = { el, id: a.id, kind: "modes" };
  $$(".seg", el).forEach(placeThumb);
}
function contextMenu(t: HTMLElement) {
  const a = agent(t.dataset.id);
  if (!a) return;
  const el = popover(t, contextHtml(a), "end", "pop-modes");
  if (!el) return;
  openModes = { el, id: a.id, kind: "context" };
}
function refreshModes() {
  if (!openModes?.el.isConnected) {
    openModes = null;
    return;
  }
  const a = agent(openModes.id),
    next = a && element(`<div>${openModes.kind === "context" ? contextHtml(a) : modesHtml(a)}</div>`);
  if (!next) return;
  patchChildren(openModes.el, next);
  $$(".seg", openModes.el).forEach(placeThumb);
}
on("change", refreshModes);
async function togglePlan(a: Agent) {
  const next = !(chatOf(a.id)?.plan ?? a.plan);
  const btn = openModes?.el.isConnected ? $<HTMLElement>("[data-act=planFirst]", openModes.el) : null;
  if (btn) btn.setAttribute("aria-checked", String(next));
  try {
    await setPlan(a.id, next);
    toast("Plan first " + (next ? "on" : "off") + " for " + a.name, { icon: "list-checks" });
  } catch (err) {
    if (btn) btn.setAttribute("aria-checked", String(!next));
    throw err;
  }
}
function toggleFast(a: Agent) {
  ui.fast[a.id] = !ui.fast[a.id];
  refreshModes();
  draw();
  toast("Fast " + (ui.fast[a.id] ? "on" : "off") + " for " + a.name, { icon: "zap" });
}

function grabbed(t: Element) {
  const slot = t.closest<HTMLElement>(".m-slot");
  return { text: convoAt(t)?.text(slot?.dataset.block!) || "", id: convoAt(t)?.agentId! };
}
const quoteOf = (t: Element) => {
  const { text, id } = grabbed(t);
  if (text) attach(id, [quote(text)]);
};
export const canContinue = (a: Agent) => a.chatty && !isBusy(a) && !chatOf(a.id)?.t.asks?.length && !!chatOf(a.id)?.t.items.length;
export const continueItem = (a: Agent) => ({
  icon: "arrow-right",
  label: "Continue in new conversation",
  sub: a.name + " writes a handoff first",
  run: () => continueChat(a),
});
async function continueChat(a: Agent) {
  await call("askHandoff", { id: a.id });
  toast(a.name + " is writing a handoff", { icon: "arrow-right" });
}
export async function startNew(id: string) {
  await newChat(id);
  if (ui.page !== "workspace") go("agent", id);
  draw(() => fieldOf(id)?.focus());
}
act({
  attachMenu,
  resume: (t) => resume(t.dataset.id!),
  cancelResume: async (t) => {
    await call("cancelResume", { id: t.dataset.id });
    toast(agent(t.dataset.id)?.name + " won’t continue after the reset", { icon: "clock" });
  },
  modelMenu: (t) => modelMenu(t, agent(t.dataset.id)!),
  modes,
  contextMenu,
  focusedHandoff: (t) => {
    closeLayers();
    return continueChat(agent(t.dataset.id)!);
  },
  taskMode: (t) => {
    const { id, v } = t.dataset as { id: string; v: string };
    if (ui.taskModes[id] === v) delete ui.taskModes[id];
    else ui.taskModes[id] = v;
    for (const b of $$("[data-act=taskMode]", openModes!.el)) b.setAttribute("aria-selected", String(ui.taskModes[id] === b.dataset.v));
    $(".thumb", t.parentElement!)!.hidden = !ui.taskModes[id];
    placeThumb(t.parentElement!);
    draw();
  },
  effort: (t) => setEffort(agent(t.dataset.id)!, t.dataset.v!),
  planFirst: (t) => togglePlan(agent(t.dataset.id)!),
  fast: (t) => toggleFast(agent(t.dataset.id)!),
  todos: () => {
    ui.todosOpen = !ui.todosOpen;
    draw();
  },
  stop: (t) => call("stop", { id: t.dataset.id }),
  sendMessage: (form) => send(form.dataset.id!),
  draft: (field) => {
    const { id } = field.dataset as { id: string },
      had = hasDraft(id);
    draftOf(id).text = (field as HTMLTextAreaElement).value;
    if (had !== hasDraft(id)) draw();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(rememberDrafts, 400);
  },
  dropChip: (t) => {
    draftAt(t.dataset.id!).chips.splice(Number(t.dataset.i), 1);
    showDraft(t.dataset.id!);
  },
  quoteMessage: quoteOf,
  copyMessage: (t) => copy(grabbed(t).text),
  copyCode: (t) => copy($("code", t.closest(".md-code")!)!.textContent!),
  showEarlier: (t) => convoAt(t)!.earlier(),
  permit: (t) => call("permit", { id: t.dataset.id, ask: t.dataset.ask, allow: !!t.dataset.allow, keep: t.dataset.keep }),
  jump: (t) => toBottom(t.dataset.id!),
  newChat: (t) => {
    closeLayers();
    return startNew(t.dataset.id!);
  },
  "key:newChat": () => current() && startNew(current()!.id),
  "key:stop": (): Promise<unknown> | void => {
    const a = composing();
    if (a && isBusy(a)) return call("stop", { id: a.id });
  },
  "key:jump": () => current() && toBottom(current()!.id),
  "key:plan": () => composing() && togglePlan(composing() as Agent),
  "key:fastMode": () => composing() && toggleFast(composing() as Agent),
  "key:attach": (): Promise<unknown> | void => {
    const id = (composing() as Agent | null)?.id || (ui.page === "home" && TASK);
    if (id) return pickFiles(id);
  },
  openConversation: (t) => openChat(t.dataset.id!, t.dataset.chat!),
});
let draftTimer = 0;

addEventListener("beforeunload", rememberDrafts);
const isSuggestField = (field: HTMLElement | null) =>
  !!field?.matches?.("textarea[data-input=draft], textarea[data-input=taskText], textarea[data-input=homeDraft]");
document.addEventListener("keydown", (e) => {
  const field = e.target as HTMLTextAreaElement;
  if (!isSuggestField(field) || e.isComposing) return;
  if (suggest && suggestKey(e)) return;
  if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    field.form!.requestSubmit();
  }
});
const fieldId = (field: HTMLElement | null) => (field?.matches?.("textarea[data-input=taskText]") ? TASK : field?.matches?.("textarea[data-input=draft]") ? field.dataset.id : null);
document.addEventListener("paste", (e): Promise<unknown> | void => {
  const id = fieldId(e.target as HTMLElement);
  if (!id) return;
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) {
    e.preventDefault();
    return attempt(() => addFiles(id, files));
  }
  const text = e.clipboardData?.getData("text/plain") || "",
    lines = text.split("\n").length;
  if (text.length < LONG_PASTE && lines < LONG_LINES) return;
  e.preventDefault();
  attach(id, [{ kind: "paste", name: "Pasted text", meta: lines + " lines", text }]);
});

let dragged: string | null = null,
  depth = 0;
const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
const dropId = (target: Element) => {
  const el = target.closest?.<HTMLElement>("[data-agent].row--agent, .tile[data-tile]");
  return el?.dataset.agent || el?.dataset.tile || current()?.id || (ui.page === "home" ? TASK : null);
};
function zone(shown: boolean) {
  $(".drop-zone")?.remove();
  if (!shown) return;
  const a = current();
  const where = a ? `Add to your message to ${esc(a.name)}` : ui.page === "home" ? "Add to the task" : "Drop on an agent";
  $(".content")!.append(element(`<div class="drop-zone on"><div class="dz-card">${icon("file-plus-2")}<b>${where}</b><span>Files stay on your ${DEVICE} until you send them.</span></div></div>`));
}
const clearDrop = () => $$(".row--agent.drop, .tile.drop").forEach((el) => el.classList.remove("drop"));
document.addEventListener("dragenter", (e) => hasFiles(e) && !dragged && depth++ === 0 && zone(true));
document.addEventListener("dragleave", (e) => hasFiles(e) && !dragged && --depth <= 0 && ((depth = 0), zone(false)));
document.addEventListener("dragover", (e) => {
  if (!dragged && !hasFiles(e)) return;
  e.preventDefault();
  const over = (e.target as Element).closest?.(".row--agent, .tile");
  if (over?.classList.contains("drop")) return;
  clearDrop();
  over?.classList.add("drop");
});
document.addEventListener("drop", (e) => {
  if (!dragged && !hasFiles(e)) return;
  e.preventDefault();
  depth = 0;
  zone(false);
  clearDrop();
  const id = dropId(e.target as Element),
    message = dragged;
  dragged = null;
  if (!id) return toast("Drop it on an agent", { icon: "info" });
  if (message) {
    if (id !== TASK) attach(id, [quote(message)]);
    return;
  }
  const files = [...e.dataTransfer!.files];
  attempt(() => addFiles(id, files));
});
document.addEventListener("dragstart", (e) => {
  const grip = (e.target as Element).closest?.(".grip");
  if (!grip) return;
  dragged = grabbed(grip).text;
  e.dataTransfer!.setData("text/plain", dragged);
  e.dataTransfer!.effectAllowed = "copy";
  $(".sidebar")!.classList.add("drop-targets");
});
document.addEventListener("dragend", () => {
  dragged = null;
  clearDrop();
  $(".sidebar")!.classList.remove("drop-targets");
});

let picked: HTMLElement | null = null;
const hidePicked = () => {
  picked?.remove();
  picked = null;
};
document.addEventListener("mouseup", (e) => {
  if ((e.target as Element).closest?.(".pick")) return;
  requestAnimationFrame(() => {
    hidePicked();
    const selection = getSelection(),
      text = selection?.toString().trim();
    if (!text || text.length < 2) return;
    const node = selection!.anchorNode?.parentElement?.closest(".m-slot .selectable"),
      view = node && convoAt(node);
    if (!view) return;
    const r = selection!.getRangeAt(0).getBoundingClientRect();
    picked = element(`<div class="pick"><button data-do="quote">${icon("text-quote")}<span>Quote</span></button><button data-do="copy">${icon("copy")}<span>Copy</span></button></div>`);
    document.body.append(picked);
    picked.style.left = Math.max(8, Math.min(innerWidth - picked.offsetWidth - 8, r.left + r.width / 2 - picked.offsetWidth / 2)) + "px";
    picked.style.top = Math.max(8, r.top - picked.offsetHeight - 8) + "px";
    picked.addEventListener("mousedown", (ev) => ev.preventDefault());
    picked.addEventListener("click", (ev) => {
      const what = (ev.target as Element).closest<HTMLElement>("button")?.dataset.do;
      if (what === "copy") attempt(() => copy(text));
      else if (what) attach(view.agentId, [quote(text)]);
      selection!.removeAllRanges();
      hidePicked();
    });
  });
});
document.addEventListener("scroll", hidePicked, true);

interface Suggest {
  el: HTMLElement;
  field: HTMLTextAreaElement;
  list: ReturnType<typeof choicesFor>;
  at: number;
  from: number;
}

let suggest: Suggest | null = null,
  noteNames: string[] = [];
const closeSuggest = () => {
  suggest?.el.remove();
  suggest = null;
};
function choicesFor(kind: string, query: string) {
  const q = query.toLowerCase();
  if (kind === "@")
    return agents().filter((a) => a.name.toLowerCase().includes(q)).map((a) => ({ art: avatar(a, "avatar--xs", { still: true }), label: a.name, insert: "@" + a.name + " " }));
  return noteNames.filter((n) => n.toLowerCase().includes(q)).map((n) => ({ art: icon("file-text"), label: n, insert: "[[" + n + "]] " }));
}
function showSuggest(field: HTMLTextAreaElement) {
  const before = field.value.slice(0, field.selectionStart),
    m = /(?:^|\s)(@)([\w-]{0,30})$/.exec(before) || /(\[\[)([^\]\n]{0,60})$/.exec(before);
  if (!m) return closeSuggest();
  const list = choicesFor(m[1]!, m[2]!).slice(0, 7);
  if (!list.length) return closeSuggest();
  const at = suggest?.field === field ? Math.min(suggest.at, list.length - 1) : 0;
  closeSuggest();
  const el = element(`<div class="menu glass suggest" role="listbox">${list.map((c, i) => `<button type="button" class="mi" role="option" aria-selected="${i === at}" data-i="${i}">${c.art}<span class="mi-body"><span class="t">${esc(c.label)}</span></span></button>`).join("")}</div>`);
  $("#layer")!.append(el);
  const r = field.getBoundingClientRect();
  el.style.left = Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, r.left)) + "px";
  const above = r.top - el.offsetHeight - 10;
  const below = r.bottom + 8;
  el.style.top = (above >= 8 ? above : Math.min(innerHeight - el.offsetHeight - 8, below)) + "px";
  suggest = { el, field, list, at, from: field.selectionStart - m[1]!.length - m[2]!.length };
  el.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const i = (e.target as Element).closest<HTMLElement>("[data-i]")?.dataset.i;
    if (i !== undefined) takeSuggest(Number(i));
  });
}
function takeSuggest(i: number) {
  const { field, list, from } = suggest!;
  field.setRangeText(list[i]!.insert, from, field.selectionStart, "end");
  closeSuggest();
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
function suggestKey(e: KeyboardEvent) {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (step) {
    suggest!.at = (suggest!.at + step + suggest!.list.length) % suggest!.list.length;
    $$(".mi", suggest!.el).forEach((b, i) => b.setAttribute("aria-selected", (i === suggest!.at) as unknown as string));
  } else if (["Enter", "Tab"].includes(e.key)) takeSuggest(suggest!.at);
  else if (e.key === "Escape") closeSuggest();
  else return false;
  e.preventDefault();
  e.stopPropagation();
  return true;
}
document.addEventListener("input", async (e) => {
  if (!isSuggestField(e.target as HTMLElement)) return;
  if ((e.target as HTMLTextAreaElement).value.endsWith("[[")) noteNames = (await call<{ name: string }[]>("notes").catch(() => [])).map((n) => n.name);
  showSuggest(e.target as HTMLTextAreaElement);
});
document.addEventListener("focusout", (e) => suggest?.field === e.target && closeSuggest());

async function startDictation(id?: string | null) {
  if (!id) return;
  if (ui.dictating) await call("voiceCancel", { id: ui.dictating.id });
  ui.dictating = { id, key: draftKey(id), text: "", state: "starting" };
  draw();
  try {
    await call("voiceStart", { id });
  } catch (e) {
    ui.dictating = null;
    draw();
    throw e;
  }
}
function dictate(id?: string | null) {
  if (ui.dictating?.id !== id) return startDictation(id);
  ui.dictating!.state = "working";
  draw();
  return call("voiceStop", { id });
}
const cancelDictation = () => ui.dictating && call("voiceCancel", { id: ui.dictating.id });
function insertSpoken(id: string, text: string, key?: string) {
  const draft = id === TASK ? ui.task : draftOf(id, key),
    said = text.trim();
  if (!said) return;
  draft.text = draft.text.trim() ? draft.text.trimEnd() + " " + said : said;
  if (key !== draftKey(id)) return rememberDrafts();
  if (desk.prefs.sendAfterDictation && id !== TASK) return attempt(() => send(id));
  showDraft(id);
}
on("voice", ({ id, kind, text }: { id: string; kind: string; text: string }) => {
  const d = ui.dictating;
  if (d?.id !== id) return;
  if (kind === "partial" || kind === "listening") {
    d!.text = text || "";
    if (d!.state !== "working") d!.state = "listening";
    return draw();
  }
  ui.dictating = null;
  if (kind === "final") insertSpoken(id, text, d!.key);
  if (kind === "error") toast(text, { icon: "mic-off", alert: true });
  draw();
});
act({
  dictate: (t) => dictate(t.dataset.id),
  dictateCancel: cancelDictation,
  "key:dictate": () => dictate(current()?.id || (ui.page === "home" ? TASK : null)),
});
