# Rust and Tauri plan

Status: waiting for Dash's go-ahead. Do not start a phase until the Decisions section is filled in.

This replaces the migration section of `docs/INTEGRATION.md`. Each phase is one Docket item named `Rust N/7`.

## Picking this up

1. Read this file and the Docket item. Do not read the old JavaScript module until the phase needs it.
2. Run the checks listed under the last finished phase.
3. Continue at the first unchecked step. Update the Log at the bottom before you stop.

## Goal

Same features, same look, same saved data. Far less CPU, memory and disk. Half the code.

Measured on the M1 Max on 2026-12-20, version 0.4.0, with agents working:

| | Now | Target | Gain |
|---|---|---|---|
| App CPU while agents work, window open | 73–93% of a core | under 1% | about 80x |
| Agent service memory | 163 MB | 10 MB | 16x |
| Tool bridge memory, per running Claude agent | 65 MB | 3 MB | 20x |
| App memory, without providers and bridges | 634 MB | 130 MB | 5x |
| Installed app | about 388 MB | 30 MB | 13x |
| Cold start, send-to-provider delay, chat switch | measure in phase 1 | set in phase 1 | |
| Production lines: core, ui, native, scripts | 27,197 | 13,600 | half |

Targets are estimates until measured. Two costs are outside Blackseal and will not change: provider reply time, and the Claude and Codex processes (a sampled Claude process used 180–250 MB). Fewer idle provider processes is the only lever there. The system web view sets the floor on window memory.

## Shape

    crates/core     pure state machines, no I/O, no async, no clock: step(state, event) -> (state, effects)
    crates/daemon   one binary: `blackseal daemon` and `blackseal bridge`; runs effects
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
- None in Rust, TypeScript, CSS or Swift. `test/no-comments.test.cjs` covers the last three now; extend it to Rust and TypeScript.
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
- [ ] Settle the uncommitted work from Docket 29 with Astra. Start from a clean commit.
- [ ] Record the missing baselines with one script that can measure both apps.
- [ ] Fix the drawing cost. Suspects, not yet confirmed: `unit-orbit-run` animates `stroke-dashoffset` in `ui/css/agents.css`, and `rim` animates a conic gradient in `ui/css/components.css`. Both repaint every frame while an agent works. Use transform or opacity.
- [ ] Delete dead code. Leads: `core/wallpaper.cjs` is never required; about 204 of 778 CSS class names have no literal match in scripts. Some are built at run time, so check each.

Check: CPU sample before and after, and the covering tests.

### 2. Contract and foundation
- [ ] Install Rust, Verus and Lean. Pin versions.
- [ ] Cargo workspace, strict lints, comment check.
- [ ] `docs/SPEC.md` from the wire protocol, the operations in `core/ops.cjs`, saved files and the table above.
- [ ] Contract tests in Rust that drive a service over its socket with fake providers. Pass against the JavaScript service first.

Check: contract suite green on the current service.

### 3. Bridge and storage
- [ ] `blackseal bridge` replaces `core/bridge.cjs`. Ships first: small, isolated, saves about 60 MB per running Claude agent.
- [ ] Wire framing, store, files, brain, workspace, worktree, history, search index.

Check: contract suite, round trip on a copy of real data, crash tests for I7.

### 4. Agents and chats
- [ ] Processes and terminals, provider launch, stream parsing for each provider.
- [ ] Chats, replay, handoff, team, wakes, recovery, docket, usage, limits.
- [ ] Lean models for I1, I2, I5, I6. Verus for I3, I4, I9, I11.

Check: contract suite green on the Rust service; recorded provider streams give identical results from both.

### 5. Switch the service
- [ ] The Electron app runs the Rust service behind a setting, JavaScript still available.
- [ ] Dash uses it. Fix what appears under the bug rule.
- [ ] Delete the replaced JavaScript.

Check: Dash's approval, and the memory and delay targets.

### 6. Tauri window
- [ ] `window.desk` over Tauri, with permissions limited to what it uses.
- [ ] Window glass, menus, shortcuts, notifications, sharing, dictation, Mac control, component inspection.
- [ ] Interface to strict TypeScript. Merge duplicate styles and views.
- [ ] Compare every screen with the Electron app.

Check: screen comparison, window CPU and memory targets.

### 7. Cut over
- [ ] Move saved secrets. Electron's `safeStorage` encrypts them, so the last Electron build must hand them to the Keychain.
- [ ] Move interface settings out of Electron's local storage.
- [ ] Keep the bundle id `dev.blackseal.workspace`. Expect macOS to ask again for Accessibility and Screen Recording.
- [ ] Updater with rollback, then delete Electron, `node-pty` and the old scripts.
- [ ] Windows, according to the decision below.

Check: upgrade and rollback on a copy of real data, then Dash's approval.

## Risks

- Safari's engine can draw the glass and terminal differently from Chromium. Phase 6 starts with a one-screen trial.
- Provider output formats change without notice. Recorded streams are the tests; unknown events are kept and shown, not dropped.
- Two implementations exist from phase 3 to phase 5. New features wait or go into Rust only.
- Halving the code depends mostly on styles and duplicate views, not on the language.

## Decisions

Waiting for Dash:
1. What "half the codebase" counts.
2. Windows timing.
3. Feature freeze during phases 3 to 5.
4. Uncommitted changes: decided, committed and pushed on 2026-12-20.
5. Permission to install Rust, Verus and Lean.

## Log

- 2026-12-20, Opus1: measured the baseline and wrote this plan. No code changed, nothing installed.
