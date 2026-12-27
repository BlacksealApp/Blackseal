import { $, esc, icon } from "../dom.js";
import { act, go } from "../app.js";
import { avatar, stateWord } from "../avatar.js";
import { dots } from "../format.js";
import { kbd } from "../keys.js";
import { attempt, closeLayers, confirm, popover, sheet, toast } from "../overlay.js";
import { agents, agent, call, desk, on } from "../store.js";
import { renderDiff } from "../convo.js";
import { attach } from "./compose.js";
import { assignTask, newAgent } from "./agents.js";
import { openMail } from "./inbox.js";
import { newNote } from "./notes.js";
import { SECTIONS, openSettings } from "./settings.js";
import { PLACES } from "./sidebar.js";

interface Target {
  page?: string;
  mail?: string;
  agent?: string;
}
interface Entry {
  label: string;
  sub?: string;
  art: string;
  key?: string;
  run: () => unknown;
}
interface Diff {
  files: { fresh?: boolean; binary?: boolean; added?: number; removed?: number; file: string }[];
  patch: string;
  cut?: boolean;
}

let destination: Target | null | undefined;
function navigate(target: Target) {
  if (!desk.connected) {
    destination = target;
    return;
  }
  if (target.page === "settings") return openSettings();
  if (target.mail && openMail(target.mail)) return;
  if (agent(target.agent)) go("agent", target.agent);
  else toast("This item is no longer available.");
}
on("navigate", navigate);
on("ready", () => {
  if (destination) navigate(destination);
  destination = null;
});

function palette() {
  const panel = sheet(`<div class="sp-field">${icon("search")}<input placeholder="Search agents, pages, settings and actions…" aria-label="Search" role="combobox" aria-expanded="true" aria-controls="results"></div><div class="sp-results scroll" role="listbox" id="results"></div>`,
    { cls: "=spotlight glass", label: "Search", clear: true });
  const input = $<HTMLInputElement>("input", panel)!, results = $(".sp-results", panel)!;
  const pages: [string, string, string, string?][] = [...PLACES, ["activity", "arrow-left-right", "Activity"], ["workspace", "layout-grid", "Workspace", "grid"]];
  const entries: Entry[] = [
    ...agents().map((a) => ({ label: a.name, sub: dots(a.role, a.model, stateWord(a)), art: avatar(a, "avatar--sm"), run: () => go("agent", a.id) })),
    ...pages.map(([id, art, label, key]) => ({ label, art: icon(art), key, run: () => go(id) })),
    { label: "New Agent…", art: icon("user-round-plus"), key: "newAgent", run: newAgent },
    { label: "New Note", art: icon("square-pen"), key: "newNote", run: newNote },
    { label: "Assign a Task…", art: icon("arrow-up-right"), run: () => assignTask() },
    ...SECTIONS.map(([id, label, art]) => ({ label, art: icon(art), sub: "Settings", run: () => openSettings(id) })),
  ];
  let selected: HTMLElement | null | undefined;
  function highlight(button: HTMLElement | null) {
    selected?.classList.remove("hl");
    selected?.setAttribute("aria-selected", "false");
    selected = button;
    if (!selected) return input.removeAttribute("aria-activedescendant");
    selected.classList.add("hl");
    selected.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", selected.id);
    selected.scrollIntoView({ block: "nearest" });
  }
  function search() {
    const query = input.value.trim().toLowerCase();
    results.replaceChildren();
    for (const [i, entry] of entries.entries()) {
      const { label, sub = "", art, key } = entry;
      if (!(label + " " + sub).toLowerCase().includes(query)) continue;
      const button = document.createElement("button");
      button.id = "result-" + i;
      button.role = "option";
      button.tabIndex = -1;
      button.className = "mi";
      button.innerHTML = art + `<span class="t">${esc(label)}</span><span class="sub">${esc(sub)}</span><kbd>${esc(kbd(key!))}</kbd>`;
      button.onclick = () => {
        panel.close();
        attempt(entry.run);
      };
      results.append(button);
    }
    highlight(results.firstElementChild as HTMLElement | null);
    if (!selected) results.innerHTML = '<div class="sp-none">No results</div>';
  }
  input.oninput = search;
  input.onkeydown = (event) => {
    if (!selected || event.isComposing) return;
    if (event.key === "Enter") selected.click();
    else if (event.key === "ArrowDown") highlight((selected.nextElementSibling || results.firstElementChild) as HTMLElement | null);
    else if (event.key === "ArrowUp") highlight((selected.previousElementSibling || results.lastElementChild) as HTMLElement | null);
    else return;
    event.preventDefault();
  };
  search();
  input.focus();
}

interface ReviewFile {
  file: string;
  added: number;
  removed: number;
  binary?: boolean;
  fresh?: boolean;
}
interface Review {
  branch: string;
  base: string | null;
  worktree: boolean;
  gh: boolean;
  files: ReviewFile[];
  patch: string;
  cut: boolean;
}
function splitPatch(patch: string) {
  const sections = new Map<string, string>();
  const parts = patch.split(/^(?=diff --git )/m);
  for (const part of parts) {
    if (!part.trim()) continue;
    const match = part.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    const key = match ? match[2]! : "";
    if (key) sections.set(key, part);
  }
  return sections;
}
function reviewHtml(id: string, review: Review) {
  const totalAdd = review.files.reduce((n, f) => n + f.added, 0);
  const totalDel = review.files.reduce((n, f) => n + f.removed, 0);
  const sections = splitPatch(review.patch);
  const files = review.files
    .map((f, index) => {
      const badge = f.fresh
        ? `<span class="rv-badge">New</span>`
        : f.binary
          ? `<span class="rv-badge">Binary</span>`
          : `<span class="diff-stat">${f.added ? `<i class="diff-plus">+${f.added}</i>` : ""}${f.removed ? `<i class="diff-minus">−${f.removed}</i>` : ""}</span>`;
      return `<div class="rv-file-row">
        <a class="rv-file-link" href="#rv-${index}">${esc(f.file)}</a>
        ${badge}
        <button type="button" class="ib" data-act="rvComment" data-id="${esc(id)}" data-file="${esc(f.file)}" data-tip="Comment to agent" aria-label="Comment on ${esc(f.file)}">${icon("message-square")}</button>
        <button type="button" class="ib" data-act="rvRevert" data-id="${esc(id)}" data-file="${esc(f.file)}" data-fresh="${f.fresh ? "1" : ""}" data-tip="Revert file" aria-label="Revert ${esc(f.file)}">${icon("rotate-ccw")}</button>
      </div>`;
    })
    .join("");
  const diffs = review.files
    .map((f, index) => {
      const chunk = sections.get(f.file) || "";
      const body = f.fresh
        ? `<p class="rv-note">Untracked new file</p>`
        : f.binary
          ? `<p class="rv-note">Binary file</p>`
          : chunk
            ? renderDiff(chunk, { id, file: f.file })
            : "";
      return `<section class="rv-sec" id="rv-${index}"><div class="rv-sec-head"><span>${esc(f.file)}</span></div>${body}</section>`;
    })
    .join("");
  return `<div class="sheet-body scroll rv-sheet">
      <div class="rv-head">
        <h2>Changes</h2>
        <span class="rv-branch">${icon("git-branch")}<span>${esc(review.branch)}</span></span>
        <span class="diff-stat">${totalAdd ? `<i class="diff-plus">+${totalAdd}</i>` : ""}${totalDel ? `<i class="diff-minus">−${totalDel}</i>` : ""}</span>
      </div>
      ${review.files.length ? `<div class="rv-files">${files}</div>${diffs}` : `<p class="rv-empty">No uncommitted changes.</p>`}
      ${review.cut ? `<p class="rv-note">Diff preview truncated.</p>` : ""}
    </div>
    <div class="sheet-foot rv-foot">
      <form class="rv-commit" data-form="rvCommit" data-id="${esc(id)}">
        <input class="field" name="message" placeholder="Commit message" aria-label="Commit message" autocomplete="off">
        <button type="submit" class="btn btn--pill"${review.files.length ? "" : " disabled"}>Commit</button>
      </form>
      <div class="rv-actions">
        ${review.gh ? `<button type="button" class="btn btn--pill" data-act="rvOpenPr" data-id="${esc(id)}" data-branch="${esc(review.branch)}">Push &amp; Open PR…</button>` : ""}
        ${review.worktree ? `<button type="button" class="btn btn--pill btn--primary" data-act="mergeCopy" data-id="${esc(id)}">Merge…</button>` : ""}
        <button type="button" class="btn btn--pill" data-close>Done</button>
      </div>
    </div>`;
}
async function changes(t: HTMLElement) {
  const id = t.dataset.id!;
  const review = await call<Review | null>("changes", { id });
  if (!review) return toast("No Git repository found for this agent.");
  sheet(reviewHtml(id, review));
}
async function rvComment(t: HTMLElement) {
  const id = t.dataset.id!;
  const file = t.dataset.file || "";
  attach(id, [{ kind: "quote", text: `Please review/update ${file}: ` }]);
  closeLayers();
  toast(`Added ${file} to reply`, { icon: "message-circle" });
}
function rvLineComment(t: HTMLElement) {
  const id = t.dataset.id!;
  const file = t.dataset.file || "";
  const line = t.dataset.line || "";
  const p = popover(
    t,
    `<form class="field rv-line-form" data-form="rvLineSend" data-id="${esc(id)}" data-file="${esc(file)}" data-line="${esc(line)}"><input name="note" placeholder="Comment on ${esc(file)}:${esc(line)}" aria-label="Line comment" autocomplete="off"></form>`,
    "start",
    "pop-name",
  );
  if (!p) return;
  $<HTMLInputElement>("input", p)?.focus({ preventScroll: true });
}
function rvLineSend(t: HTMLElement) {
  const note = String(new FormData(t as HTMLFormElement).get("note") || "").trim();
  if (!note) return closeLayers();
  const id = t.dataset.id!;
  const file = t.dataset.file || "";
  const line = t.dataset.line || "";
  attach(id, [{ kind: "quote", text: `${file}:${line} — ${note}` }]);
  closeLayers();
  toast(`Added comment for ${file}:${line}`, { icon: "message-circle" });
}
function rvRevert(t: HTMLElement) {
  const id = t.dataset.id!;
  const file = t.dataset.file || "";
  const fresh = t.dataset.fresh === "1";
  confirm({
    title: `Revert ${file}?`,
    text: fresh ? "This deletes the untracked file." : "Uncommitted changes to this file will be discarded.",
    actions: [
      {
        label: "Revert",
        style: "btn--danger",
        run: async () => {
          await call("revertFile", { id, file, fresh });
          toast(`Reverted ${file}`, { icon: "rotate-ccw" });
          await changes(t);
        },
      },
      { label: "Cancel" },
    ],
  });
}
async function rvCommit(t: HTMLElement) {
  const form = new FormData(t as HTMLFormElement);
  const message = String(form.get("message") || "").trim();
  if (!message) return toast("Enter a commit message.");
  const res = await call<{ commit: string }>("gitCommit", { id: t.dataset.id, message });
  toast(`Committed ${res.commit}`, { icon: "check" });
  await changes(t);
}
function rvOpenPr(t: HTMLElement) {
  const id = t.dataset.id!;
  const branch = t.dataset.branch || "";
  sheet(`<form class="sheet-body rv-pr" data-form="rvCreatePr" data-id="${esc(id)}">
      <h2>Push &amp; Open PR</h2>
      <p class="rv-note">Pushes <b>${esc(branch)}</b> to origin and opens a GitHub pull request with <code>gh</code>.</p>
      <label class="field"><input name="title" placeholder="Pull request title" aria-label="Pull request title" required autocomplete="off"></label>
      <textarea class="rv-pr-body" name="body" rows="4" placeholder="Summary (optional)" aria-label="Pull request body"></textarea>
      <div class="sheet-foot"><button type="button" class="btn btn--pill" data-close>Cancel</button><button type="submit" class="btn btn--pill btn--primary">Create PR</button></div>
    </form>`);
}
async function rvCreatePr(t: HTMLElement) {
  const form = new FormData(t as HTMLFormElement);
  const title = String(form.get("title") || "").trim();
  const body = String(form.get("body") || "").trim();
  if (!title) return toast("Enter a pull request title.");
  const res = await call<{ url: string }>("openPr", { id: t.dataset.id, title, body });
  closeLayers();
  toast(res.url ? `Opened PR: ${res.url}` : "Opened pull request", { icon: "git-pull-request" });
}
act({ palette, "key:commands": palette, changes, rvComment, rvLineComment, rvLineSend, rvRevert, rvCommit, rvOpenPr, rvCreatePr });
