import type { Agent, ChatRecord } from "../model.js";
import type { Kind } from "../store.js";
import type { ConvoHost } from "../convo.js";
import { $, esc, icon } from "../dom.js";
import { act, draw, page, run } from "../app.js";
import { chatOf, draftOf, mount, newChat, openChat, send } from "../chats.js";
import { emptyState } from "../convo.js";
import { ago, baseName } from "../format.js";
import { hint, kbd } from "../keys.js";
import { confirm, menu, sheet, toast } from "../overlay.js";
import { PROVIDERS, agent, call, current, desk, ui } from "../store.js";
import { canContinue, composer, continueItem, effortName, showDraft } from "./compose.js";
import { mountTerminal } from "./terminal.js";
import { viewOf } from "./toolbar.js";

const STARTERS = [
  ["notebook", "Continue from your Brief"],
  ["git-compare", "Review the latest changes"],
  ["book-open", "Explain this project"],
];
const JUMP_PX = 240;
let shown: { key: string; host: HTMLElement; close: () => unknown } | null = null;

const starters = (a: Agent) =>
  `<div class="starters">${STARTERS.map(([art, text]) => `<button class="btn btn--pill" data-act="starter" data-id="${a.id}" data-text="${esc(text)}">${icon(art!)}${esc(text)}</button>`).join("")}</div>`;

function strip(a: Agent) {
  const use = chatOf(a.id)?.t.usage || a.context,
    share = use?.used && use?.window ? Math.min(100, Math.round((use.used / use.window) * 100)) : null,
    effort = a.effort || a.runs?.effort;
  const place = a.worktree
    ? `<button class="us-btn us-branch" data-act="changes" data-id="${a.id}" title="Review this agent’s separate copy">${icon("git-branch")}<span>${esc(a.worktree.branch || "Separate copy")}</span></button>`
    : `<button class="us-btn" data-act="agentFolder" data-id="${a.id}" title="${esc(a.folder.path)}">${icon("folder")}<span>${esc(a.folder.missing ? "Folder missing" : baseName(a.folder.path))}</span></button>`;
  return `<div class="unit-strip">
    ${a.role ? `<span class="us-item us-role">${esc(a.role)}</span><span class="us-sep" aria-hidden="true"></span>` : ""}
    <button class="us-btn" data-act="modes" data-id="${a.id}">${esc(a.label)}${effort && a.kind !== "gemini" ? " · " + effortName(effort) : ""}</button>
    <span class="us-sep" aria-hidden="true"></span>${place}<span class="us-spacer"></span>
    ${share === null ? "" : `<button class="us-ctx" data-act="modes" data-id="${a.id}" aria-label="Context ${share}% full"><span>Context</span><span class="us-bar"><i style="width:${share}%"></i></span><b>${share}%</b></button>`}
  </div>`;
}
const pastBar = (a: Agent, chat: ChatRecord) =>
  `<div class="past-bar glass"><span>${icon("clock")}${esc(chat.title)} · ${ago(chat.at)}, with ${esc(PROVIDERS[(chat.provider === "antigravity" ? "gemini" : chat.provider) as Kind]?.name || chat.provider)}</span><button class="btn btn--pill btn--primary" data-act="newChat" data-id="${a.id}">New Conversation</button></div>`;

page("agent", {
  html() {
    const a = current();
    if (!a) return "";
    if (viewOf(a) === "terminal") return `<div class="term-host" data-key="term-${a.id}" data-live></div>`;
    const chat = chatOf(a.id)?.chat;
    return `<div class="convo-wrap" data-key="chat-${a.id}" data-own="style">${strip(a)}
      <div class="convo scroll" data-live></div>
      <button class="jump" data-own="class style" data-act="jump" data-id="${a.id}" aria-label="Jump to Latest" data-tip="Jump to Latest"${hint("jump")}>${icon("arrow-down")}</button>
      ${chat?.readOnly ? pastBar(a, chat) : composer(a)}
      <button class="edge-plus glass" data-act="addPanel" data-tip="Open Another Agent" aria-label="Open Another Agent">${icon("plus")}</button>
    </div>`;
  },
  update(host) {
    const a = current();
    if (!a) return;
    const key = a.id + ":" + viewOf(a);
    if (shown?.key === key && shown.host.isConnected) return;
    shown?.close();
    const inner = $(".term-host, .convo", host);
    const close = inner!.matches(".term-host") ? mountTerminal(inner!, a.id) : mountChat(inner!, a.id);
    shown = { key, host: inner!, close };
  },
  leave() {
    shown?.close();
    shown = null;
  },
});
function mountChat(host: ConvoHost, id: string) {
  const wrap = host.closest<HTMLElement>(".convo-wrap")!;
  const close = mount(host, id, { empty: () => emptyState(agent(id), starters(agent(id)!)) });
  const jump = $(".jump", wrap);
  host.convo!.onScroll = (left) => jump!.classList.toggle("show", left > JUMP_PX);
  let layout: number | undefined;
  const sized = new ResizeObserver(() => {
    layout ||= requestAnimationFrame(measure);
  });
  function measure() {
    layout = 0;
    const below = $(".composer, .past-bar", wrap);
    if (below) wrap.style.setProperty("--composer-h", below.offsetHeight + "px");
    if (below) jump!.style.bottom = below.offsetHeight + 30 + "px";
    if (host.convo?.pinned) host.convo.toEnd();
  }
  const watch = () => {
    sized.disconnect();
    const below = $(".composer, .past-bar", wrap);
    if (below) sized.observe(below);
  };
  watch();
  const swapped = new MutationObserver(watch);
  swapped.observe(wrap, { childList: true });
  if (!matchMedia("(pointer: coarse)").matches) $("textarea", wrap)?.focus({ preventScroll: true });
  return () => {
    sized.disconnect();
    cancelAnimationFrame(layout!);
    swapped.disconnect();
    close();
  };
}

async function history(t: HTMLElement, scroll?: number | Event) {
  const a = current();
  if (!a) return;
  const list = await call<ChatRecord[]>("chats", { id: a.id }),
    open = chatOf(a.id)?.chat;
  const removeHere = (chat: ChatRecord, instant?: boolean) => {
    const top = $("#layer .menu-scroll")?.scrollTop || 0;
    return removeChat(a.id, chat, instant, () => current()?.id === a.id && history(t.isConnected === false ? $(".conv-title")! : t, top));
  };
  const shown = menu(t, [
    { icon: "square-pen", label: "New Conversation", kbd: kbd("newChat"), run: () => run("newChat", { dataset: { id: a.id } } as unknown as EventTarget) },
    { icon: "notebook", label: "New Conversation from " + a.name + "’s Brief", run: () => fromBrief(a.id) },
    "-",
    { header: "Conversations" },
    ...list.map((c) => ({ label: c.title, sub: ago(c.at) + (c.readOnly ? " · read only" : ""), check: c.id === open?.id, run: () => openChat(a.id, c.id), action: { icon: "trash-2", label: `Remove “${c.title}”…`, danger: true, instant: true, run: (e: MouseEvent) => removeHere(c, e?.shiftKey) } })),
    open && "-",
    open && !open.readOnly && canContinue(a) && continueItem(a),
    open && { icon: "pencil", label: "Rename Conversation…", run: () => renameChat(a.id, open) },
    open && { icon: "trash-2", label: "Remove Conversation…", danger: true, run: () => removeHere(open) },
  ]);
  if (scroll !== undefined && shown?.style) {
    shown.style.animation = "none";
    $(".menu-scroll", shown)!.scrollTop = scroll as number;
  }
}
async function fromBrief(id: string) {
  await newChat(id);
  draftOf(id).text = "Read your Brief and pick up where you left off.";
  await send(id);
}
function renameChat(id: string, chat: ChatRecord) {
  const s = sheet(
    `<form class="sheet-body"><h2>Rename Conversation</h2><div class="field"><input name="title" value="${esc(chat.title)}" maxlength="80" aria-label="Name"></div></form><div class="sheet-foot"><button class="btn btn--wide" data-close>Cancel</button><button class="btn btn--primary btn--wide" data-save>Rename</button></div>`,
  );
  const save = async () => {
    await call("renameChat", { id, chat: chat.id, title: $<HTMLInputElement>("input", s)!.value });
    s.close();
    await openChat(id, chat.id);
  };
  $("[data-save]", s)!.addEventListener("click", save);
  $("form", s)!.addEventListener("submit", save);
  $<HTMLInputElement>("input", s)!.select();
}
function removeChat(id: string, chat: ChatRecord, instant?: unknown, after?: () => unknown): Promise<unknown> | void {
  const remove = async () => {
    await call("removeChat", { id, chat: chat.id });
    if (chatOf(id)?.chat.id === chat.id) await openChat(id);
    toast("Conversation removed", { icon: "trash-2" });
    await after?.();
  };
  if (instant) return remove();
  confirm({
    title: "Remove this conversation?",
    text: `“${chat.title}” leaves Blackseal. The original record stays with ${PROVIDERS[agent(id)!.kind]?.via || "the provider"}.`,
    actions: [
      { label: "Remove", style: "btn--danger btn--filled", run: remove },
      { label: "Cancel", run: after },
    ],
  });
}
act({
  history,
  removeConversation: (t) => removeChat(t.dataset.id!, chatOf(t.dataset.id!)!.chat),
  "key:chats": () => $(".conv-title")?.click(),
  starter: (t) => {
    draftOf(t.dataset.id!).text = t.dataset.text!;
    showDraft(t.dataset.id!);
  },
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !current() || e.defaultPrevented || e.isComposing ||
      e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || (e.target as Element).closest?.(".xterm")) return;
  e.preventDefault();
  if (ui.inspector) {
    ui.inspector = false;
    draw();
  } else run(desk.settings.escStops ? "key:stop" : "key:grid", e.target, e);
});
