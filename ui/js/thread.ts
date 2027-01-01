import type { ChatRecord } from "./model.js";
import type { Item } from "./transcript.js";

export interface Part {
  id: string;
  previous?: string | null;
  items: Item[];
}

export function heads(chats: ChatRecord[]) {
  const parents = new Set(chats.map(c => c.previous));
  const byId = new Map(chats.map(c => [c.id, c]));
  return chats.filter(c => !parents.has(c.id)).map(chat => {
    const ids = new Set([chat.id]);
    let prior = chat.previous;
    while (prior && byId.has(prior) && !ids.has(prior)) {
      ids.add(prior);
      prior = byId.get(prior)?.previous;
    }
    return { chat, ids };
  });
}

export class Thread {
  older: Item[] = [];
  private seen = new Set<string>();
  private cursor: string;
  private pending?: Promise<void>;
  private load: (cursor: string) => Promise<Part>;
  previous?: string | null;

  constructor(chat: ChatRecord, load: (cursor: string) => Promise<Part>) {
    this.cursor = chat.id;
    this.previous = chat.previous;
    this.seen.add(chat.id);
    this.load = load;
  }

  earlier() {
    if (this.pending) return this.pending;
    const prior = this.previous;
    if (!prior || this.seen.has(prior)) return Promise.resolve();
    this.pending = this.load(this.cursor).then(part => {
      if (part.id !== prior) throw Error("This conversation changed. Reopen it to load earlier messages.");
      const items = part.items.map(item => ({ ...item, key: part.id + ":" + item.key, streaming: false, pending: false }));
      const divider = { kind: "note", key: "handoff:" + part.id, at: 0, text: items.length ? "Conversation continued after handoff" : "Earlier messages unavailable" };
      this.older = [...items, divider, ...this.older];
      this.seen.add(part.id);
      this.cursor = part.id;
      this.previous = part.previous && !this.seen.has(part.previous) ? part.previous : null;
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }
}

export function findMessages(items: Item[], query: string) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return items.flatMap(item => {
    if (item.kind !== "text" && item.kind !== "user" && item.kind !== "mail") return [];
    const text = (item.text ?? "").replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g, "").replace(/\s+/g, " ");
    const lower = text.toLowerCase();
    if (!words.every(word => lower.includes(word))) return [];
    const start = Math.max(0, lower.indexOf(words[0]!) - 48);
    const snippet = (start ? "…" : "") + text.slice(start, start + 170) + (text.length > start + 170 ? "…" : "");
    return [{ key: item.key, snippet, at: item.at }];
  }).reverse();
}
