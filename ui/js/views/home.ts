import { $, esc, icon } from "../dom.js";
import { act, draw, go, page } from "../app.js";
import { avatar } from "../avatar.js";
import { compose as composeText } from "../chats.js";
import { dots } from "../format.js";
import { menu, toast } from "../overlay.js";
import { agent, agents, call, deliveries, questions, ui } from "../store.js";
import { modelSummary } from "../models.js";
import { TASK, chips, dictation, micButton, pickFiles } from "./compose.js";
import { fileCard } from "./files.js";
import { questionCard } from "./questions.js";

const QUESTIONS_SHOWN = 2;
const FILES_SHOWN = 3;
const NUMBERS = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];

function greeting() {
  const hour = new Date().getHours();
  if (hour < 5 || hour >= 18) return "Good evening.";
  return hour < 12 ? "Good morning." : "Good afternoon.";
}
function teamLine() {
  const team = agents(),
    working = team.filter((a) => a.status === "working").length;
  if (!team.length) return "Add your first agent to get going.";
  if (!working) return "Your team is ready.";
  return working === 1 ? "One agent is working." : (NUMBERS[working] || working) + " agents are working.";
}
const chooser = () => {
  const to = agent(ui.task.to);
  return `<button type="button" class="chip" data-act="assignee" aria-haspopup="menu"${to ? "" : ' aria-label="Assign automatically" data-tip="Assign automatically"'}>${to ? avatar(to, "avatar--xs", { still: true }) + "<span>" + esc(to.name) + "</span>" : icon("star")}</button>`;
};
const taskBox = () => {
  const ready = ui.task.text.trim() || ui.task.chips.length;
  return `${dictation(TASK)}<form class="task-box glass" data-form="startTask">${chips(TASK)}
    <textarea rows="1" data-grow="260" data-input="taskText" placeholder="Describe a task for the team" aria-label="New task">${esc(ui.task.text)}</textarea>
    <div class="task-row"><button type="button" class="ib" data-act="attachFiles" data-tip="Attach Files" aria-label="Attach Files">${icon("paperclip")}</button>${chooser()}<span class="flex"></span>${micButton(TASK)}<button type="submit" class="send" aria-label="Start Task"${ready ? "" : " disabled"}>${icon("arrow-up")}</button></div>
  </form>`;
};
page("home", {
  html() {
    const team = agents(),
      asked = questions(),
      files = deliveries().slice(0, FILES_SHOWN);
    return `<div class="home">
      <div class="home-hero"><h1 class="hero-title">${greeting()}</h1><p class="hero-sub">${teamLine()}</p>
        ${team.length ? taskBox() : `<button class="btn btn--primary btn--lg" data-act="newAgent">New Agent…</button>`}</div>
      ${asked.length ? `<section class="home-sec"><div class="sec-head"><h2>Needs you</h2>${asked.length > QUESTIONS_SHOWN ? `<button class="btn btn--plain" data-go="inbox">View All ${asked.length}</button>` : ""}</div>${asked.slice(0, QUESTIONS_SHOWN).map((q) => questionCard(q)).join("")}</section>` : ""}
      ${files.length ? `<section class="home-sec"><div class="sec-head"><h2>Recently delivered</h2><button class="btn btn--plain" data-go="inbox">Show All</button></div><div class="file-row">${files.map(fileCard).join("")}</div></section>` : ""}
    </div>`;
  },
});

let starting = false;
async function start() {
  const { text, chips: list, to } = ui.task;
  if (starting || (!text.trim() && !list.length)) return;
  starting = true;
  const before = { text, chips: list, to };
  ui.task = { text: "", chips: [], to };
  const field = $<HTMLTextAreaElement>('textarea[data-input="taskText"]');
  if (field) field.value = "";
  draw();
  try {
    const r = await call<{ to: string; why?: string }>("assign", { text: composeText(before).text, to });
    const name = agent(r.to)?.name;
    const here = ui.page === "home";
    if (here) go("agent", r.to);
    toast("Sent to " + name + (r.why && !to ? ". " + r.why : ""), { icon: "send", ...(!here && { action: { label: "Open", run: () => go("agent", r.to) } }) });
  } catch (e) {
    ui.task = before;
    if (field) field.value = text;
    throw e;
  } finally {
    starting = false;
    draw();
  }
}
act({
  startTask: start,
  taskText: (field) => {
    const had = !!ui.task.text.trim();
    ui.task.text = (field as HTMLTextAreaElement).value;
    if (had !== !!(field as HTMLTextAreaElement).value.trim()) draw();
  },
  attachFiles: () => pickFiles(TASK),
  assignee: (t) =>
    menu(t, [
      { icon: "star", label: "Assign automatically", sub: "Prefer an available agent with a matching role", check: !ui.task.to, run: () => choose(null) },
      "-",
      ...agents().filter((a) => a.chatty).map((a) => ({ avatar: avatar(a, "avatar--xs", { still: true }), label: a.name, sub: dots(a.role, modelSummary(a)), check: ui.task.to === a.id, run: () => choose(a.id) })),
    ]),
});
function choose(id: string | null) {
  ui.task.to = id;
  draw(() => $('textarea[data-input="taskText"]')?.focus());
}
