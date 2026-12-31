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

function isBroadPath(raw: string) {
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  if (!cleaned || cleaned === "~" || cleaned === "/" || (cleaned.length === 2 && cleaned.endsWith(":"))) return true;
  if (["/users", "/home", "/applications", "/library", "/system", "/var", "/etc", "/opt", "c:/users", "c:/windows", "c:/program files", "c:/program files (x86)"].includes(cleaned)) return true;
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length === 2 && (parts[0] === "users" || parts[0] === "home")) return true;
  if (parts.length === 3 && (parts[0] === "users" || parts[0] === "home") && ["desktop", "documents", "downloads", "pictures", "movies", "music"].includes(parts[2]!)) return true;
  if (parts.length === 3 && parts[0]?.endsWith(":") && parts[1] === "users") return true;
  return parts.length === 4 && !!parts[0]?.endsWith(":") && parts[1] === "users" && ["desktop", "documents", "downloads", "pictures", "videos", "music"].includes(parts[3]!);
}

function accessCard(q: Mail, compact = false) {
  const a = agent(q.fromId),
    val = q.pathHint || "",
    broad = !!val && isBroadPath(val);
  const tip = q.how ? `<p class="ac-how">${icon("info")}<span>${esc(q.how)}</span></p>` : "";
  const warn = `<p class="ac-warn"${broad ? "" : " hidden"} data-ac-warn>${icon("triangle-alert")}<span>This folder is broad. Choose a single project subfolder or grant <b>Read-only</b>.</span></p>`;
  return `<div class="q-card card ac-card${compact ? " q-card--compact" : ""}" data-key="q-${esc(q.id)}">${avatar(a, compact ? "avatar--sm" : "avatar--md")}<div class="q-body">
    <div class="q-head"><b>${esc(a?.name || q.from)}</b><span class="q-wait">needs access</span><time>${ago(q.at)}</time></div>
    <p class="ac-title">Needs access to <b>${esc(q.target || "a folder")}</b></p>
    ${q.body ? `<div class="q-text md selectable">${markdown(q.body)}</div>` : ""}
    ${tip}
    <form class="ac-form" data-form="accessRespond" data-id="${esc(q.id)}">
      <label class="field ac-path"><input name="path" value="${esc(val)}" data-input="acPathCheck" placeholder="Paste folder path here…" aria-label="Folder path" autocomplete="off" spellcheck="false"></label>
      ${warn}
      <div class="q-actions">
        <button type="submit" class="btn btn--pill btn--primary" name="mode" value="read">Allow read-only</button>
        <button type="submit" class="btn btn--pill" name="mode" value="write">Allow read and write</button>
        <button type="button" class="btn btn--pill btn--danger" data-act="denyAccess" data-id="${esc(q.id)}">Deny</button>
      </div>
    </form>
  </div></div>`;
}

export function questionCard(q: Mail, { compact = false, full = false, bare = false } = {}) {
  if (q.kind === "access") return accessCard(q, compact);
  const a = agent(q.fromId),
    options = q.options || [],
    shown = full ? options : options.slice(0, 2),
    typing = ui.replying[q.id] || !options.length;
  const more = `<button class="ib" data-act="questionMore" data-id="${esc(q.id)}" data-tip="More" aria-label="More" aria-haspopup="menu">${icon("ellipsis")}</button>`;
  const head = bare
    ? ""
    : `<div class="q-head"><b>${esc(a?.name || q.from)}</b>${q.blocking ? '<span class="q-wait">waiting for you</span>' : ""}<time>${ago(q.at)}</time></div>`;
  return `<div class="q-card${bare ? " q-card--bare" : " card"}${compact ? " q-card--compact" : ""}" data-key="q-${esc(q.id)}">${bare ? "" : avatar(a, compact ? "avatar--sm" : "avatar--md")}<div class="q-body">
    ${head}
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
  acPathCheck: (field) => {
    const value = (field as HTMLInputElement).value;
    const warn = field.closest(".ac-form")?.querySelector<HTMLElement>("[data-ac-warn]");
    if (warn) warn.hidden = !value.trim() || !isBroadPath(value);
  },
  accessRespond: async (form, event) => {
    const submitter = (event as SubmitEvent).submitter as HTMLButtonElement | null;
    const mode = submitter?.value === "write" ? "write" : "read";
    const input = $<HTMLInputElement>('input[name="path"]', form);
    const path = input?.value.trim() || "";
    if (!path) {
      input?.focus();
      toast("Paste a folder path first.");
      return;
    }
    await call("respondAccess", { id: form.dataset.id, mode, path });
    toast(mode === "read" ? "Allowed (read-only)" : "Allowed (read & write)");
  },
  denyAccess: async (t) => {
    await call("respondAccess", { id: t.dataset.id, mode: "deny", path: "" });
    toast("Access denied");
  },
  questionMore: (t) => {
    const q = desk.mail.find((m) => m.id === t.dataset.id);
    if (!q) return;
    const full = t.closest(".split-detail");
    menu(t, [
      ...(full ? [] : (q.options || []).slice(2).map((o) => ({ label: o, run: () => answer(q.id, o) }))),
      !full && q.options?.length! > 2 && "-",
      { icon: "pencil", label: "Write your own answer", run: () => ownAnswer(q.id) },
      { icon: "message-circle", label: "Open conversation", run: () => go("agent", q.fromId) },
      "-",
      { icon: "archive", label: "Archive", run: () => call("archive", { ids: [q.id] }) },
    ], "end");
  },
});
