import { $, esc, icon } from "../dom.js";
import { act, go, seg, settle } from "../app.js";
import { avatar, stateWord } from "../avatar.js";
import { ago, baseName, dots } from "../format.js";
import { kbd, symbols } from "../keys.js";
import { attempt, closeLayers, confirm, menu, popover, sheet, toast, type Sheet } from "../overlay.js";
import { agents, agent, call, desk, on, openAgents } from "../store.js";
import { renderDiff } from "../convo.js";
import { modelSummary } from "../models.js";
import { attach } from "./compose.js";
import { assignTask, newAgent } from "./agents.js";
import { short } from "./folders.js";
import { openMail } from "./inbox.js";
import { newNote } from "./notes.js";
import { SECTIONS, openSettings } from "./settings.js";
import { PLACES } from "./sidebar.js";

interface Target {
  page?: string;
  section?: string;
  mail?: string;
  agent?: string;
}
type Group = "Team" | "Go to" | "Actions" | "Settings";
const GROUPS: Group[] = ["Team", "Go to", "Actions", "Settings"];
interface Entry {
  group: Group;
  label: string;
  sub?: string;
  art: string;
  key?: string;
  shortcut?: string;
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
  if (target.page === "settings") return openSettings(target.section || "general");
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
  const open = openAgents();
  const entries: Entry[] = [
    ...agents().map((a) => {
      const slot = open.findIndex((x) => x.id === a.id);
      return {
        group: "Team" as const,
        label: a.name,
        sub: dots(a.role, modelSummary(a), stateWord(a)),
        art: avatar(a, "avatar--sm", { still: true }),
        shortcut: slot >= 0 && slot < 9 ? symbols("Cmd+") + (slot + 1) : undefined,
        run: () => go("agent", a.id),
      };
    }),
    ...pages.map(([id, art, label, key]) => ({ group: "Go to" as const, label, art: icon(art), key, run: () => go(id) })),
    { group: "Actions", label: "New agent", art: icon("user-round-plus"), key: "newAgent", run: newAgent },
    { group: "Actions", label: "New note", art: icon("square-pen"), key: "newNote", run: newNote },
    { group: "Actions", label: "Assign a task", art: icon("arrow-up-right"), run: () => assignTask() },
    ...SECTIONS.map(([id, label, art]) => ({
      group: "Settings" as const,
      label,
      art: icon(art),
      shortcut: id === "general" ? symbols("Cmd+,") : undefined,
      run: () => openSettings(id),
    })),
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
    let index = 0;
    for (const group of GROUPS) {
      const matched = entries.filter((entry) => entry.group === group && (entry.label + " " + (entry.sub || "") + " " + entry.group).toLowerCase().includes(query));
      if (!matched.length) continue;
      const head = document.createElement("div");
      head.className = "sp-sec";
      head.setAttribute("role", "presentation");
      head.textContent = group;
      results.append(head);
      for (const entry of matched) {
        const { label, sub = "", art, key } = entry;
        const button = document.createElement("button");
        button.id = "result-" + index++;
        button.role = "option";
        button.tabIndex = -1;
        button.className = "mi";
        const shortcut = entry.shortcut || (key ? kbd(key) : "");
        button.innerHTML = art + `<span class="t">${esc(label)}</span>${sub ? `<span class="sub">${esc(sub)}</span>` : ""}${shortcut ? `<kbd>${esc(shortcut)}</kbd>` : ""}`;
        button.onclick = () => {
          panel.close();
          attempt(entry.run);
        };
        results.append(button);
      }
    }
    highlight(results.querySelector<HTMLElement>("button.mi"));
    if (!selected) results.innerHTML = '<div class="sp-none">No results</div>';
  }
  input.oninput = search;
  input.onkeydown = (event) => {
    if (!selected || event.isComposing) return;
    if (event.key === "Enter") selected.click();
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const buttons = [...results.querySelectorAll<HTMLElement>("button.mi")];
      const idx = buttons.indexOf(selected);
      const next = event.key === "ArrowDown" ? (idx + 1) % buttons.length : (idx - 1 + buttons.length) % buttons.length;
      highlight(buttons[next] || null);
    } else return;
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
interface CommitInfo {
  hash: string;
  short: string;
  subject: string;
  author: string;
  at: number;
  ahead?: boolean;
}
interface RepoSummary {
  name: string;
  folder?: string;
  path: string;
  branch: string;
  ahead?: number | null;
  behind?: number | null;
  dirty?: number;
}
interface Review {
  folder?: string;
  agentFolder?: string;
  repoRoot?: string;
  repoName?: string | null;
  knownRepos?: RepoSummary[];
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
  commits?: CommitInfo[];
}
interface ReviewState {
  id: string;
  repo: string;
  agentPath: string;
  mode: "changes" | "pr";
  tab: "changes" | "commits";
  sheet: Sheet;
  review: Review;
  fingerprint: string;
  draft: string;
  excluded: Set<string>;
  expanded: Set<string>;
  openCommit: string;
  loadingCommit: string;
  commitDiffs: Map<string, string>;
  timer: number;
  busy: boolean;
  seq: number;
}
let reviewState: ReviewState | null = null;
const REVIEW_REPOS_KEY = "reviewRepos";
interface SavedReviewRepo {
  repo: string;
  agentPath: string;
}
function readReviewRepos(): Record<string, SavedReviewRepo> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = JSON.parse(localStorage.getItem(REVIEW_REPOS_KEY) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}
function rememberReviewRepo(id: string, repo: string) {
  if (typeof localStorage === "undefined") return;
  const all = readReviewRepos();
  if (repo) all[id] = { repo, agentPath: agent(id)?.folder.path || "" };
  else delete all[id];
  try {
    localStorage.setItem(REVIEW_REPOS_KEY, JSON.stringify(all));
  } catch {}
}
function savedReviewRepo(id: string): string {
  const entry = readReviewRepos()[id];
  if (!entry || typeof entry.repo !== "string" || !entry.repo) return "";
  const currentPath = agent(id)?.folder.path || "";
  if (currentPath && entry.agentPath && currentPath !== entry.agentPath) {
    rememberReviewRepo(id, "");
    return "";
  }
  return entry.repo;
}
function folderTitle(path: string, fallback = "Repository") {
  return baseName(path) || fallback;
}
function repoLabel(review: Review) {
  const root = review.repoRoot || review.folder || "";
  return folderTitle(root, review.repoName || "Repository");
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
function syncSelection(state: ReviewState) {
  const present = new Set(state.review.files.map((f) => f.file));
  for (const file of state.excluded) {
    if (!present.has(file)) state.excluded.delete(file);
  }
  for (const file of state.expanded) {
    if (!present.has(file)) state.expanded.delete(file);
  }
}
function checkedFilesOf(review: Review, excluded: Set<string>) {
  return review.files.filter((f) => !excluded.has(f.file)).map((f) => f.file);
}
function syncCounts(ahead?: number | null, behind?: number | null, dirty?: number) {
  const parts: string[] = [];
  if (dirty) parts.push(`${dirty} dirty`);
  if (ahead) parts.push(`↑${ahead}`);
  if (behind) parts.push(`↓${behind}`);
  return parts;
}
function syncLine(review: Review) {
  if (!review.hasRemote) return "Local only";
  if (review.ahead == null) return `Not published yet`;
  const ahead = review.ahead || 0;
  const behind = review.behind || 0;
  if (ahead && behind) return `${ahead} ahead · ${behind} behind`;
  if (ahead) return `${ahead} commit${ahead === 1 ? "" : "s"} ready to push`;
  if (behind) return `${behind} commit${behind === 1 ? "" : "s"} behind remote`;
  return "Up to date";
}
function reviewHtml(state: ReviewState) {
  const { id, review, draft, tab, excluded, expanded, openCommit, loadingCommit, commitDiffs } = state;
  const a = agent(id);
  const rootPath = review.repoRoot || review.folder || a?.folder.path || "";
  const title = repoLabel(review);
  const agentFolder = review.agentFolder || "";
  const cleanRoot = rootPath.replace(/\/+$/, "");
  const isSubfolder =
    !!cleanRoot &&
    !!agentFolder &&
    !review.worktree &&
    agentFolder.replace(/\/+$/, "") !== cleanRoot &&
    agentFolder.startsWith(cleanRoot + "/");
  const subLabel = isSubfolder ? agentFolder.slice(cleanRoot.length + 1) : "";
  const commits = review.commits || [];
  const fileCount = review.files.length;
  const checked = checkedFilesOf(review, excluded);
  const checkedCount = checked.length;
  const allChecked = fileCount > 0 && checkedCount === fileCount;
  const totalAdd = review.files.reduce((n, f) => n + f.added, 0);
  const totalDel = review.files.reduce((n, f) => n + f.removed, 0);
  const ahead = review.ahead || 0;
  const behind = review.behind || 0;
  const canPush = !!review.hasRemote;
  const sections = splitPatch(review.patch);

  const headBadges = [
    fileCount ? `<span class="rv-badge rv-badge--dirty">${fileCount} changed</span>` : "",
    ahead ? `<span class="rv-badge rv-badge--ahead">↑${ahead}</span>` : "",
    behind ? `<span class="rv-badge rv-badge--behind">↓${behind}</span>` : "",
  ].join("");

  const pullBar = behind > 0
    ? `<div class="rv-syncbar">
        <span>${behind} commit${behind === 1 ? "" : "s"} behind remote</span>
        <button type="button" class="btn btn--pill rv-mini" data-act="rvPull" data-id="${esc(id)}">${icon("arrow-down")}<span>Pull</span></button>
      </div>`
    : "";

  const copyNotice = review.worktree
    ? `<div class="rv-banner">
        <span>Separate copy on <code>${esc(review.branch)}</code> · base <code>${esc(review.base || "main")}</code></span>
        <button type="button" class="btn btn--pill rv-mini" data-act="rvLeaveCopy" data-id="${esc(id)}">Leave copy</button>
      </div>`
    : "";

  const subNotice = isSubfolder
    ? `<div class="rv-subnote">Repo root for <code>${esc(subLabel)}/</code></div>`
    : "";

  const tabs = seg(
    "rvTab",
    "rvTab",
    [
      ["changes", `Changes (${fileCount})`],
      ["commits", `Commits (${commits.length})`],
    ],
    tab,
    "rv-seg",
    "Review view",
  );

  let bodyHtml = "";
  if (tab === "changes") {
    if (!fileCount) {
      bodyHtml = `<div class="rv-empty"><b>Working tree clean</b><span>No uncommitted changes in ${esc(title)} on ${esc(review.branch)}.</span></div>`;
    } else {
      const listHeader = `<div class="rv-list-head">
        <label class="rv-selall">
          <input type="checkbox" class="rv-check" data-act="rvToggleAll"${allChecked ? " checked" : ""}>
          <span>${checkedCount === fileCount ? `All ${fileCount}` : `${checkedCount} of ${fileCount}`} selected</span>
        </label>
        ${totalAdd || totalDel ? `<span class="diff-stat">${totalAdd ? `<i class="diff-plus">+${totalAdd}</i>` : ""}${totalDel ? `<i class="diff-minus">−${totalDel}</i>` : ""}</span>` : ""}
      </div>`;
      const rows = review.files
        .map((f) => {
          const isChecked = !excluded.has(f.file);
          const isOpen = expanded.has(f.file);
          const badge = f.fresh
            ? `<span class="rv-badge">New</span>`
            : f.binary
              ? `<span class="rv-badge">Binary</span>`
              : `<span class="diff-stat">${f.added ? `<i class="diff-plus">+${f.added}</i>` : ""}${f.removed ? `<i class="diff-minus">−${f.removed}</i>` : ""}</span>`;
          const chunk = isOpen ? sections.get(f.file) || "" : "";
          const diffBody = isOpen
            ? `<div class="rv-file-diff">${
                f.fresh
                  ? `<p class="rv-note">New untracked file.</p>`
                  : f.binary
                    ? `<p class="rv-note">Binary file.</p>`
                    : chunk
                      ? renderDiff(chunk, { id, file: f.file })
                      : `<p class="rv-note">No diff preview available.</p>`
              }</div>`
            : "";
          return `<div class="rv-file-item">
            <div class="rv-file-row${isOpen ? " open" : ""}">
              <input type="checkbox" class="rv-check" data-act="rvToggleFile" data-file="${esc(f.file)}" aria-label="Select ${esc(f.file)}"${isChecked ? " checked" : ""}>
              <button type="button" class="rv-file-toggle" data-act="rvToggleDiff" data-file="${esc(f.file)}" aria-expanded="${isOpen}">
                ${icon(isOpen ? "chevron-down" : "chevron-right")}
                <span class="rv-file-name">${esc(f.file)}</span>
                ${badge}
              </button>
              <span class="rv-file-acts">
                <button type="button" class="btn btn--pill rv-mini" data-act="rvComment" data-id="${esc(id)}" data-file="${esc(f.file)}">Ask</button>
                <button type="button" class="btn btn--pill rv-mini" data-act="rvRevert" data-id="${esc(id)}" data-file="${esc(f.file)}" data-fresh="${f.fresh ? "1" : ""}">Undo</button>
              </span>
            </div>
            ${diffBody}
          </div>`;
        })
        .join("");
      bodyHtml = `${listHeader}<div class="rv-files">${rows}</div>${review.cut ? `<p class="rv-note">Large diff trimmed for speed.</p>` : ""}`;
    }
  } else if (!commits.length) {
    bodyHtml = `<div class="rv-empty"><b>No commits yet</b><span>Commits on ${esc(review.branch)} will appear here.</span></div>`;
  } else {
    const rows = commits
      .map((c) => {
        const isOpen = openCommit === c.hash;
        const cached = commitDiffs.get(c.hash);
        const diffHtml = isOpen
          ? loadingCommit === c.hash
            ? `<div class="rv-commit-diff"><p class="rv-note">Loading diff…</p></div>`
            : `<div class="rv-commit-diff">${cached ? renderDiff(cached) : `<p class="rv-note">No diff available.</p>`}</div>`
          : "";
        return `<div class="rv-commit-item${isOpen ? " open" : ""}">
          <button type="button" class="rv-commit-row" data-act="rvToggleCommit" data-hash="${esc(c.hash)}" aria-expanded="${isOpen}">
            ${icon(isOpen ? "chevron-down" : "chevron-right")}
            <code class="rv-hash">${esc(c.short)}</code>
            <span class="rv-commit-subj">${esc(c.subject)}</span>
            ${c.ahead ? `<span class="rv-pill">Ready to push</span>` : ""}
            <span class="rv-commit-meta">${esc(dots(c.author, c.at ? ago(c.at * 1000) : ""))}</span>
          </button>
          ${diffHtml}
        </div>`;
      })
      .join("");
    bodyHtml = `<div class="rv-commits">${rows}</div>`;
  }

  const pushPrimary = canPush && ahead > 0 && checkedCount === 0;
  const mergePrimary = review.worktree && checkedCount === 0 && !pushPrimary;
  const commitLabel = checkedCount === 1 ? "Commit 1 file" : checkedCount > 1 ? `Commit ${checkedCount} files` : "Commit";
  const pushLabel = ahead > 0 ? `Push ↑${ahead}` : "Push";
  const pushBtn = canPush
    ? `<button type="button" class="btn btn--pill${pushPrimary ? " btn--primary" : ""}" data-act="rvPush" data-id="${esc(id)}">${icon("upload")}<span>${esc(pushLabel)}</span></button>`
    : "";
  const prBtn = review.gh && canPush
    ? `<button type="button" class="btn btn--pill" data-act="rvOpenPr" data-id="${esc(id)}">${icon("git-pull-request")}<span>Open PR</span></button>`
    : "";
  const mergeBtn = review.worktree
    ? `<button type="button" class="btn btn--pill${mergePrimary ? " btn--primary" : ""}" data-act="mergeCopy" data-id="${esc(id)}">Merge</button>`
    : "";

  const footHtml = tab === "changes" && fileCount > 0
    ? `<div class="sheet-foot rv-foot">
        <form class="rv-commit" data-form="rvCommit" data-id="${esc(id)}">
          <label class="field"><input name="message" value="${esc(draft)}" placeholder="${checkedCount ? "Commit summary" : "Select files to commit"}" aria-label="Commit message" autocomplete="off"${checkedCount ? "" : " disabled"}></label>
          <button type="submit" class="btn btn--pill btn--primary"${checkedCount ? "" : " disabled"}>${esc(commitLabel)}</button>
        </form>
        <div class="rv-actions">${mergeBtn}${pushBtn}${prBtn}</div>
      </div>`
    : `<div class="sheet-foot rv-foot">
        <span class="rv-sync">${esc(syncLine(review))}</span>
        <div class="rv-actions">${mergeBtn}${pushBtn}${prBtn}</div>
      </div>`;

  return `<div class="rv-top">
      <div class="rv-head">
        <div class="rv-title">
          <button type="button" class="popup rv-repo-btn" data-act="rvRepoMenu" data-id="${esc(id)}" aria-haspopup="menu">
            ${icon("folder")}<span>${esc(title)}</span>${icon("chevrons-up-down")}
          </button>
          <button type="button" class="popup rv-branch-btn" data-act="rvBranchMenu" data-id="${esc(id)}" aria-haspopup="menu">
            ${icon("git-branch")}<span>${esc(review.branch)}</span>${icon("chevrons-up-down")}
          </button>
          ${headBadges}
        </div>
        <div class="rv-head-acts">
          <button type="button" class="btn btn--pill rv-mini" data-act="agentFolder" data-id="${esc(id)}">Change folder</button>
          <button type="button" class="ib" data-close aria-label="Close">${icon("x")}</button>
        </div>
      </div>
      ${rootPath ? `<div class="rv-path-row"><span class="rv-path">${esc(short(rootPath))}</span>${subNotice}</div>` : ""}
      ${pullBar}
      ${copyNotice}
      <div class="rv-tabs">${tabs}</div>
    </div>
    <div class="rv-body scroll">${bodyHtml}</div>
    ${footHtml}`;
}
function prHtml(id: string, review: Review) {
  const title = repoLabel(review);
  return `<form class="sheet-body rv-pr" data-form="rvCreatePr" data-id="${esc(id)}">
      <div class="rv-head">
        <h2>Open pull request</h2>
        <button type="button" class="btn btn--pill" data-act="rvBack">Back</button>
      </div>
      <p class="rv-note">Push <b>${esc(review.branch)}</b> in <b>${esc(title)}</b>${review.base ? ` into <b>${esc(review.base)}</b>` : ""}.</p>
      <label class="field"><input name="title" placeholder="Title" aria-label="Pull request title" required autocomplete="off"></label>
      <textarea class="rv-pr-body" name="body" rows="4" placeholder="Description (optional)" aria-label="Pull request body"></textarea>
      <div class="sheet-foot"><button type="button" class="btn btn--pill" data-act="rvBack">Cancel</button><button type="submit" class="btn btn--pill btn--primary">Push &amp; create PR</button></div>
    </form>`;
}
function renderReviewSheet() {
  const state = reviewState;
  if (!state || !state.sheet.isConnected) return;
  syncSelection(state);
  const scroller = $<HTMLElement>(".rv-body", state.sheet);
  const top = scroller?.scrollTop || 0;
  const input = $<HTMLInputElement>(".rv-commit input[name='message']", state.sheet);
  if (input) state.draft = input.value;
  state.sheet.innerHTML =
    state.mode === "pr"
      ? prHtml(state.id, state.review)
      : reviewHtml(state);
  if (state.mode === "changes") {
    const nextScroller = $<HTMLElement>(".rv-body", state.sheet);
    if (nextScroller) nextScroller.scrollTop = top;
    const selectAll = $<HTMLInputElement>(".rv-selall input[type='checkbox']", state.sheet);
    if (selectAll) {
      const total = state.review.files.length;
      const checkedCount = checkedFilesOf(state.review, state.excluded).length;
      selectAll.indeterminate = checkedCount > 0 && checkedCount < total;
    }
    const nextInput = $<HTMLInputElement>(".rv-commit input[name='message']", state.sheet);
    nextInput?.addEventListener("input", () => {
      if (reviewState === state) state.draft = nextInput.value;
    });
    settle(state.sheet);
  }
}
function stopReviewTimer() {
  if (reviewState?.timer) clearInterval(reviewState.timer);
}
async function refreshReview(silent = false) {
  const state = reviewState;
  if (!state || !state.sheet.isConnected) return;
  if (silent && state.busy) return;
  if (state.mode === "pr" && silent) return;
  const mySeq = ++state.seq;
  state.busy = true;
  try {
    const prevKnown = state.review.knownRepos;
    const review = await call<Review | null>("changes", {
      id: state.id,
      ...(silent ? { quick: true } : {}),
      ...(state.repo ? { repo: state.repo } : {}),
    });
    if (!review || reviewState !== state || !state.sheet.isConnected || mySeq !== state.seq) return;
    if (silent && !review.knownRepos && prevKnown) review.knownRepos = prevKnown;
    const next = JSON.stringify(review);
    if (silent && next === state.fingerprint) return;
    const active = document.activeElement;
    if (silent && active && state.sheet.contains(active) && active.matches("input[name='message'], textarea")) {
      state.review = review;
      state.fingerprint = next;
      return;
    }
    state.review = review;
    state.fingerprint = next;
    renderReviewSheet();
  } finally {
    if (reviewState === state && mySeq === state.seq) state.busy = false;
  }
}
async function openChanges(id: string, repo?: string) {
  const fromSaved = repo === undefined;
  let selected = fromSaved ? savedReviewRepo(id) : repo;
  let review: Review | null = null;
  try {
    review = await call<Review | null>("changes", { id, quick: true, ...(selected ? { repo: selected } : {}) });
  } catch (error) {
    if (!fromSaved || !selected) throw error;
    rememberReviewRepo(id, "");
    selected = "";
    review = await call<Review | null>("changes", { id, quick: true });
  }
  if (!review && fromSaved && selected) {
    rememberReviewRepo(id, "");
    selected = "";
    review = await call<Review | null>("changes", { id, quick: true });
  }
  if (!review) return toast("No Git repository found in this agent's folder. Click the folder name to pick one.");
  rememberReviewRepo(id, selected);
  const fingerprint = JSON.stringify(review);
  const nextRoot = review.repoRoot || review.folder || selected;
  if (reviewState?.sheet.isConnected) {
    const prevKnown = reviewState.review.knownRepos;
    const prevRoot = reviewState.review.repoRoot || reviewState.review.folder || reviewState.repo;
    reviewState.id = id;
    reviewState.repo = selected;
    reviewState.mode = "changes";
    if (!review.knownRepos && prevKnown) review.knownRepos = prevKnown;
    reviewState.review = review;
    reviewState.fingerprint = fingerprint;
    if (prevRoot !== nextRoot) {
      reviewState.tab = "changes";
      reviewState.draft = "";
      reviewState.excluded.clear();
      reviewState.expanded.clear();
      reviewState.openCommit = "";
      reviewState.loadingCommit = "";
      reviewState.commitDiffs.clear();
      if (review.files.length === 1) reviewState.expanded.add(review.files[0]!.file);
    }
    renderReviewSheet();
    void refreshReview(false);
    return;
  }
  stopReviewTimer();
  const expanded = new Set<string>();
  if (review.files.length === 1) expanded.add(review.files[0]!.file);
  const timer = window.setInterval(() => {
    void refreshReview(true);
  }, 3000);
  const agentPath = agent(id)?.folder.path || "";
  const s = sheet("", {
    cls: "rv-drawer",
    label: "Changes",
    onClose: () => {
      if (reviewState?.sheet === s) {
        stopReviewTimer();
        reviewState = null;
      }
    },
  });
  reviewState = {
    id,
    repo: selected,
    agentPath,
    mode: "changes",
    tab: "changes",
    sheet: s,
    review,
    fingerprint,
    draft: "",
    excluded: new Set(),
    expanded,
    openCommit: "",
    loadingCommit: "",
    commitDiffs: new Map(),
    timer,
    busy: false,
    seq: 0,
  };
  renderReviewSheet();
  void refreshReview(false);
}
on("change", () => {
  if (!reviewState?.sheet.isConnected || reviewState.mode !== "changes") return;
  const nextPath = agent(reviewState.id)?.folder.path || "";
  if (nextPath && nextPath !== reviewState.agentPath) {
    reviewState.agentPath = nextPath;
    reviewState.repo = "";
    rememberReviewRepo(reviewState.id, "");
  }
  void refreshReview(true);
});
async function changes(t: HTMLElement) {
  await openChanges(t.dataset.id!);
}
function activeRepo() {
  return reviewState?.repo ? { repo: reviewState.repo } : {};
}
function rvTab(t: HTMLElement) {
  const state = reviewState;
  if (!state) return;
  const next = t.dataset.v === "commits" ? "commits" : "changes";
  if (state.tab === next) return;
  state.tab = next;
  renderReviewSheet();
}
function rvToggleFile(t: HTMLElement) {
  const state = reviewState;
  if (!state) return;
  const file = t.dataset.file || "";
  if (!file) return;
  if (state.excluded.has(file)) state.excluded.delete(file);
  else state.excluded.add(file);
  renderReviewSheet();
}
function rvToggleAll() {
  const state = reviewState;
  if (!state) return;
  const all = state.review.files;
  const checkedCount = checkedFilesOf(state.review, state.excluded).length;
  if (checkedCount === all.length) {
    for (const f of all) state.excluded.add(f.file);
  } else {
    state.excluded.clear();
  }
  renderReviewSheet();
}
function rvToggleDiff(t: HTMLElement) {
  const state = reviewState;
  if (!state) return;
  const file = t.dataset.file || "";
  if (!file) return;
  if (state.expanded.has(file)) state.expanded.delete(file);
  else state.expanded.add(file);
  renderReviewSheet();
}
async function rvToggleCommit(t: HTMLElement) {
  const state = reviewState;
  if (!state) return;
  const hash = t.dataset.hash || "";
  if (!hash) return;
  if (state.openCommit === hash) {
    state.openCommit = "";
    renderReviewSheet();
    return;
  }
  state.openCommit = hash;
  if (state.commitDiffs.has(hash)) {
    renderReviewSheet();
    return;
  }
  state.loadingCommit = hash;
  renderReviewSheet();
  try {
    const res = await call<string | { diff?: string; patch?: string }>("commitDiff", { id: state.id, hash, ...activeRepo() });
    if (reviewState !== state) return;
    const text = typeof res === "string" ? res : res?.patch ?? res?.diff ?? "";
    state.commitDiffs.set(hash, text);
  } catch (error) {
    if (reviewState !== state) return;
    state.commitDiffs.set(hash, "");
    throw error;
  } finally {
    if (reviewState === state && state.loadingCommit === hash) {
      state.loadingCommit = "";
      renderReviewSheet();
    }
  }
}
function rvRepoMenu(t: HTMLElement) {
  const state = reviewState;
  if (!state) return;
  const known = state.review.knownRepos || [];
  const currentRoot = state.review.repoRoot || state.review.folder || "";
  menu(t, [
    ...known.map((repo) => ({
      label: repo.folder || folderTitle(repo.path, repo.name),
      sub: dots(repo.branch, ...syncCounts(repo.ahead, repo.behind, repo.dirty)),
      check: repo.path === currentRoot,
      run: async () => {
        await openChanges(state.id, repo.path);
      },
    })),
    ...(known.length ? ["-" as const] : []),
    {
      label: "Follow agent's folder",
      icon: "folder",
      check: !state.repo,
      run: async () => {
        await openChanges(state.id, "");
      },
    },
  ], "start");
}
function rvBranchMenu(t: HTMLElement) {
  const state = reviewState;
  if (!state) return;
  const id = state.id;
  const review = state.review;
  const branches = review.branches || (review.branch ? [review.branch] : []);
  const currentRoot = review.repoRoot || review.folder || "";
  const openIn = (branch: string) =>
    (review.knownRepos || []).find((r) => r.branch === branch && r.path !== currentRoot) || null;
  menu(t, [
    ...branches.map((branch) => {
      const other = branch === review.branch ? null : openIn(branch);
      return {
        label: branch,
        sub: other ? `Open in ${other.folder || baseName(other.path)}` : "",
        check: branch === review.branch,
        run: async () => {
          if (branch === review.branch) return;
          if (other) {
            state.repo = other.path;
            rememberReviewRepo(id, other.path);
            state.excluded.clear();
            state.expanded.clear();
            state.openCommit = "";
            await refreshReview(false);
            toast(`Switched to ${other.folder || baseName(other.path)} (${branch})`, { icon: "folder" });
            return;
          }
          await call("switchBranch", { id, branch, create: false, ...activeRepo() });
          await refreshReview(false);
          toast(`Switched to ${branch}`, { icon: "git-branch" });
        },
      };
    }),
    "-",
    {
      label: "New branch",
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
  await call("switchBranch", { id, branch, create: true, ...activeRepo() });
  closeLayers();
  toast(`Created and switched to ${branch}`, { icon: "git-branch" });
  await refreshReview(false);
}
async function rvLeaveCopy(t: HTMLElement) {
  const id = t.dataset.id!;
  const a = agent(id);
  const branch = reviewState?.review.branch || a?.worktree?.branch || "";
  confirm({
    title: "Switch back to your main repo?",
    text: `${a?.name || "This agent"} will stop using the separate copy. Any work already saved stays safe on branch ${branch || "for this copy"}.`,
    actions: [
      {
        label: "Switch back",
        style: "btn--primary",
        run: async () => {
          await call("worktreeOff", { id });
          toast("Switched back to main repo", { icon: "folder" });
          await openChanges(id, "");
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
          await call("revertFile", { id, file, fresh, ...activeRepo() });
          toast(`Undid changes to ${file}`, { icon: "rotate-ccw" });
          await refreshReview(false);
        },
      },
      { label: "Cancel" },
    ],
  });
}
async function rvCommit(t: HTMLElement) {
  const state = reviewState;
  const id = t.dataset.id!;
  const form = new FormData(t as HTMLFormElement);
  const message = String(form.get("message") || "").trim();
  if (!message) return toast("Write a short summary of what changed first.");
  const files = state ? checkedFilesOf(state.review, state.excluded) : [];
  if (state && state.review.files.length > 0 && !files.length) {
    return toast("Select at least one file to commit.");
  }
  const partial = state ? files.length < state.review.files.length : false;
  const res = await call<{ commit: string }>("gitCommit", {
    id,
    message,
    ...(partial ? { files } : {}),
    ...activeRepo(),
  });
  if (reviewState) reviewState.draft = "";
  toast(`Committed ${res.commit}`, { icon: "check" });
  await refreshReview(false);
}
async function rvPull(t: HTMLElement) {
  const id = t.dataset.id!;
  await call("pull", { id, ...activeRepo() });
  toast("Pulled latest changes", { icon: "arrow-down" });
  await refreshReview(false);
}
async function rvPush(t: HTMLElement) {
  const id = t.dataset.id!;
  const res = await call<{ branch: string }>("gitPush", { id, ...activeRepo() });
  toast(`Pushed ${res.branch}`, { icon: "upload" });
  await refreshReview(false);
}
function rvOpenPr() {
  if (!reviewState) return;
  reviewState.mode = "pr";
  renderReviewSheet();
  $<HTMLInputElement>("input[name='title']", reviewState.sheet)?.focus({ preventScroll: true });
}
function rvBack() {
  if (!reviewState) return;
  reviewState.mode = "changes";
  renderReviewSheet();
}
async function rvCreatePr(t: HTMLElement) {
  const form = new FormData(t as HTMLFormElement);
  const title = String(form.get("title") || "").trim();
  const body = String(form.get("body") || "").trim();
  if (!title) return toast("Enter a pull request title.");
  const res = await call<{ url: string }>("openPr", { id: t.dataset.id, title, body, ...activeRepo() });
  if (reviewState) {
    reviewState.mode = "changes";
    await refreshReview(false);
  }
  toast(res.url ? `Opened PR: ${res.url}` : "Opened pull request", { icon: "git-pull-request" });
}
act({
  palette,
  "key:commands": palette,
  changes,
  rvTab,
  rvToggleFile,
  rvToggleAll,
  rvToggleDiff,
  rvToggleCommit,
  rvRepoMenu,
  rvBranchMenu,
  rvNewBranch,
  rvLeaveCopy,
  rvComment,
  rvLineComment,
  rvLineSend,
  rvRevert,
  rvCommit,
  rvPull,
  rvPush,
  rvOpenPr,
  rvBack,
  rvCreatePr,
});
