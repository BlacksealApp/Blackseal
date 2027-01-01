import type { ChatEvent, ChatRecord, OpenedChat, Views } from "./model.js";
import type { ConvoHost, ConvoOptions } from "./convo.js";
import type { Draft } from "./store.js";
import type { Transcript } from "./transcript.js";

export interface Chat extends OpenedChat {
  chat: ChatRecord;
  t: Transcript;
}
interface Opening {
  chat: string | undefined;
  op: string;
  events: ChatEvent[];
  request?: Promise<Chat | null>;
}
import { Convo, apply, restore } from "./convo.js";
import { attempt } from "./overlay.js";
import { agent, call, desk, emit, on, rememberDrafts, ui } from "./store.js";

const known = new Map<string, Chat>();
const views = new Map<string, Set<Convo>>();
const opening = new Map<string, Opening>();
const sent = new Map<string, Draft & { key?: string }>();

export const chatOf = (id: string) => known.get(id) || null;
export const draftKey = (id: string, chat = chatOf(id)?.chat.id) => chat ? id + ":" + chat : id;
export const draftOf = (id: string, key = draftKey(id)) => (ui.drafts[key] ||= { text: "", chips: [] });
export const hasDraft = (id: string) => !!(draftOf(id).text.trim() || draftOf(id).chips.length);

function take(opened: OpenedChat): Chat {
  const chat = { ...opened, t: restore(opened.transcript) };
  const id = opened.agent;
  const previous = chatOf(id);
  if (previous?.chat.id === chat.chat.id && previous.seq > chat.seq) return previous;
  known.set(id, chat);
  if (ui.drafts[id]) {
    const legacy = ui.drafts[id];
    delete ui.drafts[id];
    const draft = draftOf(id);
    draft.text = [legacy.text, draft.text].filter(Boolean).join("\n\n");
    draft.chips.unshift(...legacy.chips);
  }
  if (previous?.chat.id !== chat.chat.id) emit("fields", id);
  for (const v of views.get(opened.agent) || []) v.show(chat.t, chat.chat);
  emit("change", { chat: opened.agent });
  return chat;
}
function load(id: string, chat: string | undefined, op: "openChat" | "newChat"): Promise<Chat | null> {
  const pending = opening.get(id);
  if (pending && pending.op === op && pending.chat === chat) return pending.request!;
  const next: Opening = { chat, op, events: [] };
  opening.set(id, next);
  const args: { id: string; chat: string | undefined; drafts?: string[] } = { id, chat };
  if (op === "newChat") {
    args.drafts = Object.entries(ui.drafts)
      .filter(([key, d]) => key.startsWith(id + ":") && (d.text || d.chips?.length))
      .map(([key]) => key.slice(id.length + 1));
  }
  next.request = call<OpenedChat>(op, args).then(opened => {
    if (opening.get(id) !== next) return chatOf(id);
    opening.delete(id);
    const result = take(opened);
    for (const event of next.events) if (event.chat === result.chat.id) receive(event);
    return result;
  }).finally(() => {
    if (opening.get(id) === next) opening.delete(id);
  });
  return next.request;
}
export const openChat = (id: string, chat?: string) => load(id, chat, "openChat");
export const newChat = (id: string) => load(id, undefined, "newChat");

export function mount(host: ConvoHost, id: string, options: Omit<ConvoOptions, "agentId">) {
  const view = new Convo(host, { agentId: id, ...options });
  host.convo = view;
  if (!views.has(id)) views.set(id, new Set());
  views.get(id)!.add(view);
  const chat = known.get(id);
  if (chat) view.show(chat.t, chat.chat);
  else if (agent(id)?.chatty) attempt(() => openChat(id));
  return () => {
    const mounted = views.get(id)!;
    mounted.delete(view);
    if (!mounted.size) views.delete(id);
    view.close();
    delete host.convo;
  };
}

const ROWS = new Set(["todos", "start", "done", "ask", "asked", "usage"]);
on("chat", receive);
function receive(event: ChatEvent) {
  const { agent: id, chat: chatId, seq, at, kind, value } = event;
  const pending = opening.get(id);
  if (pending) pending.events.push(event);
  const chat = known.get(id);
  if (!chat || chat.chat.id !== chatId) return;
  if (seq <= chat.seq) return;
  if (seq !== chat.seq + 1) {
    if (!pending) attempt(() => openChat(id, chatId));
    return;
  }
  chat.seq = seq;
  const items = apply(chat.t, kind, value, at);
  for (const v of views.get(id) || []) v.changed(items);
  if (ROWS.has(kind)) emit("change", { chat: id });
}
on("ready", () => {
  opening.clear();
  for (const [id, chat] of [...known])
    if (views.get(id)?.size) openChat(id, chat.chat.id).catch(() => {});
    else known.delete(id);
});
on("change", (patch: Partial<Views> & Record<string, unknown>) => {
  if (!patch?.agents) return;
  const left = new Set(desk.agents.map((a) => a.id));
  for (const id of known.keys()) if (!left.has(id)) known.delete(id);
  for (const id of opening.keys()) if (!left.has(id)) opening.delete(id);
});
on("draft", ({ agent: id, chat, text, client }: { agent: string; chat: string; text: string; client: string }) => {
  const before = sent.get(client) || { text, chips: [] };
  sent.delete(client);
  const key = before.key || draftKey(id, chat);
  const draft = draftOf(id, key);
  draft.text = [before.text, draft.text].filter((x) => x.trim()).join("\n\n");
  draft.chips = [...before.chips, ...draft.chips];
  rememberDrafts();
  if (key === draftKey(id)) emit("fields", id);
});

on("continued", ({ agent: id, from, to }: { agent: string; from: string; to: string }) => {
  const draft = ui.drafts[draftKey(id, from)];
  if (chatOf(id)?.chat.id !== from) return;
  if (draft) {
    ui.drafts[draftKey(id, to)] = draft;
    delete ui.drafts[draftKey(id, from)];
    rememberDrafts();
  }
  attempt(() => openChat(id, to));
});

const quoted = (text: string) => text.split("\n").map((l) => "> " + l).join("\n");
export function compose({ text, chips }: Draft) {
  const quotes = chips.filter((c) => c.kind === "quote").map((c) => quoted(c.text!)),
    pasted = chips.filter((c) => c.kind === "paste").map((c) => c.text),
    notes = chips.filter((c) => c.kind === "note").map((c) => `[[${c.name}]]`),
    files = chips.filter((c) => c.path);
  const shown = [...quotes, text.trim(), ...pasted].filter(Boolean).join("\n\n");
  const extra = [
    notes.length ? "Shared notes to read: " + notes.join(", ") : "",
    files.length ? "Attached files:\n" + files.map((f) => "- " + f.path).join("\n") : "",
  ];
  return {
    shown: shown || " ",
    text: [shown, ...extra].filter(Boolean).join("\n\n"),
    files: [...files, ...chips.filter((c) => c.kind === "note")].map(({ kind, name, path }) => ({ kind, name, path })),
    images: files.filter((f) => f.kind === "image").map((f) => f.path),
  };
}
export async function send(id: string) {
  if (!chatOf(id)) await openChat(id);
  const original = chatOf(id)?.chat.id;
  if (!original || !hasDraft(id)) return;
  const draft = draftOf(id);
  const client = crypto.randomUUID(),
    before = { key: draftKey(id), text: draft.text, chips: draft.chips };
  sent.set(client, before);
  if (sent.size > 30) sent.delete(sent.keys().next().value!);
  delete ui.drafts[before.key];
  rememberDrafts();
  emit("fields", id);
  for (const v of views.get(id) || []) v.toEnd();
  let result: { chat?: string } | undefined;
  try {
    const mode = desk.settings.usagePilot ? ui.taskModes[id] : undefined;
    result = await call<{ chat?: string }>("send", { id, chat: original, client, mode, fast: !!ui.fast[id], ...compose(before) });
    if (mode === ui.taskModes[id]) delete ui.taskModes[id];
  } catch (e) {
    if (sent.has(client)) emit("draft", { agent: id, client, text: before.text });
    throw e;
  }
  if (result!.chat && result!.chat !== original && chatOf(id)?.chat.id === original && !opening.has(id))
    await openChat(id, result!.chat);
}
export async function resume(id: string) {
  if (!chatOf(id)) await openChat(id);
  const chat = chatOf(id)?.chat.id,
    text = "Continue where you left off.";
  if (!chat) return;
  await call("send", { id, chat, client: crypto.randomUUID(), fast: !!ui.fast[id], text, shown: text, files: [], images: [] });
}
export const toBottom = (id: string) => views.get(id)?.forEach((v) => v.toEnd(true));
export async function setPlan(id: string, on: boolean) {
  await call("plan", { id, on });
  const chat = known.get(id);
  if (chat) chat.plan = on;
  emit("change", { chat: id });
}
