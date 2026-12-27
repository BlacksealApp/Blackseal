import { $, esc, icon } from "../dom.js";
import { act, go } from "../app.js";
import { avatar, stateWord } from "../avatar.js";
import { baseName, dots } from "../format.js";
import { kbd } from "../keys.js";
import { attempt, closeLayers, confirm, menu, popover, sheet, toast } from "../overlay.js";
import { agents, agent, call, desk, on } from "../store.js";
import { renderDiff } from "../convo.js";
import { attach } from "./compose.js";
import { assignTask, newAgent } from "./agents.js";
import { short } from "./folders.js";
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
  folder?: string;
  branch: string;
  branches?: string[];
  ahead?: number | null;
  behind?: number | null;
  hasRemote?: boolean;
  base: string | null;
  worktree: boolean;
  gh: boolean;
  files: ReviewFile[];
  patch: string;
  cut: boolean;
}
const lastReview = new Map<string, Review>();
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
function syncStatus(review: Review) {
  if (!review.hasRemote) return "Local only — no GitHub remote connected yet";
  if (review.ahead == null) return `Branch “${review.branch}” hasn't been pushed yet`;
  const ahead = review.ahead || 0;
  const behind = review.behind || 0;
  if (ahead && behind) return `${ahead} to push · ${behind} behind remote`;
  if (ahead) return `${ahead} saved commit${ahead === 1 ? "" : "s"} ready to push`;
  if (behind) return `${behind} update${behind === 1 ? "" : "s"} available on remote`;
  return "Up to date with remote";
}
function reviewHtml(id: string, review: Review) {
  const a = agent(id);
  const folderPath = review.folder || a?.folder.path || "";
  const folderTitle = folderPath ? baseName(folderPath) : "Project";
  const fileCount = review.files.length;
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
        <button type="button" class="btn btn--pill rv-mini" data-act="rvComment" data-id="${esc(id)}" data-file="${esc(f.file)}">Ask</button>
        <button type="button" class="btn btn--pill rv-mini" data-act="rvRevert" data-id="${esc(id)}" data-file="${esc(f.file)}" data-fresh="${f.fresh ? "1" : ""}">Undo</button>
      </div>`;
    })
    .join("");
  const diffs = review.files
    .map((f, index) => {
      const chunk = sections.get(f.file) || "";
      const body = f.fresh
        ? `<p class="rv-note">Brand-new file (not saved to Git yet).</p>`
        : f.binary
          ? `<p class="rv-note">Binary file (preview unavailable).</p>`
          : chunk
            ? renderDiff(chunk, { id, file: f.file })
            : "";
      return `<section class="rv-sec" id="rv-${index}"><div class="rv-sec-head"><span>${esc(f.file)}</span></div>${body}</section>`;
    })
    .join("");
  const copyNotice = review.worktree
    ? `<div class="rv-banner">
        <div>
          <b>Separate copy</b>
          <span>This agent is editing a copy on <code>${esc(review.branch)}</code>. Your main folder isn't touched until you merge into <code>${esc(review.base || "main")}</code>.</span>
        </div>
        <button type="button" class="btn btn--pill" data-act="rvLeaveCopy" data-id="${esc(id)}">Stop using copy</button>
      </div>`
    : "";
  const canPush = !!review.hasRemote;
  const pushBtn = canPush
    ? `<button type="button" class="btn btn--pill" data-act="rvPush" data-id="${esc(id)}">${icon("upload")}<span>Push to GitHub</span></button>`
    : "";
  const prBtn = review.gh && canPush
    ? `<button type="button" class="btn btn--pill" data-act="rvOpenPr" data-id="${esc(id)}" data-branch="${esc(review.branch)}" data-base="${esc(review.base || "")}">${icon("git-pull-request")}<span>Open Pull Request…</span></button>`
    : "";
  const mergeBtn = review.worktree
    ? `<button type="button" class="btn btn--pill btn--primary" data-act="mergeCopy" data-id="${esc(id)}">Merge into ${esc(review.base || "main")}…</button>`
    : "";
  return `<div class="sheet-body scroll rv-sheet">
      <div class="rv-head">
        <h2>Changes</h2>
        <button type="button" class="btn btn--pill" data-close>Done</button>
      </div>
      <div class="rv-where">
        <div class="rv-where-row">
          <div class="rv-where-item">
            <span class="rv-kicker">Project folder</span>
            <div class="rv-where-val" title="${esc(folderPath)}">${icon("folder")}<b>${esc(folderTitle)}</b></div>
            ${folderPath ? `<span class="rv-path">${esc(short(folderPath))}</span>` : ""}
          </div>
          <button type="button" class="btn btn--pill" data-act="agentFolder" data-id="${esc(id)}">Change folder…</button>
        </div>
        <div class="rv-where-row">
          <div class="rv-where-item">
            <span class="rv-kicker">Branch</span>
            <button type="button" class="popup rv-branch-btn" data-act="rvBranchMenu" data-id="${esc(id)}" aria-haspopup="menu">
              ${icon("git-branch")}<span>${esc(review.branch)}</span>${icon("chevrons-up-down")}
            </button>
          </div>
          <span class="rv-sync">${esc(syncStatus(review))}</span>
        </div>
      </div>
      ${copyNotice}
      <div class="rv-step">
        <div class="rv-step-head">
          <h3>1. Review changes</h3>
          <span class="rv-step-meta">${fileCount ? `${fileCount} file${fileCount === 1 ? "" : "s"} changed` : "All caught up"} ${totalAdd || totalDel ? `<span class="diff-stat">${totalAdd ? `<i class="diff-plus">+${totalAdd}</i>` : ""}${totalDel ? `<i class="diff-minus">−${totalDel}</i>` : ""}</span>` : ""}</span>
        </div>
        ${fileCount ? `<p class="rv-hint">Click any line number below to leave feedback for the agent, or use <b>Undo</b> to discard a file's changes.</p><div class="rv-files">${files}</div>${diffs}` : `<p class="rv-empty">No unsaved changes in <b>${esc(folderTitle)}</b> on branch <b>${esc(review.branch)}</b>.</p>`}
        ${review.cut ? `<p class="rv-note">Diff preview was trimmed because the changes are large.</p>` : ""}
      </div>
    </div>
    <div class="sheet-foot rv-foot">
      <div class="rv-step">
        <div class="rv-step-head">
          <h3>2. Save changes to ${esc(review.branch)}</h3>
          <span class="rv-step-meta">${fileCount ? `${fileCount} file${fileCount === 1 ? "" : "s"} will be saved` : "Nothing to save"}</span>
        </div>
        <form class="rv-commit" data-form="rvCommit" data-id="${esc(id)}">
          <input class="field" name="message" placeholder="${fileCount ? "Short summary of what changed" : "No changes to commit right now"}" aria-label="Commit message" autocomplete="off"${fileCount ? "" : " disabled"}>
          <button type="submit" class="btn btn--pill btn--primary"${fileCount ? "" : " disabled"}>Save commit</button>
        </form>
      </div>
      <div class="rv-step">
        <div class="rv-step-head">
          <h3>3. Share or merge</h3>
          <span class="rv-step-meta">${esc(review.worktree ? "Bring this copy into your main branch" : review.hasRemote ? "Upload saved commits to GitHub" : "Connect a GitHub remote to push")}</span>
        </div>
        <div class="rv-actions">
          ${mergeBtn}${pushBtn}${prBtn}
          ${!review.gh && canPush ? `<span class="rv-hint">Install GitHub CLI (<code>gh</code>) to open pull requests from here.</span>` : ""}
        </div>
      </div>
    </div>`;
}
async function openChanges(id: string) {
  const review = await call<Review | null>("changes", { id });
  if (!review) return toast("No Git project found in this agent's folder. Click the folder name to pick one.");
  lastReview.set(id, review);
  sheet(reviewHtml(id, review));
}
async function changes(t: HTMLElement) {
  await openChanges(t.dataset.id!);
}
function rvBranchMenu(t: HTMLElement) {
  const id = t.dataset.id!;
  const review = lastReview.get(id);
  const branches = review?.branches || (review?.branch ? [review.branch] : []);
  menu(t, [
    ...branches.map((branch) => ({
      label: branch,
      check: branch === review?.branch,
      run: async () => {
        if (branch === review?.branch) return;
        await call("switchBranch", { id, branch, create: false });
        toast(`Switched to ${branch}`, { icon: "git-branch" });
        await openChanges(id);
      },
    })),
    "-",
    {
      label: "New branch…",
      icon: "plus",
      run: () => {
        const p = popover(
          t,
          `<form class="field rv-line-form" data-form="rvNewBranch" data-id="${esc(id)}"><input name="branch" placeholder="new-branch-name" aria-label="New branch name" autocomplete="off"></form>`,
          "start",
          "pop-name",
        );
        p?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
      },
    },
  ], "start");
}
async function rvNewBranch(t: HTMLElement) {
  const id = t.dataset.id!;
  const branch = String(new FormData(t as HTMLFormElement).get("branch") || "").trim();
  if (!branch) return closeLayers();
  await call("switchBranch", { id, branch, create: true });
  closeLayers();
  toast(`Created and switched to ${branch}`, { icon: "git-branch" });
  await openChanges(id);
}
async function rvLeaveCopy(t: HTMLElement) {
  const id = t.dataset.id!;
  const a = agent(id);
  const branch = lastReview.get(id)?.branch || a?.worktree?.branch || "";
  confirm({
    title: "Switch back to your main folder?",
    text: `${a?.name || "This agent"} will stop using the separate copy. Any work already saved stays safe on branch ${branch || "for this copy"}.`,
    actions: [
      {
        label: "Switch Back",
        style: "btn--primary",
        run: async () => {
          await call("worktreeOff", { id });
          toast("Switched back to main folder", { icon: "folder" });
          await openChanges(id);
        },
      },
      { label: "Cancel" },
    ],
  });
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
    title: `Undo changes to ${file}?`,
    text: fresh ? "This deletes the new file." : "Unsaved changes to this file will be discarded.",
    actions: [
      {
        label: "Undo changes",
        style: "btn--danger",
        run: async () => {
          await call("revertFile", { id, file, fresh });
          toast(`Undid changes to ${file}`, { icon: "rotate-ccw" });
          await openChanges(id);
        },
      },
      { label: "Cancel" },
    ],
  });
}
async function rvCommit(t: HTMLElement) {
  const id = t.dataset.id!;
  const form = new FormData(t as HTMLFormElement);
  const message = String(form.get("message") || "").trim();
  if (!message) return toast("Write a short summary of what changed first.");
  const res = await call<{ commit: string }>("gitCommit", { id, message });
  toast(`Saved commit ${res.commit}`, { icon: "check" });
  await openChanges(id);
}
async function rvPush(t: HTMLElement) {
  const id = t.dataset.id!;
  const res = await call<{ branch: string }>("gitPush", { id });
  toast(`Pushed ${res.branch} to GitHub`, { icon: "upload" });
  await openChanges(id);
}
function rvOpenPr(t: HTMLElement) {
  const id = t.dataset.id!;
  const branch = t.dataset.branch || "";
  const base = t.dataset.base || "";
  sheet(`<form class="sheet-body rv-pr" data-form="rvCreatePr" data-id="${esc(id)}">
      <h2>Open a Pull Request</h2>
      <p class="rv-note">Uploads <b>${esc(branch)}</b> to GitHub${base ? ` and asks to merge it into <b>${esc(base)}</b>` : ""}. Remember to save a commit first if you have unsaved changes.</p>
      <label class="field"><input name="title" placeholder="Short title for your change" aria-label="Pull request title" required autocomplete="off"></label>
      <textarea class="rv-pr-body" name="body" rows="4" placeholder="What changed and why? (optional)" aria-label="Pull request body"></textarea>
      <div class="sheet-foot"><button type="button" class="btn btn--pill" data-close>Cancel</button><button type="submit" class="btn btn--pill btn--primary">Push &amp; create PR</button></div>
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
act({ palette, "key:commands": palette, changes, rvBranchMenu, rvNewBranch, rvLeaveCopy, rvComment, rvLineComment, rvLineSend, rvRevert, rvCommit, rvPush, rvOpenPr, rvCreatePr });
