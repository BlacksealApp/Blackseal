import type { Agent, Mail } from "../model.js";
import { $, esc, icon, spinner } from "../dom.js";
import { act, draw, go, page } from "../app.js";
import { avatar } from "../avatar.js";
import { draftOf, send } from "../chats.js";
import { ago, agoPhrase, dots } from "../format.js";
import { plain } from "../markdown.js";
import { menu } from "../overlay.js";
import { PROVIDERS, agent, agents, call, deliveries, questions, rememberDrafts, ui, type Kind } from "../store.js";
import { modelSummary } from "../models.js";
import { connected } from "./agents.js";
import { syncRosterFade } from "../scroll.js";
import { SETUP } from "./settings.js";

const LONG_OPTION = 34;
let targetId: string | null = null,
  homeDraft = "";

function homeTarget(list: Agent[]) {
  const chatty = list.filter((a) => a.chatty);
  if (!chatty.length) return null;
  const picked = targetId ? chatty.find((a) => a.id === targetId) : null;
  if (picked) return picked;
  const recent = ui.used.map((id) => chatty.find((a) => a.id === id)).find(Boolean);
  if (recent) return recent;
  return [...chatty].sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))[0] || null;
}

function greeting() {
  const hour = new Date().getHours();
  if (hour < 5 || hour >= 18) return "Good evening.";
  return hour < 12 ? "Good morning." : "Good afternoon.";
}
function hasProvider() {
  return (["claude", "codex", "gemini", "openrouter"] as Kind[]).some((k) => connected(k));
}
function setupGuideRows() {
  const items: [Kind, string, string][] = [
    ["claude", "Claude Code", "Official Anthropic CLI"],
    ["codex", "Codex", "Official OpenAI CLI"],
    ["gemini", "Antigravity", "Official Google CLI"],
  ];
  return `<section class="hm-sec hm-setup"><header class="hm-sec-head"><span>Official setup guides</span></header><div class="hm-list">${items
    .map(
      ([kind, name, note]) => `<button type="button" class="hm-row hm-main hm-setup-row" data-link="${esc(SETUP[kind]!.link)}">
        <span class="sq-icon" style="--c:${PROVIDERS[kind].color}">${icon(PROVIDERS[kind].icon)}</span>
        <span class="hm-text"><b>${esc(name)}</b><span>${esc(note)}</span></span>
        <span class="hm-setup-cta"><span>Setup guide</span>${icon("arrow-up-right")}</span>
      </button>`,
    )
    .join("")}</div></section>`;
}
function pulseLine(working: number, asked: number, done: number) {
  const team = agents();
  if (!team.length) return hasProvider() ? "Add your first agent to get going." : "Connect a provider to add your first agent.";
  const bits: string[] = [];
  if (working) bits.push(working === 1 ? "1 agent is working" : `${working} agents are working`);
  if (asked) bits.push(`${asked} waiting on you`);
  if (done) bits.push(`${done} ready to review`);
  return bits.length ? bits.join(" · ") : "All quiet. Your team is ready.";
}
function waitingRow(m: Mail) {
  const a = agent(m.fromId);
  const title = m.kind === "access" ? `Needs access to ${m.target || "a folder"}` : plain(m.body || m.title, 120);
  const sub = a ? dots(a.name, a.role) : m.from;
  const isQuestion = m.kind === "question";
  const opts = isQuestion && m.options?.length ? m.options.slice(0, 3) : [];
  const replying = isQuestion && !!ui.replying[m.id];
  const quick = !isQuestion
    ? ""
    : replying
      ? `<form class="q-custom hm-q-custom" data-form="answerText" data-id="${esc(m.id)}"><input name="text" autocomplete="off" placeholder="Write your answer" aria-label="Your answer"><button type="submit" class="btn btn--pill btn--primary">Send</button><button type="button" class="btn btn--pill" data-act="homeReplyCancel" data-id="${esc(m.id)}">Cancel</button></form>`
      : `<div class="hm-q-acts">${opts.map((opt, i) => `<button type="button" class="btn btn--pill${i === 0 ? " btn--primary" : ""}" data-act="answer" data-id="${esc(m.id)}" data-option="${esc(opt)}"${opt.length > LONG_OPTION ? ` title="${esc(opt)}"` : ""}>${esc(opt.length > LONG_OPTION ? opt.slice(0, LONG_OPTION - 1).trimEnd() + "…" : opt)}</button>`).join("")}<button type="button" class="btn btn--pill hm-reply-btn" data-act="homeReply" data-id="${esc(m.id)}" aria-expanded="false">${icon("pencil")}<span>Reply…</span></button></div>`;
  return `<div class="hm-row${isQuestion ? " hm-row--ask" : ""}">
    <button type="button" class="hm-main" data-act="openMail" data-id="${esc(m.id)}">
      ${a ? avatar(a, "avatar--md", { still: true }) : `<span class="hm-ic">${icon("circle-alert")}</span>`}
      <span class="hm-text"><b>${esc(title)}</b>${sub ? `<span><i class="hm-dot hm-dot--warn"></i>${esc(sub)}</span>` : ""}</span>
      <time>${esc(agoPhrase(m.at))}</time>
    </button>
    ${quick}
    <button type="button" class="ib hm-dismiss" data-act="archiveHomeMail" data-id="${esc(m.id)}" data-tip="Dismiss" aria-label="Dismiss">${icon("x")}</button>
  </div>`;
}
function workingRow(a: Agent) {
  const sub = dots(a.name, a.role, modelSummary(a));
  return `<div class="hm-row">
    <button type="button" class="hm-main" data-agent="${esc(a.id)}">
      ${avatar(a, "avatar--md", { still: true })}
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
      ${a ? avatar(a, "avatar--md", { still: true }) : `<span class="hm-ic">${icon("file-text")}</span>`}
      <span class="hm-text"><b>${esc(m.title)}</b><span><i class="hm-dot hm-dot--ok"></i>${esc(sub + files)}</span></span>
      <time>${esc(agoPhrase(m.at))}</time>
    </button>
    <button type="button" class="ib hm-dismiss" data-act="readHomeMail" data-id="${esc(m.id)}" data-tip="Mark read" aria-label="Mark read">${icon("x")}</button>
  </div>`;
}
function section(label: string, body: string) {
  if (!body) return "";
  const head = label ? `<header class="hm-sec-head"><span>${label}</span></header>` : "";
  return `<section class="hm-sec">${head}<div class="hm-list">${body}</div></section>`;
}
function dispatchBar(list: Agent[]) {
  const target = homeTarget(list);
  if (!target) return "";
  return `<form class="hm-dispatch" data-form="homeSend" data-key="home-dispatch">
    <button type="button" class="hm-to" data-act="homePickTarget" aria-haspopup="menu" aria-label="Send to ${esc(target.name)}">${avatar(target, "avatar--xs", { still: true })}<span>${esc(target.name)}</span>${icon("chevrons-up-down")}</button>
    <textarea rows="1" data-grow="140" data-input="homeDraft" placeholder="Ask ${esc(target.name)} anything…" aria-label="Ask ${esc(target.name)} anything…">${esc(homeDraft)}</textarea>
    <button type="submit" class="send" aria-label="Send"${homeDraft.trim() ? "" : " disabled"}>${icon("arrow-up")}</button>
  </form>`;
}
page("home", {
  html() {
    const team = agents(),
      ready = hasProvider(),
      working = team.filter((a) => a.status === "working"),
      asked = questions(),
      unreadDone = deliveries().filter((m) => !m.read);
    const hasFeed = !!(asked.length || working.length || unreadDone.length);
    const roster = !hasFeed && team.length
      ? `<div class="hm-roster">${team.map((a) => `<button type="button" class="hm-chip" data-agent="${esc(a.id)}">${avatar(a, "avatar--xs", { still: true })}<span>${esc(a.name)}</span></button>`).join("")}</div>`
      : "";
    const feed = hasFeed
      ? section("Needs you", asked.map(waitingRow).join("")) +
        section(asked.length ? "Working now" : "", working.map(workingRow).join("")) +
        section("Ready to review", unreadDone.map(doneRow).join(""))
      : !team.length && !ready
        ? setupGuideRows()
        : roster;
    const heroBtn = team.length
      ? ""
      : ready
        ? `<button class="btn btn--primary btn--lg" data-act="newAgent">New agent</button>`
        : `<div class="home-hero-acts"><button class="btn btn--primary btn--lg" data-act="openConnections">Connect a provider</button><button class="btn btn--lg" data-act="newAgent">New agent</button></div>`;
    return `<div class="home scroll">
      <div class="home-inner${hasFeed ? "" : " home-inner--calm"}">
        <div class="home-hero">
          <h1 class="hero-title">${greeting()}</h1>
          <p class="hero-sub">${pulseLine(working.length, asked.length, unreadDone.length)}</p>
          ${heroBtn}
        </div>
        ${team.length ? dispatchBar(team) : ""}
        ${feed}
      </div>
    </div>`;
  },
  update(host) {
    syncRosterFade(host.querySelector<HTMLElement>(".hm-roster"));
  },
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.isComposing) return;
  const form = (e.target as Element | null)?.closest?.<HTMLFormElement>(".hm-q-custom");
  if (!form?.dataset.id) return;
  e.preventDefault();
  e.stopPropagation();
  delete ui.replying[form.dataset.id];
  draw();
});

act({
  readHomeMail: (t) => call("markRead", { ids: [t.dataset.id] }),
  archiveHomeMail: (t) => call("archive", { ids: [t.dataset.id], on: true }),
  homeReply: (t) => {
    const id = t.dataset.id!;
    ui.replying[id] = true;
    draw(() => $<HTMLInputElement>(`.hm-q-custom[data-id="${CSS.escape(id)}"] input`)?.focus());
  },
  homeReplyCancel: (t) => {
    delete ui.replying[t.dataset.id!];
    draw();
  },
  homeDraft: (t) => {
    homeDraft = (t as HTMLTextAreaElement).value;
    const btn = t.closest("form")?.querySelector<HTMLButtonElement>(".send");
    if (btn) btn.disabled = !homeDraft.trim();
  },
  homePickTarget: (t) => {
    const list = agents().filter((a) => a.chatty);
    if (!list.length) return;
    const active = homeTarget(list);
    menu(t, [
      { header: "Send to" },
      ...list.map((a) => ({
        avatar: avatar(a, "avatar--xs", { still: true }),
        label: a.name,
        sub: a.role || modelSummary(a),
        check: active?.id === a.id,
        run: () => {
          targetId = a.id;
          draw(() => $<HTMLTextAreaElement>('textarea[data-input="homeDraft"]')?.focus());
        },
      })),
    ], "start");
  },
  homeSend: () => {
    const target = homeTarget(agents());
    const text = homeDraft.trim();
    if (!target || !text) return;
    homeDraft = "";
    draftOf(target.id).text = text;
    rememberDrafts();
    const sending = send(target.id);
    go("agent", target.id);
    return sending;
  },
});
