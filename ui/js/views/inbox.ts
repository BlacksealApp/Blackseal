import type { Mail } from "../model.js";
import { PREVIEW, REVEAL, WINDOWS } from "../system.js";
import { esc, icon } from "../dom.js";
import { act, draw, go, page, seg } from "../app.js";
import { avatar } from "../avatar.js";
import { agoPhrase, ago, clock, count, dots, extension } from "../format.js";
import { markdown, plain } from "../markdown.js";
import { confirm, copy, menu, toast } from "../overlay.js";
import { agent, call, desk, questions, ui } from "../store.js";
import { onSwipe, swipeRow } from "../swipe.js";
import { fileColor, isPicture, nameOf, tile } from "./files.js";
import { questionCard } from "./questions.js";

const ROWS = 150;
const FILTERS: [string, string][] = [["all", "All"], ["files", "Files"], ["questions", "Questions"], ["archived", "Archived"], ["team", "Team"]];
const teamMail = (m: Mail) => m.fromId && m.toId && !m.user && ["task", "message", "result"].includes(m.kind);
const route = (m: Mail) => m.from + " → " + (m.toName || agent(m.toId)?.name || "Former agent");
const shows = (m: Mail) => m.kind === "delivery" || m.kind === "question" || m.kind === "access";
const waiting = (m: Mail) => (m.kind === "question" || m.kind === "access") && !m.answer && !!agent(m.fromId);

function listed() {
  const { filter, search } = ui.mail,
    q = search.trim().toLowerCase();
  return desk.mail.filter((m) => {
    if (filter === "team" ? !teamMail(m) : !shows(m) || !!m.archived !== (filter === "archived")) return false;
    if (filter === "questions" && m.kind !== "question" && m.kind !== "access") return false;
    if (filter === "files" && m.kind !== "delivery") return false;
    return !q || [m.title, m.body, m.from, m.toName, ...(m.files || []).map(nameOf)].join(" ").toLowerCase().includes(q);
  });
}
const titleOf = (m: Mail) => (m.kind === "question" && /^Question from /.test(m.title) ? plain(m.body, 90) : m.title);
function row(m: Mail, chosen: boolean) {
  const gone = !!m.archived,
    a = agent(m.fromId),
    unread = !gone && (waiting(m) || (m.kind === "delivery" && !m.read)),
    kind = m.files?.length ? extension(m.files[0]!) : "";
  const art = a ? avatar(a, "avatar--sm", { still: true }) : kind ? `<span class="out-ftype out-ftype--rich" style="--fc:${fileColor(kind)}">${esc(kind)}</span>` : `<span class="out-ftype">${icon("file-text")}</span>`;
  if (teamMail(m)) return `<button type="button" class="inb-row out-row${chosen ? " sel" : ""}" data-act="selectMail" data-id="${esc(m.id)}"${chosen ? ' aria-current="true"' : ""}><span class="out-dot"></span>${art}<span class="out-body"><span class="out-top"><b>${esc(route(m))}</b><time>${ago(m.at)}</time></span><span class="out-line2"><span class="out-prev">${esc(plain(m.body, 140))}</span></span></span></button>`;
  return swipeRow({
    kind: "mail",
    id: esc(m.id),
    danger: gone,
    icon: icon(gone ? "trash-2" : "archive"),
    label: gone ? "Delete" : "Archive",
    body: `<button type="button" data-own="style" class="inb-row out-row${chosen ? " sel" : ""}${unread ? " unread" : ""}${kind ? " is-file" : ""}" data-act="selectMail" data-id="${esc(m.id)}"${chosen ? ' aria-current="true"' : ""}><span class="out-dot"></span>${art}<span class="out-body"><span class="out-top"><b>${esc(titleOf(m))}</b><time>${ago(m.at)}</time></span><span class="out-line2"><span class="inb-agent-name">${esc(a?.name || m.from)}</span><span class="out-prev">${esc(m.answer ? "Answered: " + m.answer : plain(m.body, 140))}</span></span></span></button>`,
  });
}
const section = (label: string, items: Mail[], chosen: Mail | null, sub?: number) =>
  items.length ? `<div class="inb-sec-head${sub ? " inb-sec-head--sub" : ""}"><span>${label}</span><span class="inb-sec-cnt">${items.length}</span></div>${items.slice(0, ROWS).map((m) => row(m, m.id === chosen?.id)).join("")}` : "";
function list(items: Mail[], chosen: Mail | null) {
  const { filter, search } = ui.mail;
  if (!items.length) {
    const [art, title, text] = search ? ["search", "No matches", "Try another search."] : filter === "team" ? ["inbox", "No team messages", "Messages between agents appear here."] : filter === "archived" ? ["archive", "Nothing archived", "Swipe an item left to archive it."] : ["inbox", "All caught up", "Finished work and questions from your team arrive here."];
    return `<div class="empty"><div class="e-icon">${icon(art)}</div><h3>${title}</h3><p>${text}</p></div>`;
  }
  if (filter !== "all") return section(FILTERS.find(([id]) => id === filter)![1], items, chosen);
  const files = items.filter((m) => m.kind === "delivery"),
    asked = items.filter((m) => m.kind === "question" || m.kind === "access");
  return section("Finished work", files, chosen) + section("Questions", asked, chosen, files.length);
}
const openThread = (m: Mail) => (agent(m.fromId) ? `<button class="btn btn--pill" data-agent="${m.fromId}">Open conversation</button>` : "");
const foot = (m: Mail) =>
  `<div class="rd-foot"><button class="btn btn--plain" data-act="copyMail" data-id="${esc(m.id)}">Copy text</button>${m.files?.length ? `<button class="btn btn--plain" data-act="shareMail" data-id="${esc(m.id)}" data-n="${m.files.length}">Share</button>` : ""}${m.archived ? `<button class="btn btn--plain" data-act="restoreMail" data-id="${esc(m.id)}">Restore</button><button class="btn btn--plain btn--danger" data-act="deleteMail" data-id="${esc(m.id)}">Delete</button>` : `<button class="btn btn--plain" data-act="archiveMail" data-id="${esc(m.id)}">Archive</button>`}</div>`;
function question(m: Mail) {
  const a = agent(m.fromId);
  return `<article class="inb-reader" data-key="${esc(m.id)}"><header class="art-head">${a ? avatar(a, "avatar--lg", { still: true }) : ""}<div class="art-head-meta"><h2>${esc(a?.name || m.from)} asked</h2><p>${dots(agoPhrase(m.at), m.blocking && !m.answer ? "waiting for you" : "")}</p></div>${openThread(m)}</header>
    ${waiting(m) ? questionCard(m, { full: true, bare: true }) : `<div class="rd-text md selectable">${markdown(m.body)}</div><div class="answered">${icon("check")}<span>${m.answer ? "You answered “" + esc(m.answer) + "”" : "No longer waiting"}</span></div>`}${foot(m)}</article>`;
}
function fileRow(m: Mail, file: string, n: number) {
  const kind = extension(file),
    id = esc(m.id);
  const buttons = `<div class="ql-actions"><button class="btn btn--pill${n ? "" : " btn--primary"}" data-act="openFile" data-id="${id}" data-n="${n}">${icon("external-link")}<span>Open</span></button>${WINDOWS ? "" : `<button class="btn btn--pill" data-act="lookFile" data-id="${id}" data-n="${n}" data-tip="${PREVIEW}"${n ? "" : ' data-kbd="Space"'}>${icon("eye")}<span>${PREVIEW}</span></button>`}<button class="ib" data-act="sendToDevice" data-file="${esc(file)}" data-tip="Send to device (Taildrop alpha)" aria-label="Send ${esc(nameOf(file))} to another device" aria-haspopup="menu">${icon("send")}</button><button class="ib" data-act="revealFile" data-id="${id}" data-n="${n}" data-tip="${REVEAL}" aria-label="${REVEAL}: ${esc(nameOf(file))}">${icon("folder-search")}</button></div>`;
  const picture = isPicture(file) ? `<button class="art-picture" data-act="openFile" data-id="${id}" data-n="${n}" aria-label="Open ${esc(nameOf(file))}"><span data-live data-thumb data-mail="${id}" data-n="${n}" data-size="900"></span></button>` : "";
  return `<div class="art-card art-card--hero card" data-key="${id}-${n}"><div class="art-bar art-bar--hero"><div class="art-fname"><span class="file-ic" style="--c:${fileColor(kind)}">${esc(kind)}</span><div class="art-fname-stack"><b>${esc(nameOf(file))}</b></div></div>${buttons}</div>${picture}</div>`;
}
function teamReader(m: Mail) {
  const type = ({ task: "Task", result: "Result", message: "Message" } as Record<string, string>)[m.kind];
  const state = m.held || (m.agentRead ? "Received" : m.auto ? "Notice" : "Sent");
  return `<article class="inb-reader" data-key="${esc(m.id)}"><header class="art-head"><div class="art-head-meta"><h2>${esc(route(m))}</h2><p>${esc(dots(type, agoPhrase(m.at), state))}</p></div></header>
    <div class="rd-text md selectable">${markdown(m.body)}</div></article>`;
}
function delivery(m: Mail) {
  const a = agent(m.fromId);
  return `<article class="inb-reader" data-key="${esc(m.id)}"><header class="art-head art-head--deliverable">${a ? avatar(a, "avatar--lg", { still: true }) : m.files?.length ? tile(m, 0) : ""}<div class="art-head-meta"><h2>${esc(m.title)}</h2><p>${esc(dots(a?.name || m.from, ago(m.at) === "Now" ? "just now" : new Date(m.at).toDateString() === new Date().toDateString() ? clock(m.at) : ago(m.at) + ", " + clock(m.at), m.files?.length > 1 ? count(m.files.length, "file") : ""))}</p></div>${openThread(m)}</header>
    <div class="rd-text md selectable">${markdown(m.body)}</div>${(m.files || []).map((f, n) => fileRow(m, f, n)).join("")}${foot(m)}</article>`;
}
page("inbox", {
  html() {
    const items = listed(),
      { selected, filter, search } = ui.mail,
      chosen = items.find((m) => m.id === selected) || null,
      asked = questions(),
      stored = desk.mail.filter((m) => shows(m) && m.archived).length;
    const otherAsked = asked.filter((q) => q.id !== chosen?.id);
    const quick = otherAsked.length && filter === "all" && !search ? `<section class="inb-qstrip" aria-label="Waiting for you"><div class="inb-qs-head"><span class="inb-qs-title">Waiting for you</span><span class="inb-qs-count">${otherAsked.length}</span></div><div class="inb-qs-row">${otherAsked.slice(0, 6).map((q) => questionCard(q, { compact: true })).join("")}</div></section>` : "";
    const tabs = FILTERS.map(([id, label]): [string, string] => [id, id === "archived" && stored ? `<span>${label}</span><span class="inb-tab-cnt">${stored}</span>` : label]);
    return `<div class="inb-wrap">${quick}<div class="split inb-split">
      <div class="split-list scroll"><div class="inb-list-head">${seg("inbox", "mailFilter", tabs, filter, "", "Show")}</div>
        <div class="inb-search"><div class="field">${icon("search")}<input type="search" data-input="mailSearch" value="${esc(search)}" placeholder="Search" aria-label="Search Inbox"></div></div>
        <div class="inb-list-items">${list(items, chosen)}</div></div>
      <div class="split-detail scroll">${chosen ? (teamMail(chosen) ? teamReader(chosen) : chosen.kind === "question" || chosen.kind === "access" ? question(chosen) : delivery(chosen)) : `<div class="empty"><div class="e-icon">${icon("mail-open")}</div><h3>Choose an item</h3><p>${filter === "team" ? "Select a team message to read it." : "Read it here, then swipe to archive."}</p></div>`}</div>
    </div></div>`;
  },
  enter: () => {
    if (!listed().some((m) => m.id === ui.mail.selected)) {
      const first = listed()[0];
      if (first) ui.mail.selected = first.id;
    }
    read();
    draw();
  },
});
function read() {
  const m = desk.mail.find((x) => x.id === ui.mail.selected);
  if (m && shows(m) && !m.read) call("markRead", { ids: [m.id] }).catch(() => {});
}
function select(id: string | null) {
  ui.mail.selected = id;
  read();
  draw(() => document.querySelector(".split-detail")?.scrollTo(0, 0));
}
function neighbour(id: string) {
  const items = listed(),
    n = items.findIndex((m) => m.id === id);
  return items[n + 1]?.id || items[n - 1]?.id || null;
}
async function put(id: string, on: boolean) {
  const next = ui.mail.selected === id ? neighbour(id) : ui.mail.selected;
  await call("archive", { ids: [id], on });
  if (ui.page === "inbox") select(next);
  toast(on ? "Archived" : "Restored", { icon: on ? "archive" : "archive-restore", undo: () => call("archive", { ids: [id], on: !on }) });
}
const erase = (id: string) =>
  confirm({
    title: "Delete this item?",
    text: "It leaves Blackseal for good. The files it points to stay where they are.",
    actions: [{ label: "Delete", style: "btn--danger btn--filled", run: () => call("removeMail", { ids: [id] }) }, { label: "Cancel" }],
  });
onSwipe("mail", (id): unknown => {
  const m = desk.mail.find((x) => x.id === id);
  if (!m) return;
  if (m.archived) return call("removeMail", { ids: [id] });
  return put(id, true);
});
export function openMail(id: string) {
  const item = desk.mail.find((m) => m.id === id && (shows(m) || teamMail(m)));
  if (!item) return false;
  Object.assign(ui.mail, { selected: id, filter: teamMail(item) ? "team" : item.archived ? "archived" : "all", search: "" });
  if (ui.page === "inbox") select(id);
  else go("inbox");
  return true;
}
act({
  selectMail: (t) => select(t.dataset.id!),
  openMail: (t) => openMail(t.dataset.id!),
  mailFilter: (t) => {
    ui.mail.filter = t.dataset.v!;
    select(listed()[0]?.id || null);
  },
  mailSearch: (t) => {
    ui.mail.search = (t as HTMLInputElement).value;
    draw();
  },
  archiveMail: (t) => put(t.dataset.id!, true),
  restoreMail: (t) => put(t.dataset.id!, false),
  deleteMail: (t) => erase(t.dataset.id!),
  copyMail: (t) => copy(desk.mail.find((m) => m.id === t.dataset.id)!.body),
  sendToDevice: async (t) => {
    const file = t.dataset.file || "";
    const status = await call<{ installed?: boolean; connected?: boolean; devices?: { name: string; dns?: string; os?: string; online?: boolean }[]; error?: string }>("tailscaleStatus");
    if (!status?.installed) return toast("Install Tailscale to send files to another device (alpha).", { icon: "send" });
    if (!status.connected) return toast(status.error || "Sign in to Tailscale to see your devices.", { icon: "send" });
    const devices = (status.devices || []).filter((d) => d.online !== false);
    if (!devices.length) return toast("No online Tailscale devices found.", { icon: "send" });
    menu(t, [
      { header: "Send via Taildrop (Alpha)" },
      ...devices.map((d) => ({
        icon: "laptop",
        label: d.name,
        sub: d.os || d.dns || "",
        run: async () => {
          await call("tailscaleSend", { file, device: d.dns || d.name });
          toast(`Sent ${nameOf(file)} to ${d.name}`, { icon: "send" });
        },
      })),
    ], "end");
  },
});
document.addEventListener("keydown", (e) => {
  if (ui.page !== "inbox" || e.key !== " " || e.repeat || e.metaKey || e.ctrlKey || e.altKey || document.querySelector("#layer")?.childElementCount) return;
  if ((e.target as Element).matches("input, textarea, button:not(.inb-row), a, [role]")) return;
  const look = document.querySelector('.inb-reader [data-act="lookFile"]');
  if (!look) return;
  e.preventDefault();
  (look as HTMLElement).click();
});
document.addEventListener("keydown", (e) => {
  if (ui.page !== "inbox" || !["ArrowDown", "ArrowUp"].includes(e.key) || (e.target as Element).matches("input, textarea") || e.metaKey) return;
  const items = [...document.querySelectorAll<HTMLElement>(".inb-row")],
    n = items.findIndex((r) => r.dataset.id === ui.mail.selected),
    next = items[n + (e.key === "ArrowDown" ? 1 : -1)];
  if (!next) return;
  e.preventDefault();
  select(next.dataset.id!);
  next.focus({ preventScroll: true });
  next.scrollIntoView({ block: "nearest" });
});
