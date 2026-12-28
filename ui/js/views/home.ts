import type { Agent, DocketItem, Mail } from "../model.js";
import { esc, icon, spinner } from "../dom.js";
import { page } from "../app.js";
import { avatar } from "../avatar.js";
import { ago, agoPhrase, dots } from "../format.js";
import { plain } from "../markdown.js";
import { agent, agents, deliveries, desk, questions } from "../store.js";
import { modelSummary } from "../models.js";

const COL_LIMIT = 50;
const DONE_LIMIT = 50;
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
const folderLabel = (id?: string | null) => {
  if (!id) return "";
  const found = (desk.docketFolders || []).find((f) => f.id === id);
  return found ? `<span class="hb-tag">${icon("folder")}<span>${esc(found.name)}</span></span>` : "";
};
function docketCard(d: DocketItem, doing: boolean) {
  const who = agent(d.who || d.by);
  const sub = who ? `${who.name}${who.role ? " · " + who.role : ""}` : d.by || "";
  const start = doing
    ? ""
    : `<button type="button" class="hb-act" data-act="homeStartDocket" data-id="${d.id}" data-tip="Start" aria-label="Start ${esc(d.text)}">${icon("play")}</button>`;
  return `<article class="hb-card${doing ? " hb-card--doing" : ""}">
    <div class="hb-card-top">
      <button type="button" class="dk-check" role="checkbox" aria-checked="false" data-act="docketCheck" data-id="${d.id}" aria-label="Mark ${esc(d.text)} done"></button>
      <span class="hb-card-title">${esc(d.text)}</span>
      ${start}
    </div>
    ${sub ? `<div class="hb-card-sub">${who ? avatar(who, "avatar--xs", { still: true }) : ""}<span>${esc(sub)}</span></div>` : ""}
    <div class="hb-card-foot">${folderLabel(d.folder)}<span class="hb-time">${ago(d.at)}</span></div>
  </article>`;
}
function workingCard(a: Agent) {
  const sub = dots(a.role, modelSummary(a));
  return `<button type="button" class="hb-card hb-card--doing hb-card-btn" data-agent="${esc(a.id)}">
    <div class="hb-card-top">
      <span class="hb-spin">${spinner()}</span>
      <span class="hb-card-title">${esc(a.activity || "Working…")}</span>
    </div>
    <div class="hb-card-sub">${avatar(a, "avatar--xs", { still: true })}<span>${esc(a.name)}${sub ? " · " + esc(sub) : ""}</span></div>
    <div class="hb-card-foot"><span class="hb-pill hb-pill--live">Live</span><span class="hb-time">${a.since ? ago(a.since) : "Now"}</span></div>
  </button>`;
}
function waitingCard(m: Mail) {
  const a = agent(m.fromId);
  const sub = a ? dots(a.name, a.role) : m.from;
  return `<button type="button" class="hb-card hb-card-btn" data-act="openMail" data-id="${esc(m.id)}">
    <div class="hb-card-top">
      ${a ? avatar(a, "avatar--xs", { still: true }) : icon("circle-alert")}
      <span class="hb-card-title">${esc(plain(m.body || m.title, 140))}</span>
    </div>
    ${sub ? `<div class="hb-card-sub"><span>${esc(sub)}</span></div>` : ""}
    <div class="hb-card-foot"><span class="hb-pill hb-pill--warn">Needs you</span><span class="hb-time">${esc(agoPhrase(m.at))}</span></div>
  </button>`;
}
function completedRow(m: Mail) {
  const a = agent(m.fromId);
  const sub = a ? dots(a.name, a.role) : m.from;
  const label = m.files?.length ? `${m.files.length} file${m.files.length === 1 ? "" : "s"}` : "Completed";
  return `<button type="button" class="hb-done-row" data-act="openMail" data-id="${esc(m.id)}">
    <div class="hb-done-main">
      ${a ? avatar(a, "avatar--sm", { still: true }) : `<span class="hb-done-ic">${icon("file-text")}</span>`}
      <div class="hb-done-text">
        <b>${esc(m.title)}</b>
        ${sub ? `<span>${esc(sub)}</span>` : ""}
      </div>
    </div>
    <div class="hb-done-foot">
      <span class="hb-pill hb-pill--ok">${esc(label)}</span>
      <span class="hb-time">${esc(agoPhrase(m.at))}</span>
    </div>
  </button>`;
}
function boardCol(label: string, tone: string, total: number, body: string, empty: string) {
  return `<section class="hb-col">
    <header class="hb-col-head">
      <span class="hb-badge${tone ? " hb-badge--" + tone : ""}">${label}</span>
      <span class="hb-count">${total}</span>
    </header>
    <div class="hb-col-body scroll">${body || `<p class="hb-empty">${empty}</p>`}</div>
  </section>`;
}
page("home", {
  html() {
    const team = agents(),
      todo = desk.docket.filter((d) => d.state === "open"),
      doing = desk.docket.filter((d) => d.state === "doing"),
      working = team.filter((a) => a.status === "working"),
      asked = questions(),
      unreadDone = deliveries().filter((m) => !m.read);
    const inProgressBody =
      doing.slice(0, COL_LIMIT).map((d) => docketCard(d, true)).join("") +
      working.slice(0, Math.max(0, COL_LIMIT - Math.min(doing.length, COL_LIMIT))).map(workingCard).join("");
    const doneBody = unreadDone.slice(0, DONE_LIMIT).map(completedRow).join("");
    return `<div class="home">
      <div class="home-hero"><h1 class="hero-title">${greeting()}</h1><p class="hero-sub">${teamLine()}</p>
        ${team.length ? "" : `<button class="btn btn--primary btn--lg" data-act="newAgent">New Agent…</button>`}</div>
      <div class="hb-board">
        <div class="hb-grid">
          ${boardCol("To do", "", todo.length, todo.slice(0, COL_LIMIT).map((d) => docketCard(d, false)).join(""), "Nothing queued right now.")}
          ${boardCol("In progress", "live", doing.length + working.length, inProgressBody, "Nobody is working right now.")}
          ${boardCol("Needs you", asked.length ? "warn" : "", asked.length, asked.slice(0, COL_LIMIT).map(waitingCard).join(""), "Nothing waiting on you.")}
        </div>
        <section class="hb-col hb-done">
          <header class="hb-col-head">
            <span class="hb-badge${unreadDone.length ? " hb-badge--ok" : ""}">Completed</span>
            <span class="hb-count">${unreadDone.length}</span>
            <button type="button" class="btn btn--plain hb-link" data-go="inbox">Open Inbox</button>
          </header>
          <div class="hb-done-list scroll">${doneBody || `<p class="hb-empty">All caught up — no unread finished work.</p>`}</div>
        </section>
      </div>
    </div>`;
  },
});
