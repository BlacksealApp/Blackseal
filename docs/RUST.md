# Rust and Tauri plan

Status: started 2026-12-20. Phases 1 and 2 are done. From phase 3, the bridge, usage scan, history search, wire framing and all storage modules are in Rust. Dash moved the Tauri window (phase 6) to come straight after storage; it is being built on branch `tauri` in `~/Projects/Blackseal-tauri` against today's service. Work happens on branch `rust` in `~/Projects/Blackseal-rust` and reaches `main` when a step is finished and checked.

This replaces the migration section of `docs/INTEGRATION.md`. Each phase is one Docket item named `Rust N/7`.

## Picking this up

1. Read this file and the Docket item. Do not read the old JavaScript module until the phase needs it.
2. Run the checks listed under the last finished phase.
3. Continue at the first unchecked step. Add a line to `docs/RUST-LOG.md` before you stop.

## Goal

Same features, same look, same saved data. Far less CPU, memory and disk. Half the code.

Measured on the M1 Max on 2026-12-20, version 0.4.0, with agents working:

| | Now | Target | Gain |
|---|---|---|---|
| App CPU, window open | working without writing: the shimmer alone took about 15% of a core; three agents writing, one chat open: 36–39% in Electron, 17–18% in Tauri before this work | 0.2% while agents work without writing; about 6% while three write at once; 2% when hidden. Add about 2.5% while the message box has the blinking cursor | 6x while writing |
| Agent service memory | 34 MB | 10 MB, measured; 19 MB on Dash's data against 36 MB | 3x |
| Tool bridge memory, per running agent | 14 MB | 1.1 MB, measured | 13x |
| Tool bridge, start to first answer | 65 ms | 1.9 ms, measured | 34x |
| Window memory, every process counted | 408–418 MB while three agents write | 158–165 MB while three write, 130 MB otherwise. An empty Tauri window is 94 MB, so 100 MB is not reachable with the interface in it | 2.6x |
| Installed app | 379 MB | 12 MB, measured on the packaged preview | 31x |
| Service cold start to first answer | 165 ms | 14 ms, measured; 19 ms on Dash's data against 173 ms | 11x |
| Send to a running provider | under 1 ms | under 1 ms | |
| Send that starts the provider, not counting the provider's own start | about 10 ms | 8 ms, measured | 1.2x |
| Chat switch, service side | 0.4 ms | 0.4 ms | |
| Service idle CPU, no agents | under 0.2% | under 0.2% | |
| Production lines: core, ui, native, scripts, crates | 27,197 | goal 13,600; 43,500 after the removal, not met | 1.6x more |

With three made-up agents streaming 138 updates a second in total, the service used 1.5% of a core in Rust and 1.6% in JavaScript. The time goes to waking threads for each update, not to work Rust makes faster. The first version of this table said 30 ms for a send that starts the provider. That was mostly Node starting the fake provider; with a small compiled one it is about 10 ms in JavaScript and 8 ms in Rust.

Service timings come from `node test/timings.cjs`, which drives a separate copy with a fake provider. The fake provider is a Node script that takes about 112 ms to start on this machine, so the send that starts it measured 142 ms in total. Sending and chat switching are already fast in JavaScript; the gains are start time, CPU and memory.

Memory is what macOS charges to each process. The first version of this table counted shared system memory too, which overstated the bridge (65 MB), the service (163 MB) and the app (634 MB). Measure again with `node scripts/measure.cjs`.

## Measured against JavaScript

The goal is 100x where the work is real. Every Rust program pays about 3 ms to start (3–6 ms when the machine is busy), so a call whose JavaScript cost is under 300 ms cannot reach 100x; those count as done when Rust is at that floor.

| Work | JavaScript | Rust | Gain |
|---|---|---|---|
| Usage scan from saved positions | not recorded | not recorded | 186–210x |
| Tool bridge, start to first answer | 65 ms | 1.9 ms | 34x, at the start floor |
| History semantic search, Dash's logs | about 1,800 ms | 15.4–16.4 ms | about 115x |
| Ledger tick, every 4.5 s | 4.1 ms | not moved yet | |

History search lists folders in parallel and loads its index while listing. Ranking skips words whose first letter and length cannot match. A raw-text prefilter in front of ranking gave the same results with no speed gain, so it was dropped; the remaining messages do need ranking.

Targets are estimates until measured. Two costs are outside Blackseal and will not change: provider reply time, and the Claude and Codex processes (a sampled Claude process used 180–250 MB). Fewer idle provider processes is the only lever there. The system web view sets the floor on window memory.

## Rollback

Smallest step first. None of these touch chats or settings.

0. **Rust service only.** Turn off Rust Background Service in Settings, or delete `rust-service` from the data folder. JavaScript takes over once no agent is working. `no-rust` below also does this.

1. **Rust bridge only.** Agents started afterwards use the JavaScript bridge. Delete the file to go back to Rust.

       touch ~/Library/Application\ Support/Blackseal/no-rust

2. **Whole app.** Quit Blackseal and stop its agents, then put back the 0.4.0 app from before this work.

       mv /Applications/Blackseal.app ~/.Trash/Blackseal-rust.app
       ditto ~/Library/Application\ Support/Blackseal\ Backups/before-rust/Blackseal.app /Applications/Blackseal.app

3. **Code.** The tag `before-rust` is commit 3eb8ba2. Use `git revert` for one change, or branch from the tag. The tag `before-rust-merge` (c6945dc) is `main` just before the 2026-12-21 merge.

A copy of the data from 2026-12-20 is in `Blackseal Backups/before-rust/data`, and one from 2026-12-21 in `Blackseal Backups/before-merge-20261221/data`. The `before-rust` code was checked to open and save the current data with all agents intact; restoring the whole old app was not rehearsed. Restoring it loses everything since, so use it only if data is damaged. Saved file formats do not change before phase 7.

## Shape

    crates/core     pure state machines, no I/O, no async, no clock: step(state, event) -> (state, effects)
    crates/blackseal   one binary: `blackseal bridge` now, `blackseal daemon` later; runs effects
    crates/app      Tauri 2 window, menus, Mac features
    proofs/         Lean protocol models
    ui/             existing HTML, CSS and scripts, moved to strict TypeScript

- The interface reaches Electron only through `window.desk` in `core/preload.cjs` (23 lines). Keep that contract and the interface moves over with few changes.
- Keep the newline-delimited JSON socket protocol and the saved file formats until cutover. Either service can then open the same data, and rollback stays possible.
- The daemon stays a separate process so agents survive closing the window.
- Time, randomness, disk and processes enter `core` only as events.

## Rules for every phase

Types
- `unsafe` forbidden outside one Mac module. Deny `unwrap`, `expect`, `panic`, indexing that can panic, lossy casts and `allow` attributes.
- Distinct types for every id. States as enums, so an impossible state does not compile.
- Interface types are generated from the Rust types. TypeScript strict, no `any`.

Comments
- None in Rust, TypeScript, CSS or Swift. `test/no-comments.test.cjs` covers all but TypeScript. Add that in phase 6.
- No TODO, FIXME, skipped test or "known issue" note. License text is the exception.

Bugs
1. Write the property that the bug violates. Confirm it fails.
2. Correct the invariant in `docs/SPEC.md`.
3. Fix the cause in the same change. No workaround, no deferral.
4. If the shipped JavaScript has the bug, fix it there too. The property runs over the socket, so one test covers both services.

Invariants
- `docs/SPEC.md` gives each invariant an id, a statement and one evidence label: Proved (Verus), Proved model (Lean), Property tested, Counterexample found, Assumed.
- Verus proves the Rust in `core`. Lean proves the design of a protocol, not the Rust. Property tests run the same event sequences through both to catch drift.
- Disk, processes, provider output and the web view cannot be proved. Fault-injection tests cover them, and the label says so.

Cost
- One owner per file. Opus1 writes the spec, reviews and does small work directly.
- Altair: streams, wakes, handoff, proofs. Carina: mechanical modules with a finished spec.
- One self-contained delegation per module with goal, paths and checks. No duplicated work and no second review unless a check fails.
- Run only the covering test. Keep output to failures. Stop a proof after three failed approaches, label it Property tested and move on.

## Invariants to settle first

| Id | Statement | Method |
|---|---|---|
| I1 | Reconnecting never repeats an accepted send | Lean, property |
| I2 | A message reaches each recipient once, whatever the order or restart | Lean, property |
| I3 | Applying patches gives the same state as a fresh snapshot | Verus, property |
| I4 | A stream only writes to the chat that started it | Verus |
| I5 | Wakes are bounded and cannot loop without new work | Lean, Verus |
| I6 | A handoff has one owner at every step | Lean, Verus |
| I7 | A write that returned success survives a crash; a torn write never replaces good data | Fault injection |
| I8 | File access stays inside authorized folders, including through links | Property, fault injection |
| I9 | A revoked permission stays revoked | Verus |
| I10 | Closing anything twice is safe and frees its process, socket and listener | Property |
| I11 | Usage totals equal the sum of their entries | Verus |
| I12 | A failed update leaves the installed app working | Fault injection |

## Phases

### 1. Clear the ground (current app)
- [x] Settle the uncommitted work.
- [x] One script that measures the app and both bridges: `scripts/measure.cjs`. Cold start, send delay and chat switch move to phase 2, where the contract tests can drive a separate copy.
- [x] Fix the drawing cost. One clock drives every endless animation. It ran at 10 Hz until 2026-12-21, when Dash found the working ring laggy, and now runs at 30 Hz. In a test window with one to ten items spinning, 10 Hz used 9–12% of a core, 30 Hz 19–26% and no limit about 50%. A pure rotation on its own clock was no cheaper in Electron. In Apple's web view it is: three masked rings turning with `transform: rotate`, no frame limit, on glass, used 0.4% of a core in the app against 45% in Electron. The macOS window server used 47–49% against 35% (about 10% idle), so the total was about 49% against 80%. The `tauri` branch does this: ten rings and a spinner cost 1.1% of a core in the app and take the window server from 8% to 46%. Keep it off `main` while Electron ships, where it saves nothing.
- [x] Delete unused styles: 1,212 lines.
- [x] Fix the bugs found on the way. See `docs/SPEC.md`.

Check: CPU sample before and after, and the covering tests.

### 2. Contract and foundation
- [x] Install Rust 1.100.1, Lean 4.37.1 and Verus 0.2026.12.13. They are in `~/.cargo/bin`, `~/.elan/bin` and `~/.local/share/verus`; shell profiles are unchanged.
- [x] Cargo workspace, strict lints, comment check.
- [x] Extend `docs/SPEC.md` from the wire protocol, the operations in `core/ops.cjs`, saved files and the table above. History invariants H1–H7 are in it too.
- [x] Contract tests that drive a service over its socket: `test/contract.test.cjs`. They are JavaScript, so one suite checks both services. The JavaScript service passes; set `BLACKSEAL_RUST_SERVICE=1` to add the Rust one.
- [x] Contract tests for chat streams with fake providers, and for I1.
- [x] Measure cold start, send delay, chat switch and idle CPU on a separate copy: `test/timings.cjs`. Targets are in the Goal table.

Check: contract suite green on the current service.

### 3. Bridge and storage
- [x] `blackseal bridge` replaces `core/bridge.cjs` on the Mac, which stays as the fallback until phase 5. Saves about 13 MB per running agent.
- [x] History search.
- [x] Wire framing (`src/wire.rs`, not called until the service exists).
- [x] Store (`src/store.rs`, not called until the service exists). The service must call `flush` when `due()` passes. `missing_errors_doc` is off because it asks for doc comments.
- [x] Files, workspace, worktree, brain, search index and code search. Not called until the service exists. The shared search allowance and cursors in `core/search-budget.cjs` move with the service.

Check: contract suite, round trip on a copy of real data, crash tests for I7.

### 4. Agents and chats
- [x] Processes, terminals and background sessions. Mac only for now: the Windows side (ConPTY, `taskkill`) comes with Docket 13 and 16.
- [x] Stream parsing for each provider (`src/chat`). Each one is a state machine that takes a line and returns what to do, with no process or clock of its own. Random scripts for each provider give the same events and writes as `core/chat.cjs`.
- [x] Docket, wake text, routing, recovery, limits, transcript, ledger, trends, OpenRouter, models, names and task usage. Not called until the service exists.
- [x] Provider launch and instructions, private MCP servers, search allowance.
- [x] Chats, replay, handoff, team, wakes, usage, then operations and the service itself. One thread owns all state and takes events from a channel; other threads only move bytes.
- [x] Lean models for I1, I2, I5, I6, in `proofs/`. Check one with `~/.elan/bin/lean proofs/Letters.lean`; no output means it holds.
- [x] Verus for I3, I4, I9, I11, in `proofs/verus/`. Check one with `~/.local/share/verus/verus proofs/verus/views.rs` (also `chats.rs`, `control.rs`, `ledger.rs`); it must report 0 errors. These prove models, not the compiled code. I3 needs a window to join with no change waiting to be published, so both services now send waiting changes before a join.

Check: contract suite green on the Rust service; recorded provider streams give identical results from both.

### 5. Switch the service
- [x] The Electron app runs the Rust service behind a setting, JavaScript still available. Settings, General, Preview. The file `rust-service` in the data folder turns it on. It takes over once no agent is working, and JavaScript takes over if it cannot start.
- [ ] Dash uses it. Fix what appears under the bug rule.
- [ ] Delete the replaced JavaScript.

Check: Dash's approval, and the memory and delay targets.

### 6. Tauri window
Lives in `crates/app` on the `tauri` branch, which is rebased on `rust`. Dash moved this phase ahead of the service on 2026-12-21. It uses only the Rust service. `npm run package:tauri -- --out <folder>` builds a signed preview app; it opens only the folder in `BLACKSEAL_DATA`.

- [x] `window.desk` over Tauri, with permissions limited to what it uses.
- [x] Window glass, menus, notifications, thumbnails, sharing, dictation, recovery from a stuck service or a crashed page.
- [ ] By hand on an unlocked Mac: the share menu, a real dictation, the window buttons lining up with the sidebar button, dragging the window.
- [x] Mac control, the ⌘⇧Esc shortcut and opening at login, in `crates/app/src/{mac,desk}.rs`. They work only under the bundle id `dev.blackseal.workspace`, because a preview would take the shortcut from the live app.
- [ ] By hand once the window has the real bundle id: Accessibility permission, a granted agent controlling an app, ⌘⇧Esc, the login setting.
- Component inspection is not ported. It only runs from a source checkout with `BLACKSEAL_COMPONENT_INSPECTION=1`, never in an installed app, and the Rust service refuses it. It goes when Electron does, unless Dash wants it kept.
- [x] Interface to strict TypeScript. `transcript.js` stays JavaScript while the JavaScript service loads it. `component-inspection.js` goes with Electron.
- [x] Check the interface types against the services. The plan was to generate them from Rust types, but every saved record in the service is loose JSON so that unknown fields survive, and a second set of Rust types would drift as easily as `ui/js/model.d.ts`. Instead `test/shapes.test.cjs` starts each service, takes what it really sends and has the strict TypeScript compiler check it. Missing, unknown and null fields all fail. The same check on a private copy of Dash's data found 13 kinds of mismatch, now corrected; none changed what the interface does.
- [x] Merge duplicates. 114 declarations that a later rule for the same selector always replaced are gone, with every winning value compared before and after. The setting row was drawn by three copies of one function; no other view code is repeated. The 515 `!` assertions stay: most are array and match lookups that a type cannot prove, and rewriting them would only add branches.
- [x] Bring the window's cost down. Measured on 2026-12-22 in the packaged app with three made-up agents writing 20 updates a second each. What it took: streamed updates reach the page together five times a second, or once a second when it is hidden (`crates/app/src/relay.rs`); a growing reply redraws only its last block; the shimmer and the recording dot only move or fade a layer, so the page's animation clock is gone; a chat resting at its end does not scroll until the first gesture, which spares WebKit's extra tiles; the fade at the top of a chat is a gradient, not a mask over the whole chat; the terminal library loads with the first terminal. Drawn pixels were compared with the version before, light and dark, chat and workspace.
- Left alone: the blinking text cursor costs about 2.5% of a core while Blackseal is in front. macOS draws it, and hiding it would put dictated text at risk. Any moving ring makes the macOS window server draw at the screen's full rate, about 42% of a core here, the same as with Electron.
- [x] Compare the screens with Electron on the same made-up data: Home, chat, Workspace, Inbox, Notes, Activity, Usage and Settings in dark, chat and Settings in light. They match. The terminal, other sheets and live streaming are not compared.

Check: screen comparison, window CPU and memory targets.

### 7. Cut over
- [x] Saved secrets need no move. `crates/app/src/vault.rs` reads and writes Electron's `safeStorage` format with the same Keychain item, so either app opens what the other saved. macOS may ask once to let the new app use that item. The preview uses its own item and never the real one.
- [x] Interface settings. Electron keeps a copy of its local storage in `window.json` in the data folder, and the Tauri window takes it once, the first time it opens. Electron keeps its own, so going back works. An Electron build with this must run on Dash's data before the switch.
- [x] Keep the bundle id `dev.blackseal.workspace`. A `--live` build has the same signing requirement as the installed app, so macOS may keep its permissions. Unproven until the switch.
- [x] Updater with rollback. An update keeps the previous app in `Blackseal Backups/previous`, puts it back if the new one does not start within 20 seconds, and `node scripts/update.cjs --back` swaps them by hand. The Tauri app runs `scripts/update-app.cjs` from the source checkout, so both apps share the rules in `core/updater.cjs`.
- [ ] Make the switch. Ready on the `cutover` branch. It takes two updates, both run with Dash present:
  1. Update from `main` as it is. This installs the last Electron version, which copies the window's settings to `window.json` and has an updater that accepts the Tauri app. Open it once.
  2. Merge `cutover` into `main` and push, then update again. This installs the Tauri app. Do not push `cutover` to `main` before step 1: the installed updater would refuse the build.
  Rehearsed on 2026-12-22 with the updater from `main`: it built, tested, signed and verified the Tauri app in 4.5 minutes and discarded it. Opening the new app beside a running JavaScript service was tried with test data: an idle service is replaced in 0.3 seconds, and a working one is kept until its agents stop.
  To go back: `node scripts/update.cjs --back`. Never open a `--live` build by hand: it uses the live data.
- [ ] Delete Electron, `node-pty`, the JavaScript service and the old scripts. Ready as one commit on the `removal` branch, on top of `cutover`. Merge it after Dash has used the Tauri app and approved. Before it, every behavior tested only through the JavaScript got a test on the running Rust service or a recording of the JavaScript's answers. Not covered: a provider that fails at the moment it is started, a budget hold on a busy agent, and the 30-second retry after a failed start.
- [ ] Windows, according to the decision below. The last Electron version, with its Windows build, is kept on the `electron` branch.

Check: upgrade and rollback on a copy of real data, then Dash's approval. The data half is done: on 2026-12-22 a copy went JavaScript, Rust, JavaScript, Rust with a change made at each step, and nothing was lost. Replacing the app itself has only been tried with fake apps.

## Risks

- Safari's engine can draw the glass and terminal differently from Chromium. Phase 6 starts with a one-screen trial.
- Provider output formats change without notice. Recorded streams are the tests; unknown events are kept and shown, not dropped.
- Two implementations exist from phase 3 to phase 5. New features wait or go into Rust only.
- Halving the code depended mostly on styles and duplicate views, not on the language. It did not happen. Counted on 2026-12-22 on the `removal` branch, without tests: Rust 29,670 lines, interface 7,229, styles 4,876, scripts 1,422, Swift 323. The JavaScript service was 12,353 lines. The Rust one is longer because it spells out types, errors and process handling that Node and Electron supplied, and the formatter puts less on a line. The gain is in memory, size and start time, not in code.

## Decisions

Dash, 2026-12-20:
1. "Half" counts production code only: core, ui, native and scripts. Tests do not count.
2. Windows stays on Electron until the Mac version is done. Docket 13 and 16 are paused.
3. No new features during phases 3 to 5.
4. Earlier uncommitted work is committed.
5. Rust, Verus and Lean may be installed.
6. Every step is committed and has an easy rollback.

## Log

In `docs/RUST-LOG.md`.
