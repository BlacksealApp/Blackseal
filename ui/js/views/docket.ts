import type { DocketItem } from "../model.js";
import { taskUsage } from "../task-usage.js";
import { $, esc, icon } from "../dom.js";
import { act, draw } from "../app.js";
import { avatar } from "../avatar.js";
import { ago } from "../format.js";
import { closeLayers, menu, popover } from "../overlay.js";
import { agent, call, desk, remember, ui } from "../store.js";

const MAX_TEXT = 300;
let draft = "";

const find = (id?: string) => desk.docket.find((d) => d.id === Number(id));
function detail(d: DocketItem) {
  if (d.state === "done") return `Done by ${d.doneBy ? agent(d.doneBy)?.name || "a deleted agent" : "you"} · ${ago(d.doneAt!)}`;
  if (d.state === "doing") return agent(d.who) ? agent(d.who)!.name + " is on this" : "In progress";
  return "";
}
function row(d: DocketItem) {
  const note = detail(d),
    who = d.state === "doing" && agent(d.who);
  return `<li class="dk-item dk-item--${d.state}" data-key="docket-${d.id}">
    <button type="button" class="dk-check" role="checkbox" data-act="docketCheck" data-id="${d.id}" aria-checked="${d.state === "done"}" aria-label="${esc(d.text)}">${d.state === "done" ? icon("check") : ""}</button>
    <div class="dk-body"><span class="dk-text">${esc(d.text)}</span>${note ? `<small>${esc(note)}</small>` : ""}${taskUsage(d.id)}</div>
    ${who ? avatar(who, "avatar--xs", { still: true }) : ""}
    <button type="button" class="ib" data-act="docketMenu" data-id="${d.id}" aria-haspopup="menu" aria-label="More for ${esc(d.text)}">${icon("ellipsis")}</button>
  </li>`;
}
const list = (items: DocketItem[]) => `<ul class="dk-list">${items.map(row).join("")}</ul>`;

export const docketButton = () =>
  `<button class="ib${ui.docket ? " on" : ""}" data-act="docketToggle" data-tip="Docket" aria-label="Docket" aria-pressed="${ui.docket}">${icon("list-checks")}</button>`;
export function docketPanel() {
  if (!ui.docket) return "";
  const of = (state: DocketItem["state"]) => desk.docket.filter((d) => d.state === state),
    left = [...of("doing"), ...of("open")],
    done = of("done").sort((a, b) => b.doneAt! - a.doneAt!);
  return `<aside class="dk card" data-key="docket" aria-label="Docket">
    <div class="dk-head"><b>Docket</b><span>${left.length ? left.length + " left" : ""}</span><button type="button" class="ib" data-act="docketToggle" aria-label="Close Docket" data-tip="Close">${icon("x")}</button></div>
    <form class="field dk-add" data-form="docketAdd">${icon("plus")}<input data-input="docketDraft" value="${esc(draft)}" placeholder="Add an item" aria-label="Add an item" maxlength="${MAX_TEXT}" autocomplete="off"></form>
    <div class="dk-scroll scroll">
      ${left.length ? list(left) : `<p class="dk-empty">${done.length ? "Everything is done." : "Add what needs doing. Agents add their work here and check it off too."}</p>`}
      ${done.length ? `<div class="dk-done"><span>Done</span><button type="button" class="btn btn--plain" data-act="docketClear">Clear</button></div>${list(done)}` : ""}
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
act({
  docketToggle: () => {
    ui.docket = !ui.docket;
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
  docketEdit: async (t) => {
    const text = $<HTMLInputElement>("input", t)!.value.trim();
    if (text) await call("docketEdit", { id: t.dataset.id, text });
    closeLayers();
  },
  docketCheck: (t) => call("docketMark", { id: t.dataset.id, to: find(t.dataset.id)!.state === "done" ? "open" : "done" }),
  docketMenu: (t) => {
    const d = find(t.dataset.id)!;
    menu(t, [
      d.state !== "done" && { icon: "clock", label: d.state === "doing" ? "Mark Not Started" : "Mark In Progress", run: () => call("docketMark", { id: d.id, to: d.state === "doing" ? "open" : "doing" }) },
      { icon: "pencil", label: "Edit…", run: () => edit(t, d) },
      "-",
      { icon: "trash-2", label: "Delete", danger: true, run: () => call("docketRemove", { id: d.id }) },
    ], "end");
  },
  docketClear: () => call("docketClear"),
});
