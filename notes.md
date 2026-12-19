# Live preview — implementation plan

Historical implementation notes. For the current interface and workflows, see the [user guide](docs/GUIDE.md) and [frontend map](design/README.md).

Status: approved direction (2026-12-14). Prototype already in the tree: ⌘K → Live preview
(`watchPreview` in `core/main.cjs`, `showPreviews` in `ui/desk.js`, `.previews` in
`design/theme.css`). It watches one agent's project while the sheet is open and shows Quick
Look thumbnails of the newest images, PDFs and HTML pages.

Goal: one Preview sheet per agent that shows the most useful view of what it is doing, picked
automatically, with tabs to switch: **Site**, **Gallery**, **Changes**, **Plan**.

Build in this order. Each phase is shippable alone.

## Ground rules (all phases)

- Watch only while the sheet is open. Stop on close or tab/agent switch (`stopPreview`).
- Main process does file and process work; the renderer only renders events. The page CSP
  stays as is (no `file://` images; use data URLs).
- Never run or open scripts/apps. Opening goes through `openFile` (documents and media only).
- Review every UI change at DPR 2 (`--force-device-scale-factor=2` headless Chrome mock, or
  the app). Run only the tests that cover the change. Do not run smoke scripts unless Dash
  asks (`npm run update` runs `npm test` once).
- Auto-pick order: Site if a server is listening → Gallery if a previewable file changed in
  the last 2 minutes → Changes if code changed → Plan otherwise. A manual tab choice sticks
  until the sheet closes.

## Phase 1 — Site (frontend): in-app browser on the agent's dev server

**Find the server.**
- `core/preview-site.cjs` (new): `listeningPorts(rootPid)` collects the process tree under the
  agent (`pgrep -P` recursively; root is `jobs.get(i).term.pid` for terminals,
  `sessions.get(i).session.pid` for chats), then `lsof -a -nP -iTCP -sTCP:LISTEN -p <pids>`.
  Return `[{ port, pid, command }]`, localhost/127.0.0.1/::1 only.
- Poll every 2 s while the Site tab is open. Prefer common dev ports (5173, 3000, 8080, 4321,
  8000) when several are listening. Also accept a typed `localhost:PORT` in the sheet.

**Show it.** Electron 45 `WebContentsView`, never `<webview>` or an iframe.
- Create on demand, one per open preview, attached to `win.contentView`.
- `webPreferences`: `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, no
  preload, `partition: "preview"` (in-memory, separate from the app's session).
- Lock it down: `will-navigate` and `will-redirect` allow only `http(s)://(localhost|127.0.0.1|[::1]):PORT`;
  `setWindowOpenHandler(() => ({ action: "deny" }))`; `session.setPermissionRequestHandler`
  denies everything; no downloads (`will-download` → `preventDefault`).
- Bounds: the sheet renders a placeholder `<div id="siteFrame">`; a `ResizeObserver` sends its
  rect over IPC (`previewBounds`), main calls `view.setBounds`. Hide the view whenever the
  sheet closes, another sheet opens, or the drawer scrolls it out of view.
- Reload: watch the project (existing watcher) and call `webContents.reload()` 300 ms after a
  change to html/css/js/ts/tsx/jsx/svelte/vue, unless the dev server has HMR (if the page
  reloaded itself within 1 s, skip).
- Controls in the sheet header: URL (read-only, port editable), Reload, "Open in browser"
  (`shell.openExternal` for the localhost URL only), and a DPR toggle (1×/2× via
  `webContents.setZoomFactor` is wrong; use `enableDeviceEmulation({ deviceScaleFactor: 2 })`).
- Screenshot button: `webContents.capturePage()` → PNG in the agent's project under
  `preview-shots/`, then offered for Blackseal deliver.

**Done when:** an agent running `npm run dev` in a Vite project shows the page within 3 s of
opening the sheet, edits reload it, navigation to any non-localhost URL is blocked, and closing
the sheet destroys the view (no leaked `webContents` in `webContents.getAllWebContents()`).

## Phase 2 — Changes (backend): what changed, what ran, is it up

- **Changed files:** if the project is a git repo, `git status --porcelain` and
  `git diff --stat` every 3 s while open (cheap; cap output at 200 lines). Show file list with
  +/− counts; click a file to show its diff (reuse `diffHtml` styles from `ui/chat.js`).
  Non-git projects: list files the watcher saw change, newest first.
- **Last command:** reuse the chat's tool events. In `openSession`'s `notify`, keep the last 3
  `tool` events whose name is `Bash` (Claude) or `commandExecution` (Codex) per agent, with
  label, status and the last 40 lines of output. Emit with the preview event.
- **Health:** if Phase 1 found a port, `GET /` (or a user-set path such as `/health`) every 5 s
  with a 2 s timeout; show green/red with status code and latency.
- Terminal (PTY) agents have no tool events; show changed files and health only.

**Done when:** an agent editing a Node API shows changed files with counts, its last test run,
and a health dot that turns red when the server stops.

## Phase 3 — Gallery (rendering, graphic design): before/after

- Already built: newest 9 previewable files with Quick Look thumbnails.
- Add history: when a watched file changes, keep the previous thumbnail (already in the
  `thumbs` cache keyed by mtime). Store up to 3 versions per path in memory.
- Compare view: click a tile → two-up (previous | current) with a slider overlay mode. Images
  only; PDFs and HTML show current only.
- Filter chips: Images, PDFs, Pages, Video. Group render sequences (`frame_0001.png`…) into one
  tile showing the newest frame and a count.
- Large files: skip thumbnails over 200 MB; show an icon.

**Done when:** re-rendering `hero.png` shows the new thumbnail within 2 s and the compare view
shows the previous render.

## Phase 4 — Plan (planning)

- **To-dos:** the chat already receives `todos` events. Keep the latest list per agent in main
  and include it in the preview event. Show as a checklist (same styles as `.ch-todos`).
- **Plan document:** watch `*.md` in the project; show the most recently changed one (or a
  pinned one) rendered with `chatPane.markdown` (tables supported), refreshed on change. Pin
  choice persists per agent in `state.previewPins`.
- If the agent is in plan mode (see plan-mode work), open this tab first.

**Done when:** an agent writing `PLAN.md` and updating its to-dos shows both live.

## Files touched

| File | Change |
|---|---|
| `core/main.cjs` | preview events gain `site`, `changes`, `todos`; IPC for bounds, reload, screenshot |
| `core/preview-site.cjs` | new: port discovery and the locked-down `WebContentsView` |
| `ui/desk.js` | tabs, auto-pick, compare view, placeholder + `ResizeObserver` |
| `design/theme.css` | tab, compare, checklist and health styles |
| `test/smoke.cjs` | open each tab; Site tab against a tiny `http.createServer` on a random port |
| `README.md` | one paragraph on Live preview and its security limits |

## Open questions for Dash

- Should the Site view be allowed to load `https://` dev servers with self-signed certs?
  (Default: no.)
- ~~Screenshots location~~ **Decided (Dash, 2026-12-14):** save to `<data>/live-preview/<project-hash>/`, never into the project. Delete files older than 48 h on launch and hourly. Exception: the "before" shot of a task that's still open is kept until the task closes, so before/after still works on long tasks.

---

# Mail rework — delegation through mail

Status: plan (2026-12-14). Builds on what shipped today: one mail store (`state.mail`, saved to
`mail.json`), typed items (`kind`: delivery, message, task, result, question, answer), `replyTo`
links, delegation tiers, Questions, New task routing and per-kind wake budgets
(`core/team.cjs`, `BUDGET` in `core/main.cjs`).

Principles to follow, not reinvent:
- **Single source of truth:** one store; Mailroom, Team and Questions are views over it.
- **Threads, not letters** (email `In-Reply-To`): every reply carries `replyTo`; views group by
  the root id.
- **Explicit state machine for tasks:** queued → working → blocked (question open) → done
  (result) | stopped (over budget) | reassigned. Status is derived from mail, never typed by hand.
- **Triage queue** ("needs you" first): blocking questions, stopped tasks and new deliveries
  sort above everything else.
- **Idempotency:** a task gets one result; a second `reply_to` the same task is a follow-up
  message, not a second result (already enforced by `answered`).

## Phase 1 — One Mail sheet with three tabs

- ⌘I opens **Mail** with tabs **Needs you · Team · Deliveries**. Keep the existing sheets'
  renderers; this is a tab strip plus a shared search box (`ui/desk.js`, `openPage("mail:<tab>")`).
- **Needs you:** open questions (inline answer, as in the Questions sheet), tasks stopped at
  budget ("Give it a full turn" opens the agent's chat), held wakes ("Wake now" retries), and
  unread deliveries.
- Badge on ⌘I = count of Needs you items. Retire the separate Questions banner.

## Phase 2 — Team as threads

- Group team mail by root (`root = replyTo chain → first id`; compute in main on insert and
  store `m.root`).
- Thread row: participants (Opus → Sol), root title, status chip from the state machine, age,
  depth badge for nested delegation (`depth`).
- Thread view: messages in order, each with kind label (Task, Result, Message, Question,
  Answer), budget used (`waking.fresh`/`calls` saved onto the message when the turn ends), and
  links to the agents' chats.
- Actions on a task thread: Reassign (exists: `reassign`), Stop (interrupt the working agent's
  turn if `jobs.get(to).waking.id === task.id`), Give it a full turn (opens chat, clears
  `needsTurn`).

## Phase 3 — Files travel with tasks

- Add `files` to team `send`/`delegate` (same validation as `deliver`: regular files inside the
  sender's project, 12 max). Task files are references the recipient may read; if the
  recipient's project differs, add the file's folder to that turn's `--add-dir` / Codex
  `writable_roots` read-only list for the wake turn only.
- Results with files render thumbnails like deliveries (`fillThumbs`).
- **Promote to Deliveries:** a result (or any team message with files) can be promoted with one
  click; it copies the item as a delivery with `promotedFrom` and shows in Deliveries.

## Phase 4 — Deliveries clean-up and retention

- Filters: agent, project, has-files. Pin (stays on top, exempt from the 300 cap). Archive
  instead of delete (hidden, searchable, kept until "Empty archive").
- Group a delivery under its task thread when it was made during a task turn (record
  `j.waking.id` on `mail()` calls from that turn).

## Phase 5 — Cross-provider acceptance test (Dash's test)

1. Commit, push, update. Open Sol's chat once (or rely on the wake opening it).
2. In Opus (tier 3), ask it to `delegate` to Sol (Codex, tier 2): "Run
   `node_modules/.bin/electron test/smoke.cjs` in the Blackseal checkout and report PASS/FAIL
   lines."
3. Expect: Team shows a Task thread Opus → Sol, status working; Sol's chat opens and runs it
   within the task budget; Sol replies with `reply_to`; the thread flips to done; Opus is woken
   with a Result and summarizes.
4. Reverse: Sol sends Opus a plain message (no delegation needed) and gets a reply.
5. Negative: Sol tries `delegate` to Opus (higher tier) with Settings → Delegation off → refused
   with the explanation; turning "Allow delegating upward" on makes it succeed.

## Files touched

| File | Change |
|---|---|
| `core/team.cjs` | `files` on send/delegate; `root` on insert |
| `core/main.cjs` | thread roots, budget usage saved on turn end, Stop task, promote, archive/pin, wake-turn read access to task files |
| `ui/desk.js` | Mail sheet with tabs, thread list and thread view, Needs you queue |
| `design/theme.css` | tabs, thread rows, status chips |
| `test/smoke.cjs` | open each tab and a thread view with seeded mail |
