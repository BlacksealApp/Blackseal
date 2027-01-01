import type { Agent, Mail } from "../model.js";
interface Entry {
  m: Mail;
  results: Mail[];
  state: string;
  at: number;
}
import { esc, icon } from "../dom.js";
import { act, draw, page } from "../app.js";
import { avatar } from "../avatar.js";
import { ago, count, duration, dots, when } from "../format.js";
import { modelSummary } from "../models.js";
import { markdown, plain } from "../markdown.js";
import { confirm, menu, toast } from "../overlay.js";
import { agent, agents, call, desk, ui } from "../store.js";
import { toolbarFor } from "./toolbar.js";

const ROWS = 120;
const KINDS: Record<string, string> = { remind: "scheduled a reminder for", continue: "scheduled a retry for", task: "assigned", result: "sent a result to", message: "messaged", answer: "answered", handoff: "continued in a new conversation", wrapup: "was asked to hand off" };
const SELF = new Set(["handoff", "wrapup"]);
const CHIPS: Record<string, string> = { waiting: "Waiting", working: "Working", done: "Done", moved: "Moved" };

function build() {
  const replies = new Map<string, Mail[]>();
  for (const m of desk.mail) if (m.kind === "task") replies.set(m.id, []);
  for (const m of desk.mail) if (m.kind === "result") replies.get(m.replyTo!)?.push(m);
  return desk.mail.flatMap((m) => {
    if (!KINDS[m.kind] || (m.kind === "result" && replies.has(m.replyTo!))) return [];
    const results = replies.get(m.id) || [];
    const isTask = m.kind === "task";
    const state = m.held ? "waiting" : !isTask || results.length ? "done" : m.reassigned ? "moved" :
      !m.agentRead ? "waiting" : agent(m.toId)?.status === "working" ? "working" : "done";
    return [{ m, results, state, at: results.reduce((at: number, r: Mail) => Math.max(at, r.at || 0), m.at || 0) }];
  }).sort((a, b) => b.at - a.at);
}
const who = (m: Mail) => (m.user ? "You" : agent(m.fromId)?.name || m.from);
const heading = (m: Mail) => (m.kind === "handoff" && /^Goal:\n(.*)/.exec(m.body)?.[1]) || m.body;
const line = (m: Mail, to: Agent | null) => {
  const name = to?.name || m.toName || "an agent";
  return SELF.has(m.kind) ? name + " " + KINDS[m.kind] : who(m) + " " + KINDS[m.kind] + " " + name;
};
function detail({ m, results, state }: Entry) {
  const to = agent(m.toId);
  const held = state === "waiting" && m.held;
  return `<div class="act-drawer"><div class="act-detail-text md selectable">${markdown(m.body)}</div>
    ${m.reason ? `<p class="act-why">${icon("sparkle")}<span><b>Why ${esc(to?.name || m.toName)}</b>${esc(m.reason)}</span></p>` : ""}
    ${m.kind === "continue" ? `<p class="act-meta">Interrupted turn — check its outcome above before repeating any action.</p>` : ""}
    ${results.map((result: Mail) => `<div class="act-result card"><div class="act-handoff">${avatar(agent(result.fromId), "avatar--xs", { still: true })}<b>${esc(result.from)} finished</b><span class="act-metric">${duration(result.at - m.at)}</span></div><div class="act-detail-text md selectable">${markdown(result.body)}</div></div>`).join("")}
    <div class="act-drawer-foot">${held ? `<span class="act-metric">${esc(m.held)}</span>` : ""}${held ? `<button class="btn btn--pill" data-act="releaseMessage" data-id="${esc(m.id)}">Send now</button>` : ""}${m.kind === "task" && m.user && !results.length && !m.reassigned ? `<button class="btn set-disc" data-act="reassign" data-id="${esc(m.id)}" aria-haspopup="menu"><span>Move to</span>${icon("chevron-down", "chev")}</button>` : ""}${to ? `<button class="btn btn--pill btn--primary" data-agent="${to.id}">Open ${esc(to.name)}</button>` : ""}</div></div>`;
}
function item(entry: Entry) {
  const { m, state } = entry,
    open = ui.activity.open === m.id,
    from = agent(m.fromId),
    to = agent(m.toId);
  return `<div class="act-item${open ? " open" : ""}" data-key="${esc(m.id)}"><button class="li link act-row" data-act="openActivity" data-id="${esc(m.id)}" aria-expanded="${open}">
    <span class="avatar-stack">${from && !m.user && from !== to ? avatar(from, "avatar--sm", { still: true }) : ""}${avatar(to, "avatar--sm", { still: true })}</span>
    <span class="label"><b>${esc(plain(heading(m), 110))}</b><small>${esc(dots(line(m, to), m.reason))}</small></span>
    <span class="value"><span class="act-status act-status--${state}">${state === "done" ? icon("check") : state === "working" ? `<i class="spin" aria-hidden="true"></i>` : ""}<span>${CHIPS[state]}</span></span><time>${ago(entry.at)}</time>${icon("chevron-right", "act-chev")}</span></button>${open ? detail(entry) : ""}</div>`;
}
page("activity", {
  html() {
    const all = build(),
      q = ui.activity.search.trim().toLowerCase(),
      found = q ? all.filter(({ m, results }) => [m.body, line(m, agent(m.toId)), m.reason, ...results.map((r: Mail) => r.body)].join(" ").toLowerCase().includes(q)) : all,
      midnight = new Date().setHours(0, 0, 0, 0),
      today = found.filter(({ at }) => at >= midnight),
      earlier = found.slice(today.length);
    const group = (entries: Entry[], isPast: boolean, offset: number) => {
      const rows = entries.slice(0, Math.max(0, ROWS - offset));
      if (!rows.length) return "";
      const counts: Record<string, number> = { working: 0, done: 0, waiting: 0, moved: 0 };
      for (const { state } of entries) counts[state]!++;
      const summary = dots(count(entries.length, "event"), counts.done + " completed", counts.working && counts.working + " in progress", counts.waiting && counts.waiting + " waiting", counts.moved && counts.moved + " moved");
      const heading = isPast
        ? `<div class="act-head" style="margin-top:28px"><h2 class="list-h">Past</h2><button type="button" class="btn btn--pill" data-act="clearPastActivity" data-before="${midnight}">Clear</button></div>`
        : `<h2 class="list-h" style="margin-top:${remindersHtml ? "28px" : "0"}">Today</h2>`;
      return `${heading}<p class="act-meta">${summary}</p><div class="list">${rows.map(item).join("")}</div>`;
    };
    const scope = (desk.taskUsage || []).filter(t => t.reason && (!q || t.reason.includes(q))).slice(0, 20)
      .map(t => `<p class="act-meta">${esc(agent(t.agent)?.name || "Agent")} expanded scope for ${esc(t.reason)} · ${t.readFiles} files · ${t.readLines} lines · ${ago(t.expandedAt)}</p>`).join("");
    const reminders = (desk.timers || [])
      .filter((t) => t.kind === "remind" && (!q || [t.body, agent(t.toId)?.name].join(" ").toLowerCase().includes(q)))
      .sort((a, b) => a.at - b.at);
    const remindersHtml = reminders.length
      ? `<h2 class="list-h">Scheduled reminders</h2><div class="list" style="margin-bottom:8px">${reminders.map((t) => {
          const to = agent(t.toId);
          return `<div class="li sa-row">${avatar(to, "avatar--sm", { still: true })}<span class="label"><b>${esc(plain(t.body || "Reminder", 110))}</b><small>${esc(dots(to?.name || "Agent", when(t.at)))}</small></span><button type="button" class="ib" data-act="cancelReminder" data-id="${esc(t.id)}" data-tip="Delete reminder" aria-label="Delete reminder">${icon("x")}</button></div>`;
        }).join("")}</div>`
      : "";
    const body = found.length
      ? group(today, false, 0) + group(earlier, true, today.length)
      : scope || remindersHtml ? "" : `<div class="empty"><div class="e-icon">${icon("arrow-left-right")}</div><h3>${q ? "No matches" : "No activity yet"}</h3><p>${q ? "Try another search." : "Tasks, results and messages between agents show up here."}</p></div>`;
    return `<div class="narrow">${remindersHtml}${scope}${body}</div>`;
  },
});
toolbarFor("activity", () => `<div class="field act-tb-search">${icon("search")}<input type="search" data-input="activitySearch" value="${esc(ui.activity.search)}" placeholder="Search activity" aria-label="Search activity"></div>`);
act({
  openActivity: (t) => {
    ui.activity.open = ui.activity.open === t.dataset.id ? null : t.dataset.id!;
    draw();
  },
  activitySearch: (t) => {
    ui.activity.search = (t as HTMLInputElement).value;
    draw();
  },
  releaseMessage: (t) => call("releaseMessage", { id: t.dataset.id }),
  cancelReminder: async (t) => {
    await call("cancelReminder", { id: t.dataset.id });
    toast("Reminder deleted", { icon: "x" });
  },
  clearPastActivity: (t) => {
    const before = Number(t.dataset.before || 0);
    if (!before) return;
    confirm({
      title: "Clear past activity?",
      text: "Removes completed activity events from before today. Inbox deliveries, questions, scheduled reminders, and active tasks stay safe.",
      actions: [
        {
          label: "Clear past",
          style: "btn--danger btn--filled",
          run: async () => {
            const res = await call<{ cleared?: number }>("clearActivity", { before });
            toast(`Cleared ${count(res?.cleared || 0, "event")}`, { icon: "check" });
          },
        },
        { label: "Cancel" },
      ],
    });
  },
  reassign: (t) =>
    menu(t, [{ header: "Move to" }, ...agents().filter((a) => a.chatty && a.id !== desk.mail.find((m) => m.id === t.dataset.id)?.toId).map((a) => ({ avatar: avatar(a, "avatar--xs", { still: true }), label: a.name, sub: a.role || modelSummary(a), run: async () => {
      await call("reassign", { id: t.dataset.id, to: a.id });
      toast("Moved to " + a.name, { icon: "arrow-right" });
    } }))]),
});
