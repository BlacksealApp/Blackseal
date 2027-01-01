import type { Agent, ChatRecord } from "../model.js";
import type { Kind } from "../store.js";
import type { ConvoHost } from "../convo.js";
import { $, esc, icon, spinner } from "../dom.js";
import { act, draw, go, page, run } from "../app.js";
import { chatOf, draftOf, mount, newChat, openChat, send } from "../chats.js";
import { emptyState } from "../convo.js";
import { ago, capital } from "../format.js";
import { findMessages, heads } from "../thread.js";
import { hint, kbd, symbols } from "../keys.js";
import { attempt, confirm, menu, sheet, toast } from "../overlay.js";
import { PROVIDERS, agent, call, current, desk, remember, ui } from "../store.js";
import { canContinue, composer, continueItem, showDraft } from "./compose.js";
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
  `<div class="starters">${STARTERS.map(([art, text]) => `<button class="btn btn--pill" data-act="starter" data-id="${a.id}" data-text="${esc(text)}">${icon(art!)}<span>${esc(text)}</span></button>`).join("")}</div>`;

const SOURCE_LABEL: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
};
function subagentTree(a: Agent) {
  const children = (Array.isArray(a.activeChildren) ? a.activeChildren : []).filter((c) => !!c.source && c.source !== "blackseal");
  if (!children.length) return "";
  const working = children.filter((c) => c.status === "working").length;
  const rows = children
    .map((c) => {
      const native = !!c.source && c.source !== "blackseal";
      const mark =
        c.status === "working"
          ? spinner()
          : c.status === "needs-you" || c.status === "error"
            ? icon("circle-alert")
            : c.status === "done"
              ? icon("circle-check")
              : icon("clock");
      const badge = native ? `<span class="sa-child-badge">${esc(SOURCE_LABEL[c.source!] || c.source!)}</span>` : "";
      const model = c.model ? `<span class="sa-child-badge">${esc(/^[a-z]/.test(c.model) ? capital(c.model) : c.model)}</span>` : "";
      const branch = c.branch
        ? `<button type="button" class="sa-child-branch" data-act="changes" data-id="${esc(c.id)}" title="${c.autoWorktree ? "Auto-isolated worktree" : "Separate copy"}">${icon("git-branch")}<span>${esc(c.branch)}</span></button>`
        : "";
      const when = c.startedAt ? `<time>${ago(c.startedAt)}</time>` : "";
      const step = c.step ? `<span class="sa-child-step">${esc(c.step)}</span>` : "";
      const log =
        Array.isArray(c.log) && c.log.length > 0
          ? `<details class="sa-child-log"><summary>${icon("chevron-right", "sa-child-chev")}<span>${c.log.length} step${c.log.length === 1 ? "" : "s"}</span></summary><ol>${c.log.map((line) => `<li>${esc(line)}</li>`).join("")}</ol></details>`
          : "";
      const actions = native
        ? c.source === "codex" || c.output || (Array.isArray(c.log) && c.log.length > 0)
          ? `<span class="sa-child-acts"><button type="button" class="ib" data-act="inspectChild" data-agent="${esc(a.id)}" data-source="${esc(c.source!)}" data-child="${esc(c.id)}" data-name="${esc(c.name)}" data-model="${esc(c.model || "")}" data-tip="View output" aria-label="View ${esc(c.name)}">${icon("arrow-up-right")}</button></span>`
          : ""
        : `<span class="sa-child-acts">
          <button type="button" class="ib" data-act="openChildAgent" data-id="${esc(c.id)}" data-tip="Open" aria-label="Open ${esc(c.name)}">${icon("arrow-up-right")}</button>
          ${c.status === "working" ? `<button type="button" class="ib" data-act="stopChildAgent" data-id="${esc(c.id)}" data-tip="Stop" aria-label="Stop ${esc(c.name)}">${icon("square")}</button>` : ""}
        </span>`;
      return `<div class="sa-child sa-child--${c.status}">
        <span class="sa-child-mark">${mark}</span>
        <div class="sa-child-main">
          <div class="sa-child-top"><b>${esc(c.name)}</b>${badge}${model}${branch}${when}</div>
          ${c.task ? `<span class="sa-child-task">${esc(c.task)}</span>` : ""}${step}${log}
        </div>
        ${actions}
      </div>`;
    })
    .join("");
  const label = `${children.length} subagent${children.length === 1 ? "" : "s"}`;
  const lead = children.find((c) => c.status === "working") || children.find((c) => c.status === "needs-you" || c.status === "error") || children[0];
  const leadText = lead ? `${lead.name}${lead.step ? " — " + lead.step : lead.task ? " — " + lead.task : ""}` : "";
  const count = working && children.length > 1 ? `<em>${working} running</em>` : "";
  const isOpen = ui.subagentsClosed[a.id] === false;
  return `<details class="sa-tree" data-key="sa-${esc(a.id)}-${isOpen ? 1 : 0}"${isOpen ? " open" : ""}>
    <summary class="sa-tree-head" data-act="toggleSubagentTree" data-id="${esc(a.id)}">${working ? spinner() : icon("git-branch")}<b>${label}</b>${leadText ? `<span class="sa-tree-live">· ${esc(leadText)}</span>` : ""}${count}${icon("chevron-right", "sa-tree-chev")}</summary>
    <div class="sa-tree-list">${rows}</div>
  </details>`;
}

const pastBar = (a: Agent, chat: ChatRecord) =>
  `<div class="past-bar glass"><span>${icon("clock")}${esc(chat.title)} · ${ago(chat.at)}, with ${esc(PROVIDERS[(chat.provider === "antigravity" ? "gemini" : chat.provider) as Kind]?.name || chat.provider)}</span><button class="btn btn--pill btn--primary" data-act="newChat" data-id="${a.id}">New conversation</button></div>`;

function botView(a: Agent) {
  const b = a.bot;
  const state = b?.status === "working" ? "Working" : b?.status === "idle" ? "Connected" : "Waiting for daemon";
  const seen = b?.seenAt ? ago(b.seenAt) : "Never";
  const mail = desk.mail
    .filter((m) => m.toId === a.id)
    .slice(0, 12)
    .map((m) => `<div class="bot-mail"><b>${esc(m.title || "Task")}</b><span>${esc(m.from || "You")} · ${ago(m.at)}${m.agentRead ? " · Read" : " · Unread"}</span><p>${esc((m.body || "").slice(0, 220))}</p></div>`)
    .join("");
  return `<div class="bot-panel scroll" data-key="bot-${esc(a.id)}">
    <div class="bot-head">
      <div><h2>${esc(a.name)}</h2><span class="bot-meta">${esc(state)} · Last seen ${esc(seen)}${b?.note ? ` · ${esc(b.note)}` : ""}</span></div>
      <button type="button" class="btn btn--pill" data-act="rotateBotToken" data-id="${esc(a.id)}">New token</button>
    </div>
    <form class="bot-send" data-form="sendBotTask" data-id="${esc(a.id)}">
      <label class="field"><input name="text" placeholder="Send a task or message to ${esc(a.name)}…" aria-label="Message for bot" autocomplete="off"></label>
      <button type="submit" class="btn btn--pill btn--primary">Send</button>
    </form>
    <div class="bot-list"><h3>Inbox (${desk.mail.filter((m) => m.toId === a.id).length})</h3>${mail || `<p class="bot-empty">No messages queued yet. Send a task above or delegate to ${esc(a.name)} from another agent.</p>`}</div>
  </div>`;
}
page("agent", {
  html() {
    const a = current();
    if (!a) return "";
    if (a.provider === "bot") return botView(a);
    if (viewOf(a) === "terminal") return `<div class="term-host" data-key="term-${a.id}" data-live></div>`;
    const chat = chatOf(a.id)?.chat;
    return `<div class="convo-wrap" data-key="chat-${a.id}" data-own="style">${subagentTree(a)}
      <div class="convo scroll" data-live></div>
      <button class="jump" data-own="class style" data-act="jump" data-id="${a.id}" aria-label="Jump to latest" data-tip="Jump to latest"${hint("jump")}>${icon("arrow-down")}</button>
      ${chat?.readOnly ? pastBar(a, chat) : composer(a)}
      <button class="edge-plus glass" data-act="addPanel" data-tip="Open another agent" aria-label="Open another agent">${icon("plus")}</button>
    </div>`;
  },
  update(host) {
    const a = current();
    if (!a || a.provider === "bot") {
      shown?.close();
      shown = null;
      return;
    }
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

function findInThread() {
  const view = (shown?.host as ConvoHost | undefined)?.convo;
  const thread = view?.thread;
  if (!view || !thread || !view.t) return;
  let version = 0;
  let timer: ReturnType<typeof setTimeout>;
  const panel = sheet(`<div class="sp-field">${icon("search")}<input type="search" aria-label="Find in conversation" placeholder="Find in conversation…" maxlength="200"></div><div class="sp-results scroll"></div>`, {
    cls: "=spotlight glass", label: "Find in conversation", clear: true,
    onClose() { clearTimeout(timer); version++; },
  });
  const input = $<HTMLInputElement>("input", panel)!;
  const results = $(".sp-results", panel)!;
  const search = async (n: number) => {
    const query = input.value.trim();
    results.replaceChildren();
    if (!query) return;
    const status = document.createElement("div");
    status.className = "sp-sec";
    status.setAttribute("role", "status");
    status.textContent = "Searching…";
    results.append(status);
    let total = 0;
    const append = (items: typeof thread.older) => {
      for (const hit of findMessages(items, query)) {
        if (total === 100) break;
        const button = document.createElement("button");
        button.className = "mi";
        button.innerHTML = `<span class="t">${esc(hit.snippet)}</span><span class="sub">${hit.at ? ago(hit.at) : ""}</span>`;
        button.onclick = () => {
          panel.close();
          if (view.thread === thread) view.reveal(hit.key);
        };
        results.append(button);
        total++;
      }
    };
    append(view.t!.items);
    append(thread.older);
    while (thread.previous && total < 100 && n === version && view.thread === thread) {
      const before = thread.older.length;
      await thread.earlier();
      if (n !== version) return;
      append(thread.older.slice(0, thread.older.length - before));
    }
    if (thread !== view.thread) return panel.close();
    status.textContent = total === 100 ? "Latest 100 matches · refine your search" : total ? total + (total === 1 ? " match" : " matches") : "No matches";
  };
  input.oninput = () => {
    clearTimeout(timer);
    results.replaceChildren();
    const n = ++version;
    timer = setTimeout(() => attempt(() => search(n)), 150);
  };
  input.onkeydown = e => {
    if (!e.isComposing && (e.key === "Enter" || e.key === "ArrowDown")) {
      const first = $<HTMLButtonElement>("button", results);
      if (e.key === "Enter") first?.click();
      else first?.focus();
      e.preventDefault();
    }
  };
  input.focus();
}

async function history(t: HTMLElement, scroll?: number | Event, parts = false) {
  const a = current();
  if (!a) return;
  const list = await call<ChatRecord[]>("chats", { id: a.id }),
    open = chatOf(a.id)?.chat;
  const grouped = heads(list);
  const visible = parts ? list.map(chat => ({ chat, ids: new Set([chat.id]) })) : grouped;
  const removeHere = (chat: ChatRecord, instant?: boolean) => {
    const top = $("#layer .menu-scroll")?.scrollTop || 0;
    return removeChat(a.id, chat, instant, () => current()?.id === a.id && history(t.isConnected === false ? $(".conv-title")! : t, top));
  };
  const shown = menu(t, [
    { icon: "square-pen", label: "New conversation", kbd: kbd("newChat"), run: () => run("newChat", { dataset: { id: a.id } } as unknown as EventTarget) },
    { icon: "notebook", label: "New conversation from " + a.name + "’s Brief", run: () => fromBrief(a.id) },
    "-",
    open && { icon: "search", label: "Find in conversation", kbd: symbols("Cmd+F"), run: findInThread },
    grouped.length < list.length && { icon: "history", label: parts ? "Group handoffs" : "Show individual parts", run: () => history(t, undefined, !parts) },
    { header: "Conversations" },
    ...visible.map(({ chat: c, ids }) => ({
      label: c.title, sub: ago(c.at) + (ids.size > 1 ? " · " + ids.size + " parts" : "") + (c.readOnly ? " · read only" : ""),
      check: !!open && ids.has(open.id), run: () => openChat(a.id, c.id),
      action: ids.size > 1 ? undefined : { icon: "trash-2", label: `Remove “${c.title}”`, danger: true, instant: true, run: (e: MouseEvent) => removeHere(c, e?.shiftKey) },
    })),
    open && "-",
    open && !open.readOnly && canContinue(a) && continueItem(a),
    open && { icon: "pencil", label: "Rename conversation", run: () => renameChat(a.id, open) },
    open && { icon: "trash-2", label: open.previous ? "Remove current part" : "Remove conversation", danger: true, run: () => removeHere(open) },
  ]);
  if (typeof scroll === "number" && shown?.style) {
    shown.style.animation = "none";
    $(".menu-scroll", shown)!.scrollTop = scroll;
  }
}
async function fromBrief(id: string) {
  await newChat(id);
  draftOf(id).text = "Read your Brief and pick up where you left off.";
  await send(id);
}
function renameChat(id: string, chat: ChatRecord) {
  const s = sheet(
    `<form class="sheet-body"><h2>Rename conversation</h2><div class="field"><input name="title" value="${esc(chat.title)}" maxlength="80" aria-label="Name"></div></form><div class="sheet-foot"><button class="btn btn--wide" data-close>Cancel</button><button class="btn btn--primary btn--wide" data-save>Rename</button></div>`,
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
  "key:findThread": findInThread,
  "key:chats": () => $(".conv-title")?.click(),
  openChildAgent: (t) => {
    ui.agent = t.dataset.id!;
    go("agent");
  },
  inspectChild: async (t) => {
    const name = t.dataset.name || "Subagent";
    const model = t.dataset.model || "";
    const source = t.dataset.source || "";
    const childId = t.dataset.child || "";
    const parent = agent(t.dataset.agent || "");
    const local = parent?.activeChildren?.find((c) => c.id === childId && c.source === source);
    let answer = local?.output || "";
    let tools = Array.isArray(local?.log) ? local.log : [];
    let status = local?.status === "working" ? "running" : local?.status === "error" ? "error" : "completed";
    if (!answer && source === "codex") {
      const detail = await call<{ available?: boolean; lastAnswer?: string; tools?: string[]; messages?: string[]; status?: string }>("subagentDetail", { source, childId });
      if (!detail?.available && !tools.length) return toast("Subagent transcript isn't available yet.");
      answer = detail?.lastAnswer || (detail?.messages || []).at(-1) || "";
      if (detail?.tools?.length) tools = detail.tools;
      if (detail?.status) status = detail.status;
    }
    const steps = tools.map((line) => `<li>${esc(line)}</li>`).join("");
    sheet(`<div class="sheet-body scroll bot-sheet">
      <div class="bot-head"><div><h2>${esc(name)}</h2><span class="bot-meta">${esc([status, model].filter(Boolean).join(" · "))}</span></div><button type="button" class="btn btn--pill" data-close>Done</button></div>
      ${answer ? `<div class="bot-snippet"><div class="bot-snippet-head"><b>Final answer</b><button type="button" class="btn btn--pill rv-mini" data-act="copyRaw" data-text="${esc(answer)}">${icon("copy")}<span>Copy</span></button></div><pre class="selectable"><code>${esc(answer)}</code></pre></div>` : `<p class="bot-empty">Still running or no final answer recorded yet.</p>`}
      ${steps ? `<div class="bot-snippet"><b>Steps</b><ol class="selectable">${steps}</ol></div>` : ""}
    </div>`);
  },
  toggleSubagentTree: (t, e) => {
    e?.preventDefault();
    const id = t.dataset.id!;
    const isOpen = ui.subagentsClosed[id] === false;
    ui.subagentsClosed[id] = isOpen ? true : false;
    const details = t.closest("details");
    if (details) details.open = !isOpen;
    remember();
    draw();
  },
  sendBotTask: async (t) => {
    const form = t as HTMLFormElement;
    const input = $<HTMLInputElement>("input[name='text']", form);
    const body = input?.value.trim() || "";
    if (!body) return;
    await call("assign", { to: t.dataset.id, text: body });
    if (input) input.value = "";
    toast("Sent to bot inbox", { icon: "send" });
  },
  stopChildAgent: (t) => call("stop", { id: t.dataset.id }),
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
