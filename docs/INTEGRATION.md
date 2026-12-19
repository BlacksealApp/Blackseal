# Electron integration and Rust roadmap

## December 19 frontend verification

The window uses [AppKit NSGlassEffectView](https://developer.apple.com/documentation/appkit/nsglasseffectview) below a [transparent Electron window](https://www.electronjs.org/docs/latest/api/base-window). Keep transparent enabled at creation. Changing backgroundColor alone left stale dialog pixels in the sidebar. Compare a macOS capture of the test window with webContents.capturePage after dismissing Settings and hovering an agent. The second capture only sees the web layer. The toolbar and composer use ordinary CSS blur. Reduce Transparency restores a solid surface.

Team defaults to six concurrent agents, a 1% reserve and a handoff at 75% of reported capacity. Unknown capacity uses 200K. Explicit older token limits persist until the percentage changes. Keyboard settings can opt into Esc stopping replies. The default returns to Workspace.

Use team send with a teammate name for agent messages. Use team send with to set to @user and a message for completed work, optionally including title and files. Team in Inbox monitors messages, delegated tasks and results without marking them read by the recipient. Automatic notices appear in chat without triggering a reply loop.

## Resume here

December 19, 2026. In Blackseal-next run git status --short --branch then git log -4 --oneline. Continue autonomously, one agent. No pushes. Automatic approval review rejected unreviewed publication earlier. Node 26.13.0 needs sockets enabled. Run node scripts/icons.mjs then node_modules/.bin/electron test/v2-smoke.cjs with no flag, --existing-empty or --workflows. These tests use a new private profile and in-memory Keychain. --workflows runs a scripted local provider through real Electron and daemon processes. Never use live credentials. Rust stays deferred. Tell Dash when a new chat is due.

Through c211e23 boot, CRUD, terminal, navigation and reconnect passed. 0ab09fe restored the missing transcript module, fixed layout and cross-chat draft loss and tested six response orders. --workflows passed stream, chat switch, interrupted turn, failed provider retry, pasted file, bridge question, reply, delivery, archive and restore, Home assignment, Activity, weekly Usage, note create, rename and save, map, settings and project switching. The directory dialog is a fixture. Note conflict recovery, serialized saves and vault boundary tests passed.

## Task queue

### December 19 UI parity handoff, Opus - H1. Read this first

Opus - H1 took over ui/ from Astra - M after its usage limit. Astra keeps core/mcp-private.cjs. Europa's handoff branch is merged, so those core files are open again.

Dash's 14 notes on review 185b6a5 are addressed in code. Source of truth for looks is Brain Deliveries/Redesign-V2/app. Compare screens side by side before calling one done. Capture rig in /private/tmp/h1: proto.cjs and port.cjs take screen names, write out/*.png, pair.py builds one comparison image. The striped pattern in glass.cjs is a test backdrop only, never in the app.

Done since ce807c2:
1. b82b208 puts Apple's NSGlassEffectView behind the whole window through native/Glass.mm, built by scripts/prepare.cjs into build/glass.node. The sidebar and Agent Info sit directly on it with no pane of their own. Dash rejected a box in a box and any painted color field. Do not bring either back. ui/js/glass.js follows data-transparency and Reduce Transparency. Macs before 26 and a missing module get a solid background. capturePage does not show native glass.
2. Keep Awake button, Quick Look (button, Space in Inbox, Recent Files), Share, Resume for stopped agents, and conversation items in the More menu. Verified as already present: copy and quote, inbox filters, question cards, saved layouts, reopen panel, remove conversation, clone repo.
3. Focused tests, plain smoke and --workflows pass. Quick Look is checked through a stub. The Share menu itself has not been opened.

Next, in order:
1. The sidebar button was covered by the window drag region because it came first in the page. It is now last. Only a real mouse click proves it, scripted clicks skip drag regions.
2. Settings panes are compared and fixed: flat background, themed number boxes, search field no longer hidden, shortcut names match the screens. Notes, Activity and Usage match in layout but were only captured nearly empty. Compare them with real content.
3. The packaged review build passes with build/glass.node signed and loading. Glass inside that build has not been seen on screen.
4. Europa's 873becd is merged. Continue in New Conversation is in the conversation title menu and the More menu. The window follows a handoff and keeps the draft. Team settings has Start Fresh At. Activity lists handoffs, so a held one can be released.
5. ui/css/markdown.css styles code blocks, tables, checklists and quotes everywhere. They had no styles before. Notes has a Share button. The Share menu itself has not been opened. Account limit bars in Usage have not been compared with real values.
6. Dash wants builds in hand quickly. Run only the test for what changed, never the full suite for a small edit.

The background service renames itself "Blackseal agents", so a search for Electron misses it. Check that name after every run and match its open files to your own /private/tmp/bs-v2- profile before stopping it. It now starts through Electron Helper, which keeps it out of the Dock. closeProfile closes the client first so the window cannot start a replacement on exit.

Never show test backdrops on Dash's screen. Keep test windows at desktop level and confirm no test Electron is left.


December 19 handoff after c9de33d. Dash wants the handoff directly in chat. Do not use a reminder to end an active work session. Dash requests focused checks only for small edits. Reserve full runs for major checkpoints. After testing, force quit surviving test Electron instances by verified test PID only. No test Electron left at this checkpoint. Leave Dash’s downloaded review and installed app alone. No pushes, live profiles, real grants, provider credentials, login changes or daily switch. Original mailed review predates these changes. No resend.

1. Opus - H1 completed the reconciliation in Brain/Notes/Audit reconciliation 2026-12-19.md against 510a5d9. Use that single ledger and the updates below. Do not repeat the inventory. Dash authorized coordination with Opus on shortcuts and that work has merged.
2. Through 185b6a5. Start with git status --short --branch and git log -7 --oneline then inspect core/mcp-private.cjs and test/mcp-private.test.cjs. Next exercise failed starts, active disconnects, long-running stdio children and HTTP streaming using fixtures. Evaluate local capability exposure, legacy SSE and native provider compatibility before release. F04, F07 and F11 remain partial. Native menu routing, VoiceOver, live catalogs and real signing remain unverified. Keep the constraints above.
3. The arm64 ad hoc Blackseal Review 185b6a5.app is in Downloads alongside the original. The isolated package check passed strict signature, chat, question, delivery, updater guard, transcript accessibility structure and profile removal after process exit. Chromium recreated cache files on the first attempt at cleanup. The final check waits for process exit and verifies absence. No surviving test Electron processes observed. No full suite run.

### December 19 audit follow-up

Pass 3 reproduced a fake saved value in Codex arguments and Claude JSON before f293b26. Saved stdio servers now run behind individual private sockets and saved HTTP headers use a per-launch loopback relay. Focused tests exercised chat and terminal launch setup for both providers, two identical variable names, real fixture children, a local HTTP header, browser origin refusal, repeated cleanup and synchronous chat failure. Local addresses grant use during the session. This is not isolation against same-user access. Keep secrets out of executable arguments. External source configs and historical files were not migrated. Pass 5 signing uses stdin for both commands. Mocked success and failure passed, no identity imported.

Pass 1 configured Claude discovery and model options passed with a private override. Trust reads the same path. Pass 2 removed the obsolete Gemini CLI launch branch. Pass 4 separates streaming text from a status region for turn changes. Pass 5 updates smoke instructions and stale references, routes the old smoke entry to V2, and replaces the updater sleep with a wait-loop signal. History cleanup, updater wait and comment checks passed. The review uses synthetic models. Swift installTap and module warnings remain.

### Changes since 510a5d9

Opus’s quota date handling landed through 6e33211. HIGH 17 in 6830e3d now checks plan, spending and automatic pause before dispatch, including an existing chat. The smallest failing case was an automatic message joining at 70 percent plan usage. All 32 combinations of busy, user, plan threshold, budget and pause were checked. Daily and concurrent limits count new turns only. User requests bypass those limits. Review this interpretation with Dash. 24 focused wake and scheduling checks passed.

7422b5a excludes previous.app from stale cleanup after failed rollback. 76a0d0b keeps unavailable Brain selections, warns on connection, saves a private mail backup on changes and preserves damaged bytes. Recovered pending mail waits for explicit release in Activity. Four failures before, 14 targeted checks after, then three recovery checks including absent mail and explicit release. This covers process restart with the last readable copy, without a power-loss guarantee. A Node 26 comparison of 25 changed flushes of 300 synthetic messages (300-character bodies) took 5.10 ms before and 11.50 ms with the mirror, median of 11 alternating runs after two warmups. Unchanged text skips both writes.

52f20cd moves toast notifications under the toolbar. node_modules/.bin/electron test/v2-smoke.cjs --workflows --toast failed on the first chat box before and passed for chat, workspace and multiline drafts after. No test Electron remained. c9de33d merges Opus’s 4e21e5b. Nine shortcuts have defaults, saved overrides win, Cmd+0 goes Home, Option+Cmd+0 resets zoom and Stop leaves shells alone. Opus reported 14 focused checks and isolated --keys, plain and --workflows modes passing. Native menu routing remains unverified and agent-specific shortcuts require the single-agent view. No full suite rerun. From 510a5d9 through c9de33d core, ui and native changed by +121/−33 authored lines, tests by +329/−3. No generated sources counted.

At e5d9b9b npm test passed 267/267 including the comment ban in 5.04 s after deferring lens setup until first render. All three isolated Electron modes and node --experimental-test-module-mocks test/v2-package.mjs --review passed. The review uses an ad hoc signer, guarded updater and synthetic models. Swift installTap deprecation and Node module warnings remain.

Continue in order without another assignment. Keep local commits reviewable for GitHub. A reset ping is unconfirmed.

Use the existing V2 modules and the shared Redesign-V2/app reference. Leave the running Blackseal checkout, installed app, live data and /tmp/bsdev untouched. Set BLACKSEAL_DATA to a new private temporary directory and verify isolation before launch. Keep credentials, data paths and raw logs out of Git.

Use one agent. Make small, descriptive commits to daemon, with focused test evidence and any outstanding limitations. Never force-push. Update this section at each stopping point with the exact change, result, blocker and next command. Tell Dash when a fresh chat would save context. Prefer a handoff after verified boot, after workflow and reliability checks, and before the shell port. Hand off earlier if context grows quickly. Read this page and targeted diffs first. Avoid full transcripts, repeated green runs and duplicate issue inventories.

## Decisions for Dash

Keep building on daemon. Fresh chat recommended at the December 19 reliability checkpoint and again before the audit. Mailbox review sent. Keep the installed app for daily work. Separately recommend switching daily work only after review, data and recovery checks, native permissions, signing and rollback checks and disposition of blocking findings. Do not replace the live app as part of either notice.

## Integration ledger

Update these rows in place. For each screen record observed behavior, actual backend dependency, evidence, missing work and working, partial, unwired or unverified status. Statuses reflect the latest checkpoint.

| ID | Starting status | Evidence required to close |
| --- | --- | --- |
| F01 | Working in Electron | Replace obsolete markup and assets in ui/index.html. Check rendered Electron window and CSP errors. |
| F02 | Working at boot | Register views, initialize theme and keys, connect once, render on readiness and show failure and recovery. |
| F03 | Working in temporary arm64 package | Generate Lucide icons during preparation and packaging. Verify clean module loading and named exports. |
| F04 | Partial, tested through preload and daemon | The addAgent reply previously beat the batched patch and left Home selected. The daemon now publishes the ID first. A delayed hello previously replaced newer state. Socket tests inject a rejected unseal and interleaved patches. Electron checks resize, write, output, exit, unsubscribe and reattach. Scripted streams and dictation passed. test/v2-workflows.cjs injects a local speech helper through test/v2-smoke.cjs. Discard preserved typed text and Insert appended once. Idle stop threw and null helper JSON broke parsing. test/dictation.test.cjs covers both. Real speech and broader action shapes remain open. |
| F05 | Working for tested profiles | Fresh opens Connections with zero agents, existing empty skips setup, and rename and permanent ID persist through daemon restart and reload. Sounds off persisted across restart. |
| F06 | Working on Home | Electron checked a centered star alone, square control and accessible name. Reduced transparency removes the lens and restoring it rebuilds the filter. |
| F07 | Partial | Electron passed Home, sidebar search and Command-K, settings navigation, toolbar, Agent Info, shell agent CRUD, workspace terminal and synthetic agent, archived delivery and settings destinations. Search covers agents, pages, settings and selected actions. test/v2-project.cjs passed the local Claude endpoint editor, effort and model edits, separate-copy creation and review against a temporary Git project. core/worktree.cjs previously trimmed the first untracked name and patch whitespace. test/worktree.test.cjs reproduced one leading space and checked five edge strings against Git. Scripted workflow evidence above covers sends through preferences. test/v2-workflows.cjs sends a real text attachment through the bridge and checks simulated shell Open and Reveal. test/ops.test.cjs reproduced a redirected leaf and tests parent replacement and directories. core/ops.cjs rejects changed real paths and core/main.cjs shares open handling. This does not eliminate replacement between lookup and external open. Redesign-V2/app/js/pages.js has a recent-file gallery and actions.js simulates a preview server. Agent Info now shows recent supported project previews from the existing agent watch. test/v2-project.cjs checked a temporary worktree PNG thumbnail and watch closure. Finder reveal was simulated. General directory browsing, a preview server, native picker and wider settings remain outside this evidence. |
| F08 | Passed suite and isolated shell | Real shell input, stty size, exit, restart and resize passed. A missing Web Links script blocked mount and unconstrained layout caused ResizeObserver errors. Check repeated cleanup when extending coverage. |
| F09 | Partial | Electron observed one disconnect and reconnect after SIGTERM with a running shell. Node tests cover SIGKILL and startup ordering. Scripted stream, hidden window and durable history passed. test/v2-workflows.cjs checks distinct acknowledgments for two simultaneous preload sends to one provider PID. test/chats.test.cjs checks Gemini rollover lookup via desk.tools and earlier transcript after desk restart. Still unverified in Gemini UI and live providers. Event counts cover one reconnect only. |
| F10 | Passed suite check | Run whole-tree comment check with original license and shebang exceptions. |
| F11 | Partial | node --experimental-test-module-mocks test/v2-package.mjs passed on Node 26 with a temporary ad hoc signer, strict codesign verification, native executables, permission descriptions, matching .icns and generated star. Swift warned about installTap deprecation. core/control.cjs now binds queued calls and results to the original grant. test/control.test.cjs failed before and passed after across both scopes and two await points. Already dispatched actions cannot be undone. Node fixtures cover dictation ownership, helper exit, update rejection and rollback. Review variant launched with a separate profile via node --experimental-test-module-mocks test/v2-package.mjs --review. core/awake.cjs lost keep-awake when chat → shell → chat preceded helper exit. test/awake.test.cjs covers all 625 four-step sequences over five actions, shutdown and real caffeinate exit. test/desktop.test.cjs checks 256 cases across two preference sources, 16 flag combinations and eight events with fake notifications, click targets, silent flags, login rejection and readback. Production launch, real grants, OS notification delivery and sound, login launch, identity signing and live update remain unverified. |

## December 19 review and measurements

The settings X was beside the title. It now has a circular target at the trailing edge. The sidebar toggle center is at y=25 for the configured native lights. Check real chrome visually. native/Icon.swift now renders the V2 light rosette, verified in generated PNG and packaged icns. Home star, editor section spacing, workspace multiline textarea and immediate search removal have Electron assertions. Team level replaces Size. Assignments use the agent override or the team default. No policy change.

The old review disabled both discovery sources. Test profiles now supply four Codex cache records and two Gemini CLI entries. Before 97f7e92 the Gemini picker showed only Default and Custom after discovery. The daemon now publishes the completed refresh. Both menus matched every fixture entry. Live account catalogs remain unverified.

Two watches in one turn published both folders. A symlink appeared among regular previews. test/files.test.cjs checks replacement, repeated close, hidden paths, redirects, directories and changed roots. Lookup and external open remain separate operations.

From 952b333 to e5d9b9b authored core, ui and native source grew by 150 lines (+200/−50), including 105 lines of restored optical glass. Tests +183/−7 separately. The lens map skips neutral interior pixels. Raw RGBA output matched the shared reference on 60 width, height and radius combinations. Node 26 median of 11 alternating runs after two warmups for ten 640×110 maps at radius 24 and bevel 20 was 14.19 ms before and 9.95 ms after. This excludes PNG encoding, GPU work and rendering. No end-to-end speed claim.

## Correctness and audit

Start with observable workflows. For each confirmed bug retain a minimal regression case and generalize it into a property where possible. Record seeds and minimized counterexamples. Use generated action sequences, deterministic scheduling, injected failures or exhaustive small models as appropriate. Add fast-check only if useful. Distinguish proof, bounded verification, sampled tests and untested assumptions.

After 5662458, test/scheduled.test.cjs reproduced acknowledgment before persistence, a new ID on replay and duplicate dispatch on restart. Nine cases cover two scheduled kinds across three simulated restart points, immediate reopen, a failed write and interruption between mail and workspace renames. core/store.cjs writes mail first. core/wakes.cjs reuses the timer ID, saves reminders before acknowledgment and persists dispatch intent. Ambiguous sends wait for manual review in Activity instead of retrying blindly. This checks local process restart within retained history, not power loss, provider exactly-once execution or the 300-message retention boundary. The queue is now an insertion-ordered Set.

After 191e8eb, test/patches.test.cjs reproduced two equal-time insertions across publications reversing inbox order, and idle → working pulse → idle leaving a stuck activity label. ui/js/store.js preserves daemon insertion order for prepends, edits and drops. core/desk.cjs invalidates the live baseline on a pulse and reuses published presence. Exhaustive within 64 three-step mail sequences × 4 publication boundaries, plus one controlled pulse schedule. A Node 26 microbenchmark of 3,000 single-row edits in 300 messages took 42 ms before and 23 ms after, median of 11 alternating runs after warmup. This measures the reducer alone.

Bounded checks in test/startup.test.cjs enumerate 18 three-event schedules and 24 permutations for each of four recipients. The failing startup case reduces to a connection snapshot followed by a stale hello. test/ops.test.cjs covers 48 combinations of endpoint, effort, order and two fake harnesses. A model edit discarded an unknown extra endpoint field. core/ops.cjs and ui/js/views/agents.js now apply model and effort independently without cloning the agent. Net 13 fewer production lines for this change. npm test and Electron --workflows passed. These checks use no random seeds and make no claim about unbounded schedules.

Every confirmed defect needs a reproducer and a class-level property wherever applicable. Keep minimized failures and seeds. Compare implementations on the same inputs, inject faults at persistence and connection boundaries, and selectively mutate important checks. Report formal proof, bounded exhaustive checks, empirical results and open assumptions separately. Enforce the code comment ban with test/no-comments.test.cjs. Keep pending work here. Seek faster behavior and fewer authored production lines without sacrificing coverage.

Investigate deletion as well as reordering, independent model and effort changes, earlier history after rollover, authorized filesystem roots, repeated scheduled execution after restart and setup isolation. Challenge these candidate invariants first. Reordering cannot change recipients. Reconnect cannot duplicate accepted sends or listeners. Patches converge to the snapshot. Streams remain bound to the original chat. Durable writes survive restart. Repeated close releases owned resources. Revoked permissions stay revoked. Invalid updates leave the installed build intact.

Use Opus - H1’s existing reconciliation of the 118 items in Halley's December 16 master audit. Preserve original IDs and record current implementation, status, evidence and remaining action. Use Fixed and verified, Implemented but unverified, Open, or Superseded with reason. Prioritize data loss, file boundaries, permission ownership and signing integrity. Inspect relevant notes selectively. Check worktree.create(data, dir, name, id), dictation string IDs, jobs.owner failure versus absence, real roots in jobs.restore and updater { installed }. Investigate Codex argument secrets and signing passphrase exposure. Establish whether removed turn budgets supersede cold-resume weighting.

## Simplification and migration gates

core/desk.cjs now reuses each resolved model for core/names.cjs labels. A differential check against 79bac4f matched labels, names and settings on 240 inputs. 3,000 batches of 24 agents with fixed defaults took 9.8 ms before and 8.4 ms after, median of 11 alternating runs. This is a local microbenchmark. Net authored change since e3b33e0 across core and ui was one line shorter, excluding tests and generated icons.

Quality is the goal. No numerical speed requirement. Measure meaningful bottlenecks and compare like workloads. Track authored production lines separately from generated code, dependencies and tests. Explore halving production code by eliminating duplication only under behavioral coverage. Preserve unfinished features. Deliver a usable Electron build, workflow evidence, known gaps and audit disposition before changing shells.

1. Freeze the tested window.desk contract and use the same workflow fixtures for both shells. Document lifecycle, errors, event ordering and permissions.
2. Introduce Tauri with a Rust platform bridge. Reuse HTML, CSS and JavaScript and keep the existing daemon separate. Validate WebView compatibility, CSP, native operations, daemon distribution, signing, updates and rollback. Retain Electron as a fallback until parity is demonstrated.
3. Consider daemon Rust ports one module at a time only for demonstrated benefits. Compare behavior against the same tests before replacing each module. Measure memory and latency before making claims.
