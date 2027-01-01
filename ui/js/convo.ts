import { Thread, type Part } from "./thread.js";
import type { Agent, ChatRecord } from "./model.js";
import type { Ask, Attachment, Item, Transcript } from "./transcript.js";

export interface ConvoOptions {
  agentId: string;
  empty?: () => string;
  compact?: boolean;
}
export type ConvoHost = HTMLElement & { convo?: Convo };
type Slot = HTMLDivElement & { live?: boolean | undefined; ms?: number | null | undefined; flow?: { settled: string; kept: number } | undefined };
interface Block {
  type: string;
  key: string;
  items: Item[];
  closed?: boolean;
  live?: boolean;
  ms?: number | null;
}
import "./transcript.js";
import { element, esc, icon, parse, patchChildren, shimmer, spinner } from "./dom.js";
import { avatar } from "./avatar.js";
import { baseName, clock, duration } from "./format.js";
import { growing, markdown } from "./markdown.js";
import { agent, call } from "./store.js";
import { cancelGlidesFrom, glideBy, isSteppedWheel, normalizeDelta, reducedMotion } from "./scroll.js";
import { modelSummary } from "./models.js";

const { Transcript } = window;
const BLOCKS_SHOWN = 80;
const MORE = 120;
const PINNED_PX = 48;
const WORK = new Set(["think", "tool"]);
const OUTPUT_SHOWN = 4000;
const REST_MS = 1000;
const GESTURE_MS = 150;
const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "]);

const TOOL_WORDS: Record<string, string> = {
  Bash: "Run",
  Read: "Read",
  Write: "Write",
  Edit: "Edit",
  MultiEdit: "Edit",
  Grep: "Search",
  Glob: "Find files",
  WebSearch: "Search the web",
  WebFetch: "Open page",
  Task: "Hand off",
  Agent: "Hand off",
};
const toolName = (name: unknown) => TOOL_WORDS[name as string] || String(name || "Tool").replace(/^mcp__/, "").replace(/__/g, ".").replace(/^blackseal\./, "");

const REMINDER = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g;
const stripReminders = (text: unknown) => {
  const raw = String(text || "");
  return raw.includes("<system-reminder>") ? raw.replace(REMINDER, "") : raw;
};
const messageActions = `<div class="m-acts"><button type="button" class="ib grip" draggable="true" data-tip="Drag to another agent" aria-label="Drag to another agent">${icon("grip-vertical")}</button><button type="button" class="ib" data-act="quoteMessage" data-tip="Quote in reply" aria-label="Quote in reply">${icon("text-quote")}</button><button type="button" class="ib" data-act="copyMessage" data-tip="Copy" aria-label="Copy">${icon("copy")}</button></div>`;

const ATTACHED: Record<string, string> = { image: "image", note: "notebook", file: "file-text" };
const attached = (f: Attachment) =>
  `<span class="att att--sent"><span class="att-ic">${icon(ATTACHED[f.kind] || "file-text")}</span><span class="att-t"><b>${esc(f.name || baseName(f.path || f as unknown as string))}</b></span></span>`;

function userHtml(it: Item) {
  const files = it.files?.length ? `<div class="m-att">${it.files.map(attached).join("")}</div>` : "";
  const time = it.at ? `<time>${clock(it.at)}</time>` : "";
  if (it.wake) {
    const from = agent(it.wake.from);
    return `<div class="m m-in m-directive m-directive--relay"><div class="dir-head">${from ? avatar(from, "avatar--xs", { still: true }) : ""}<b>${esc(it.wake.label)}</b>${it.pending ? "<span>waiting</span>" : ""}${time}</div><div class="dir-body selectable">${markdown(it.text)}</div></div>`;
  }
  const how = it.pending ? "sending" : it.steered ? "added while working" : "";
  return `<div class="m m-user m-directive"><div class="dir-head"><span class="dir-mark"></span><b>You</b>${how ? `<span>${how}</span>` : ""}${time}</div>${files}${it.text ? `<div class="dir-body selectable">${esc(it.text)}</div>` : ""}</div>`;
}
export function renderDiff(patch: string, review?: { id: string; file: string }) {
  let newLine = 0;
  let oldLine = 0;
  const raw = patch.endsWith("\n") ? patch.slice(0, -1).split("\n") : patch.split("\n");
  const lines = raw.flatMap((line) => {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      return [`<div class="diff-hunk diff-line"><span class="diff-ln"></span><span class="diff-code">${esc(line)}</span></div>`];
    }
    const isHeader = line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ");
    if (review && isHeader) return [];
    const isMeta =
      isHeader ||
      line.startsWith("new file mode ") ||
      line.startsWith("deleted file mode ") ||
      line.startsWith("old mode ") ||
      line.startsWith("new mode ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ");
    const isAdd = !isMeta && line.startsWith("+");
    const isDel = !isMeta && line.startsWith("-");
    const cls = isMeta ? "diff-meta" : isAdd ? "diff-add" : isDel ? "diff-del" : "diff-ctx";
    let num = "";
    if (!isMeta) {
      if (isAdd) {
        num = String(newLine);
        newLine += 1;
      } else if (isDel) {
        num = String(oldLine);
        oldLine += 1;
      } else {
        num = String(newLine);
        oldLine += 1;
        newLine += 1;
      }
    }
    if (review && !isMeta && num) {
      return [`<div class="${cls} diff-line"><button type="button" class="diff-ln diff-ln-btn" data-act="rvLineComment" data-id="${esc(review.id)}" data-file="${esc(review.file)}" data-line="${num}" title="Comment on line ${num}" aria-label="Comment on ${esc(review.file)} line ${num}">${num}</button><span class="diff-code">${esc(line || " ")}</span></div>`];
    }
    return [`<div class="${cls} diff-line"><span class="diff-ln">${num}</span><span class="diff-code">${esc(line || " ")}</span></div>`];
  });
  return `<div class="diff-view selectable">${lines.join("")}</div>`;
}
function diffBadge(diff?: { plus: number; minus: number }) {
  if (!diff || (!diff.plus && !diff.minus)) return "";
  return `<span class="diff-stat">${diff.plus ? `<i class="diff-plus">+${diff.plus}</i>` : ""}${diff.minus ? `<i class="diff-minus">−${diff.minus}</i>` : ""}</span>`;
}
function stepHtml(it: Item) {
  if (it.kind === "think")
    return it.text
      ? `<li class="step-think"><b>Thought</b> <span class="selectable">${esc(it.text.trim())}</span></li>`
      : "";
  const output = stripReminders(it.output);
  const state = it.status === "running" ? spinner() : it.status === "error" || it.error ? `<span class="step-bad">failed</span>` : "";
  const head = `<b>${esc(toolName(it.name))}</b> <span>${esc(it.label || "")}</span>${diffBadge(it.diff)}${state}`;
  if (it.diff?.text) {
    const cut = it.diff.text.length > OUTPUT_SHOWN ? it.diff.text.slice(0, OUTPUT_SHOWN) + "\n…" : it.diff.text;
    return `<li><details class="step"><summary>${head}</summary>${renderDiff(cut)}</details></li>`;
  }
  if (!output.trim()) return `<li>${head}</li>`;
  if (it.testSummary) return `<li><details class="step"><summary>${head} · ${esc(it.testSummary)}</summary><pre class="selectable">${esc(output)}</pre></details></li>`;
  const cut = output.length > OUTPUT_SHOWN ? output.slice(0, OUTPUT_SHOWN) + "\n…" : output;
  return `<li><details class="step"><summary>${head}</summary><pre class="selectable">${esc(cut)}</pre></details></li>`;
}
function workHtml(items: Item[], live: boolean | undefined, ms: number | null | undefined) {
  const tools = items.filter((it) => it.kind === "tool"),
    now = tools.findLast((it) => it.status === "running");
  const names = new Map<string, number>();
  for (const it of tools) names.set(toolName(it.name), (names.get(toolName(it.name)) || 0) + 1);
  const summary = now
    ? toolName(now.name) + " " + (now.label || "")
    : [...names].slice(0, 4).map(([n, c]) => n + (c > 1 ? " ×" + c : "")).join(", ");
  const title = live ? (now ? "Working" : "Thinking") : ms ? "Worked for " + duration(ms) : tools.length ? "Worked" : "Thought";
  const steps = items.map(stepHtml).join("");
  if (!steps && !live) return "";
  return `<details class="m m-work"><summary><span class="w-mark">${live ? spinner() : icon("check")}</span><span>${title}</span><span class="w-sum">${esc(summary)}</span>${icon("chevron-right", "w-chev")}</summary><ol>${steps}</ol></details>`;
}
const replyHtml = (it: Item) =>
  `<div class="m m-agent"><div class="selectable md">${markdown(stripReminders(it.text))}</div>${it.streaming ? "" : messageActions}</div>`;
const noteHtml = (it: Item) => `<div class="m m-note"><span>${esc(it.text)}</span></div>`;
const errorHtml = (it: Item) => `<div class="m m-error" role="alert">${icon("triangle-alert")}<span class="selectable">${esc(it.text)}</span></div>`;

function group(t: Transcript) {
  const out: Block[] = [];
  for (const it of t.items) {
    const last = out.at(-1);
    if (WORK.has(it.kind)) {
      if (last?.type === "work" && !last.closed) last.items.push(it);
      else out.push({ type: "work", key: it.key, items: [it] });
    } else if (it.kind === "turn") {
      const work = out.findLast((b) => b.type === "work" || b.type === "user");
      if (work?.type === "work") work.ms = it.ms;
      for (const b of out) b.closed = true;
    } else out.push({ type: it.kind, key: it.key, items: [it] });
  }
  const tail = out.at(-1);
  if (t.busy && tail?.type === "work") tail.live = true;
  return out;
}
function blockHtml(b: Block) {
  const it = b.items[0]!;
  if (b.type === "mail") return `<article class="m mail-card"><b>${esc(it.title)}</b><div class="md selectable">${markdown(it.text)}</div><button class="btn btn--plain" data-act="openMail" data-id="${esc(it.mailId)}">View in ${it.team ? "Team" : "Inbox"}</button></article>`;
  if (b.type === "user") return userHtml(it);
  if (b.type === "work") return workHtml(b.items, b.live, b.ms);
  if (b.type === "text") return replyHtml(it);
  return b.type === "error" ? errorHtml(it) : noteHtml(it);
}
const keepHtml = (id: string, a: Ask, keep: string, label: string) =>
  a.keep?.includes(keep) ? `<button type="button" class="btn btn--pill" data-act="permit" data-id="${id}" data-ask="${esc(a.id)}" data-allow="1" data-keep="${keep}">${label}</button>` : "";
const askHtml = (id: string, a: Ask) =>
  `<div class="q-card card q-card--perm" data-key="ask-${esc(a.id)}">${avatar(agent(id), "avatar--md")}<div class="q-body"><div class="q-head"><b>${esc(agent(id)?.name)} wants to use ${esc(toolName(a.tool))}</b></div>${a.detail || a.label ? `<pre class="q-cmd selectable">${esc(a.detail || a.label)}</pre>` : ""}<div class="q-actions"><button type="button" class="btn btn--pill btn--primary" data-act="permit" data-id="${id}" data-ask="${esc(a.id)}" data-allow="1">Allow once</button>${keepHtml(id, a, "session", "Allow for this chat")}${keepHtml(id, a, "always", "Always allow")}<button type="button" class="btn btn--pill" data-act="permit" data-id="${id}" data-ask="${esc(a.id)}">Don’t allow</button></div></div></div>`;

function scrollsItself(from: Element, host: Element, by: number) {
  for (let el: Element | null = from; el && el !== host; el = el.parentElement) {
    const room = by < 0 ? el.scrollTop : el.scrollHeight - el.clientHeight - el.scrollTop;
    if (room > 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return true;
  }
  return false;
}

export class Convo {
  declare host: ConvoHost;
  declare agentId: string;
  declare empty: (() => string) | undefined;
  declare compact: boolean;
  declare shown: number;
  declare nodes: Map<string, Slot>;
  declare html: Map<string, string>;
  declare dirty: Set<string>;
  declare inner: HTMLElement;
  declare notice: HTMLElement;
  declare resized: ResizeObserver;
  declare pinned: boolean;
  declare onScroll?: (left: number) => unknown;
  declare waking?: ReturnType<typeof setTimeout>;
  declare resting?: ReturnType<typeof setTimeout>;
  declare wasBusy?: boolean;
  declare t?: Transcript;
  declare thread?: Thread;
  declare all?: boolean;
  declare opened?: boolean;
  declare frame?: number;
  declare more?: HTMLElement;
  declare foot?: HTMLElement & { was?: string };
  constructor(host: ConvoHost, { agentId, empty, compact = false }: ConvoOptions) {
    this.host = host;
    this.agentId = agentId;
    this.empty = empty;
    this.compact = compact;
    this.shown = compact ? 30 : BLOCKS_SHOWN;
    this.nodes = new Map();
    this.html = new Map();
    this.dirty = new Set();
    this.inner = element('<div class="convo-inner" role="region" aria-label="Conversation"></div>');
    this.notice = element('<div class="convo-notice" role="status"></div>');
    host.replaceChildren(this.inner, this.notice);
    this.resized = new ResizeObserver(() => this.pinned && this.toEnd());
    this.resized.observe(this.inner);
    this.resized.observe(host);
    this.pinned = true;
    host.addEventListener("scroll", () => this.scrolled(), { passive: true });
    host.addEventListener("pointerdown", this.wake);
    document.addEventListener("keydown", this.keyed, true);
    this.rest();
  }
  wake = () => {
    clearTimeout(this.waking);
    clearTimeout(this.resting);
    this.host.removeEventListener("wheel", this.pull);
    this.host.classList.remove("still");
    if (this.pinned) this.resting = setTimeout(this.rest, REST_MS);
  };
  pull = (e: WheelEvent) => {
    if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY) || scrollsItself(e.target as Element, this.host, e.deltaY)) return;
    e.preventDefault();
    const dy = normalizeDelta(e.deltaY, e.deltaMode, this.host.clientHeight);
    if (!reducedMotion() && isSteppedWheel(e)) glideBy(this.host, 0, dy);
    else {
      cancelGlidesFrom(this.host);
      this.host.scrollTop += dy;
    }
    clearTimeout(this.waking);
    this.waking = setTimeout(this.wake, GESTURE_MS);
  };
  keyed = (e: KeyboardEvent) => {
    if (SCROLL_KEYS.has(e.key) && !(e.target as Element).closest("input, textarea, .xterm")) this.wake();
  };
  rest = () => {
    if (!this.pinned || this.host.classList.contains("still")) return;
    this.host.classList.add("still");
    this.host.addEventListener("wheel", this.pull, { passive: false });
  };
  scrolled() {
    const left = this.host.scrollHeight - this.host.scrollTop - this.host.clientHeight;
    this.pinned = left < PINNED_PX;
    clearTimeout(this.resting);
    if (this.pinned) this.resting = setTimeout(this.rest, REST_MS);
    this.onScroll?.(left);
  }
  toEnd(smooth = false) {
    this.pinned = true;
    const calm = !smooth || reducedMotion();
    this.rest();
    this.host.scrollTo({ top: this.host.scrollHeight, behavior: calm ? "auto" : "smooth" });
  }
  show(transcript: Transcript, chat?: ChatRecord) {
    this.shown = this.compact ? 30 : BLOCKS_SHOWN;
    this.thread = chat && new Thread(chat, cursor => call<Part>("earlierChat", { id: this.agentId, chat: cursor }));
    this.notice.textContent = "";
    this.wasBusy = transcript.busy;
    this.t = transcript;
    this.nodes.clear();
    this.html.clear();
    this.inner.replaceChildren();
    this.all = true;
    this.pinned = true;
    this.opened = false;
    this.draw();
    this.toEnd();
    this.opened = true;
  }
  changed(items: Item[] | null | undefined) {
    if (!items) this.all = true;
    else for (const it of items) this.dirty.add(it.key);
    this.frame ||= requestAnimationFrame(() => this.draw());
  }
  draw() {
    cancelAnimationFrame(this.frame!);
    this.frame = 0;
    if (!this.t) return;
    if (this.wasBusy !== this.t.busy) {
      this.wasBusy = this.t.busy;
      this.notice.textContent = this.wasBusy ? "Working" : "Turn ended";
    }
    const blocks = this.blocks(),
      hidden = Math.max(0, blocks.length - this.shown),
      wanted = blocks.slice(hidden),
      keys = new Set(wanted.map((b) => b.key));
    for (const [key, node] of this.nodes)
      if (!keys.has(key)) {
        node.remove();
        this.nodes.delete(key);
        this.html.delete(key);
      }
    let before = this.edge(hidden);
    for (const b of wanted) {
      const node = this.block(b, this.opened! && b === wanted.at(-1));
      const next = before ? before.nextSibling : this.inner.firstChild;
      if (node !== next) this.inner.insertBefore(node, next);
      before = node;
    }
    this.tail(before);
    this.all = false;
    this.dirty.clear();
  }
  block(b: Block, fresh: boolean): Slot {
    const known = this.nodes.get(b.key);
    const stale = !known || this.all || b.live || known.live || b.items.some((it) => this.dirty.has(it.key)) || known.ms !== b.ms;
    if (!stale) return known;
    const node = known || document.createElement("div") as Slot;
    const streaming = b.type === "text" && b.items[0]!.streaming;
    if (streaming) this.grow(node, b.items[0]!);
    else node.flow = undefined;
    const html = streaming ? "" : blockHtml(b);
    if (!streaming && this.html.get(b.key) !== html) {
      patchChildren(node, parse(html));
      this.html.set(b.key, html);
    }
    if (!known) {
      node.className = fresh ? "m-slot fresh" : "m-slot";
      node.dataset.block = b.key;
      this.nodes.set(b.key, node);
    }
    node.live = b.live;
    node.ms = b.ms;
    return node;
  }
  grow(node: Slot, it: Item) {
    const text = stripReminders(it.text);
    if (!node.flow || !text.startsWith(node.flow.settled) || (node.flow.kept && text.includes("\r"))) {
      patchChildren(node, parse(replyHtml({ ...it, text: "" })));
      this.html.delete(it.key);
      node.flow = { settled: "", kept: 0 };
    }
    const { flow } = node,
      host = node.querySelector(".md")!,
      { settled, rest, next } = growing(text, flow.settled.length);
    patchChildren(host, parse(settled + rest), host.childNodes[flow.kept] ?? null);
    if (!settled) return;
    flow.kept += parse(settled).childNodes.length;
    flow.settled = text.slice(0, next);
  }
  blocks() {
    const live = group(this.t!);
    const older = this.thread?.older;
    if (!older?.length) return live;
    return [...older.map(it => ({ type: it.kind, key: it.key, items: [it] })), ...live];
  }
  reveal(key: string) {
    const blocks = this.blocks();
    const index = blocks.findIndex(b => b.key === key);
    if (index < 0) return;
    this.shown = Math.max(this.shown, blocks.length - index + 6);
    this.pinned = false;
    this.draw();
    const node = this.nodes.get(key);
    node?.scrollIntoView({ block: "center" });
    if (node && !reducedMotion()) node.animate([{ background: "var(--fill-2)" }, { background: "transparent" }], 1400);
  }
  edge(hidden: number) {
    this.more ??= element('<button type="button" class="btn btn--pill convo-more" data-act="showEarlier">Show earlier messages</button>');
    if (!hidden && !this.thread?.previous) {
      this.more.remove();
      return null;
    }
    if (!this.more.isConnected) this.inner.prepend(this.more);
    return this.more;
  }
  async earlier() {
    const thread = this.thread;
    if (thread?.previous && this.blocks().length <= this.shown) {
      await thread.earlier();
      if (thread !== this.thread) return;
    }
    const from = this.host.scrollHeight - this.host.scrollTop;
    this.shown += MORE;
    this.pinned = false;
    this.draw();
    this.host.scrollTop = this.host.scrollHeight - from;
  }
  tail(before: ChildNode | null) {
    const { t, agentId } = this as this & { t: Transcript };
    const last = t.items.at(-1);
    const quiet = t.busy && !t.asks.length && !(last && WORK.has(last.kind)) && !(last?.kind === "text" && last.streaming);
    const html =
      (!t.items.length && !t.busy ? this.empty!() : "") +
      t.asks.map((a) => askHtml(agentId, a)).join("") +
      (quiet ? `<div class="m m-live">${spinner()}${shimmer(t.status || "Thinking")}</div>` : "");
    this.foot ??= element('<div class="convo-foot"></div>');
    if (this.foot.was !== html) {
      patchChildren(this.foot, parse(html));
      this.foot.was = html;
    }
    const next = before ? before.nextSibling : this.inner.firstChild;
    if (this.foot !== next) this.inner.insertBefore(this.foot, next);
  }
  text(key: string) {
    return stripReminders((this.t!.items.find(it => it.key === key) ?? this.thread?.older.find(it => it.key === key))?.text);
  }
  close() {
    this.thread = undefined;
    this.wake();
    clearTimeout(this.resting);
    this.host.removeEventListener("pointerdown", this.wake);
    document.removeEventListener("keydown", this.keyed, true);
    cancelAnimationFrame(this.frame!);
    this.resized.disconnect();
    this.host.replaceChildren();
  }
}
export const convoAt = (node: Element) => (node.closest(".convo, .tile-body") as ConvoHost | null)?.convo;
export const emptyState = (a: Agent | null | undefined, extra = "") =>
  a
    ? `<div class="empty">${avatar(a, "avatar--xl", { still: true })}<h3>${esc(a.name)}</h3><p>${esc([a.role, modelSummary(a)].filter(Boolean).join(" · "))}</p>${extra}</div>`
    : "";
export const create = () => Transcript.create();
export const apply = (t: Transcript, kind: string, value: unknown, at?: number) => Transcript.apply(t, kind, value, at);
export const restore = (saved: Partial<Transcript>) => Transcript.create(saved);
