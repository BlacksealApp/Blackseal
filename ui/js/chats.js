import { Convo, apply, restore } from "./convo.js";
import { attempt } from "./overlay.js";
import { agent, call, desk, emit, on, rememberDrafts, ui } from "./store.js";

const known = new Map();
const views = new Map();
const opening = new Map();
const sent = new Map();

export const chatOf = (id) => known.get(id) || null;
export const draftOf = (id) => (ui.drafts[id] ||= { text: "", chips: [] });
export const hasDraft = (id) => !!(draftOf(id).text.trim() || draftOf(id).chips.length);

function take(opened) {
  const chat = { ...opened, t: restore(opened.transcript) };
  known.set(opened.agent, chat);
  for (const v of views.get(opened.agent) || []) v.show(chat.t);
  emit("change", { chat: opened.agent });
  return chat;
}
export function openChat(id, chatId) {
  const key = id + ":" + (chatId || "");
  if (opening.has(key)) return opening.get(key);
  const started = call("openChat", { id, chat: chatId })
    .then(take)
    .finally(() => opening.delete(key));
  opening.set(key, started);
  return started;
}
export const newChat = async (id) => take(await call("newChat", { id }));

export function mount(host, id, options) {
  const view = new Convo(host, { agentId: id, ...options });
  host.convo = view;
  if (!views.has(id)) views.set(id, new Set());
  views.get(id).add(view);
  const chat = known.get(id);
  if (chat) view.show(chat.t);
  else if (agent(id)?.chatty) attempt(() => openChat(id));
  return () => {
    views.get(id)?.delete(view);
    view.close();
    delete host.convo;
  };
}

const ROWS = new Set(["todos", "start", "done", "ask", "asked", "usage"]);
on("chat", ({ agent: id, chat: chatId, seq, at, kind, value }) => {
  const chat = known.get(id);
  if (!chat) return;
  if (chat.chat.id !== chatId) {
    if (kind === "start" || kind === "user") attempt(() => openChat(id));
    return;
  }
  if (seq <= chat.seq) return;
  if (seq !== chat.seq + 1) return void attempt(() => openChat(id, chatId));
  chat.seq = seq;
  const items = apply(chat.t, kind, value, at);
  for (const v of views.get(id) || []) v.changed(items);
  if (ROWS.has(kind)) emit("change", { chat: id });
});
on("ready", () => {
  for (const [id, chat] of [...known])
    if (views.get(id)?.size) openChat(id, chat.chat.id).catch(() => {});
    else known.delete(id);
});
on("change", (patch) => {
  if (!patch?.agents) return;
  const left = new Set(desk.agents.map((a) => a.id));
  for (const id of known.keys()) if (!left.has(id)) known.delete(id);
});
on("draft", ({ agent: id, text, client }) => {
  const draft = draftOf(id),
    before = sent.get(client) || { text, chips: [] };
  draft.text = [before.text, draft.text].filter((x) => x.trim()).join("\n\n");
  draft.chips = [...before.chips, ...draft.chips];
  rememberDrafts();
  emit("fields", id);
});

const quoted = (text) => text.split("\n").map((l) => "> " + l).join("\n");
export function compose({ text, chips }) {
  const quotes = chips.filter((c) => c.kind === "quote").map((c) => quoted(c.text)),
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
export async function send(id) {
  const draft = draftOf(id);
  if (!hasDraft(id)) return;
  const client = crypto.randomUUID(),
    before = { text: draft.text, chips: draft.chips };
  sent.set(client, before);
  if (sent.size > 30) sent.delete(sent.keys().next().value);
  ui.drafts[id] = { text: "", chips: [] };
  rememberDrafts();
  emit("fields", id);
  for (const v of views.get(id) || []) v.toEnd();
  try {
    const { chat } = await call("send", { id, chat: known.get(id)?.chat.id, client, fast: !!ui.fast[id], ...compose(before) });
    if (chat && chat !== known.get(id)?.chat.id) await openChat(id, chat);
  } catch (e) {
    emit("draft", { agent: id, client, text: before.text });
    throw e;
  }
}
export const toBottom = (id) => views.get(id)?.forEach((v) => v.toEnd(true));
export async function setPlan(id, on) {
  await call("plan", { id, on });
  const chat = known.get(id);
  if (chat) chat.plan = on;
  emit("change", { chat: id });
}
