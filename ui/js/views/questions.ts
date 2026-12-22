import type { Mail } from "../model.js";
import { $, esc, icon } from "../dom.js";
import { act, draw, go } from "../app.js";
import { avatar } from "../avatar.js";
import { ago } from "../format.js";
import { markdown } from "../markdown.js";
import { menu, toast } from "../overlay.js";
import { agent, call, desk, ui } from "../store.js";

const LONG = 34;
const button = (q: Mail, option: string, i: number) =>
  `<button class="btn btn--pill${i === 0 ? " btn--primary" : ""}" data-act="answer" data-id="${esc(q.id)}" data-option="${esc(option)}"${option.length > LONG ? ` title="${esc(option)}"` : ""}>${esc(option.length > LONG ? option.slice(0, LONG - 1).trimEnd() + "…" : option)}</button>`;

export function questionCard(q: Mail, { compact = false, full = false } = {}) {
  const a = agent(q.fromId),
    options = q.options || [],
    shown = full ? options : options.slice(0, 2),
    typing = ui.replying[q.id] || !options.length;
  const more = `<button class="ib" data-act="questionMore" data-id="${esc(q.id)}" data-tip="More" aria-label="More" aria-haspopup="menu">${icon("ellipsis")}</button>`;
  return `<div class="q-card card${compact ? " q-card--compact" : ""}" data-key="q-${esc(q.id)}">${avatar(a, compact ? "avatar--sm" : "avatar--md")}<div class="q-body">
    <div class="q-head"><b>${esc(a?.name || q.from)}</b>${q.blocking ? '<span class="q-wait">waiting for you</span>' : ""}<time>${ago(q.at)}</time></div>
    <div class="q-text md selectable">${markdown(q.body)}</div>
    <div class="q-actions">${shown.map((o, i) => button(q, o, i)).join("")}${more}</div>
    ${typing ? `<form class="q-custom" data-form="answerText" data-id="${esc(q.id)}"><input name="text" autocomplete="off" placeholder="Write your own answer" aria-label="Your answer"><button type="submit" class="btn btn--pill btn--primary">Send</button></form>` : ""}
  </div></div>`;
}
async function answer(id: string, text: string) {
  await call("answer", { id, text });
  delete ui.replying[id];
  toast("Answer sent");
}
const ownAnswer = (id: string) => {
  ui.replying[id] = true;
  draw(() => $(`.q-custom[data-id="${CSS.escape(id)}"] input`)?.focus());
};
act({
  answer: (t) => answer(t.dataset.id!, t.dataset.option!),
  answerText: (form): Promise<void> | void => {
    const text = ((form as HTMLFormElement).elements as unknown as { text: HTMLInputElement }).text.value.trim();
    if (text) return answer(form.dataset.id!, text);
  },
  questionMore: (t) => {
    const q = desk.mail.find((m) => m.id === t.dataset.id);
    if (!q) return;
    const full = t.closest(".split-detail");
    menu(t, [
      ...(full ? [] : (q.options || []).slice(2).map((o) => ({ label: o, run: () => answer(q.id, o) }))),
      !full && q.options?.length! > 2 && "-",
      { icon: "pencil", label: "Write Your Own Answer", run: () => ownAnswer(q.id) },
      { icon: "message-circle", label: "Open Conversation", run: () => go("agent", q.fromId) },
      "-",
      { icon: "archive", label: "Archive", run: () => call("archive", { ids: [q.id] }) },
    ], "end");
  },
});
