import type { Agent, Mail } from "../model.js";
import { esc, icon, spinner } from "../dom.js";
import { act, page } from "../app.js";
import { avatar } from "../avatar.js";
import { ago, agoPhrase, dots } from "../format.js";
import { plain } from "../markdown.js";
import { agent, agents, call, deliveries, questions } from "../store.js";
import { modelSummary } from "../models.js";

const NUMBERS = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];

function greeting() {
  const hour = new Date().getHours();
  if (hour < 5 || hour >= 18) return "Good evening.";
  return hour < 12 ? "Good morning." : "Good afternoon.";
}
function pulseLine(working: number, asked: number, done: number) {
  const team = agents();
  if (!team.length) return "Add your first agent to get going.";
  const bits: string[] = [];
  if (working) bits.push(`${NUMBERS[working] || working} working`);
  if (asked) bits.push(`${asked} waiting on you`);
  if (done) bits.push(`${done} ready to review`);
  return bits.length ? bits.join(" · ") : "All quiet. Your team is ready.";
}
function waitingRow(m: Mail) {
  const a = agent(m.fromId);
  const title = m.kind === "access" ? `Needs access to ${m.target || "a folder"}` : plain(m.body || m.title, 120);
  const sub = a ? dots(a.name, a.role) : m.from;
  return `<div class="hm-row">
    <button type="button" class="hm-main" data-act="openMail" data-id="${esc(m.id)}">
      ${a ? avatar(a, "avatar--sm", { still: true }) : `<span class="hm-ic">${icon("circle-alert")}</span>`}
      <span class="hm-text"><b>${esc(title)}</b>${sub ? `<span><i class="hm-dot hm-dot--warn"></i>${esc(sub)}</span>` : ""}</span>
      <time>${esc(agoPhrase(m.at))}</time>
    </button>
    <button type="button" class="ib hm-dismiss" data-act="archiveHomeMail" data-id="${esc(m.id)}" data-tip="Dismiss" aria-label="Dismiss">${icon("x")}</button>
  </div>`;
}
function workingRow(a: Agent) {
  const sub = dots(a.name, a.role, modelSummary(a));
  return `<div class="hm-row">
    <button type="button" class="hm-main" data-agent="${esc(a.id)}">
      ${avatar(a, "avatar--sm", { still: true })}
      <span class="hm-text"><b>${esc(a.activity || "Working…")}</b><span><span class="hm-spin">${spinner()}</span>${esc(sub)}</span></span>
      <time>${a.since ? esc(ago(a.since)) : "Now"}</time>
    </button>
  </div>`;
}
function doneRow(m: Mail) {
  const a = agent(m.fromId);
  const sub = a ? dots(a.name, a.role) : m.from;
  const files = m.files?.length ? ` · ${m.files.length} file${m.files.length === 1 ? "" : "s"}` : "";
  return `<div class="hm-row">
    <button type="button" class="hm-main" data-act="openMail" data-id="${esc(m.id)}">
      ${a ? avatar(a, "avatar--sm", { still: true }) : `<span class="hm-ic">${icon("file-text")}</span>`}
      <span class="hm-text"><b>${esc(m.title)}</b><span><i class="hm-dot hm-dot--ok"></i>${esc(sub + files)}</span></span>
      <time>${esc(agoPhrase(m.at))}</time>
    </button>
    <button type="button" class="ib hm-dismiss" data-act="readHomeMail" data-id="${esc(m.id)}" data-tip="Mark read" aria-label="Mark read">${icon("x")}</button>
  </div>`;
}
function section(label: string, body: string, extra = "") {
  return body ? `<section class="hm-sec"><header class="hm-sec-head"><span>${label}</span>${extra}</header><div class="hm-list">${body}</div></section>` : "";
}
page("home", {
  html() {
    const team = agents(),
      working = team.filter((a) => a.status === "working"),
      asked = questions(),
      unreadDone = deliveries().filter((m) => !m.read);
    const hasFeed = !!(asked.length || working.length || unreadDone.length);
    const roster = !hasFeed && team.length
      ? `<div class="hm-roster">${team.slice(0, 8).map((a) => `<button type="button" class="hm-chip" data-agent="${esc(a.id)}">${avatar(a, "avatar--xs", { still: true })}<span>${esc(a.name)}</span></button>`).join("")}</div>`
      : "";
    const feed = hasFeed
      ? section("Needs you", asked.map(waitingRow).join("")) +
        section("Working now", working.map(workingRow).join("")) +
        section("Ready to review", unreadDone.map(doneRow).join(""), `<button type="button" class="btn btn--plain hm-all" data-go="inbox">Inbox</button>`)
      : roster;
    return `<div class="home scroll">
      <div class="home-inner${hasFeed ? "" : " home-inner--calm"}">
        <div class="home-hero">
          <h1 class="hero-title">${greeting()}</h1>
          <p class="hero-sub">${pulseLine(working.length, asked.length, unreadDone.length)}</p>
          ${team.length ? "" : `<button class="btn btn--primary btn--lg" data-act="newAgent">New Agent…</button>`}
        </div>
        ${feed}
      </div>
    </div>`;
  },
});

act({
  readHomeMail: (t) => call("markRead", { ids: [t.dataset.id] }),
  archiveHomeMail: (t) => call("archive", { ids: [t.dataset.id], on: true }),
});
