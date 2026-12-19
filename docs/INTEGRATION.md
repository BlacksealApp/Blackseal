# Electron integration and Rust roadmap

## Resume here

December 19, 2026. In Blackseal-next run git status --short --branch then git log -4 --oneline. Continue autonomously, one agent. No pushes. Automatic approval review rejected unreviewed publication earlier. Node 26.13.0 needs sockets enabled. Run node scripts/icons.mjs then node_modules/.bin/electron test/v2-smoke.cjs with no flag, --existing-empty or --workflows. These tests use a new private profile and in-memory Keychain. --workflows runs a scripted local provider through real Electron and daemon processes. Never use live credentials. Rust stays deferred. Tell Dash when a new chat is due.

Through c211e23 boot, CRUD, terminal, navigation and reconnect passed. 0ab09fe restored the missing transcript module, fixed layout and cross-chat draft loss and tested six response orders. --workflows passed stream, chat switch, interrupted turn, failed provider retry, pasted file, bridge question, reply, delivery, archive and restore, Home assignment, Activity, weekly Usage, note create, rename and save, map, settings and project switching. The directory dialog is a fixture. Note conflict recovery, serialized saves and vault boundary tests passed.

## Task queue

December 19 checkpoint. 2e591f1 completed the pending changes after dd5183d. test/v2-smoke.cjs and test/v2-workflows.cjs passed --workflows --demo including close-to-hide during a reply, unsent draft reload, saved sound preference and earlier chat replay after daemon restart. Five local captures, no live provider. main at 8de76eb is an ancestor. Leave unrelated recovery edits and uploads there alone.

1. F09 scripted checks passed after 2e591f1. test/v2-workflows.cjs and test/v2-provider.cjs observed one disconnect/reconnect and two distinct acknowledgments for two simultaneous preload sends to one PID. test/chats.test.cjs and test/fakes.cjs verify Gemini rollover lookup via desk.tools and old transcript after desk restart. npm test passed 241/241. Packaging test committed in 0a12edb.
2. F03/F04/F07/F11. Endpoint editor and worktree review passed. Review delivered to Dash’s mailbox for UI feedback after 0a0c907. test/v2-package.mjs --review via node --experimental-test-module-mocks verified a separate ad hoc arm64 build. test/v2-review.cjs checked profile isolation, update refusal, chat, Inbox answer and note save. Six workflow captures from --workflows --demo. npm test passed 257/257 including the comment ban. Next simplify configuration under property checks, then check file delivery and remaining F11 paths. Cover the remaining screen and native paths below. Fix observed failures with regressions. Run npm test. Demonstrate workflows and send Dash an isolated build and short checklist by mailbox when hands-on testing is needed.
3. Reconcile Halley’s 118 IDs once, then apply the migration gates below. Keep permanent IDs and core/main.cjs and ui/index.html paths. No separate search system or prototype rewrite.

Continue in order without another assignment. Keep local commits reviewable for GitHub. Give Dash a concise fresh-chat prompt after reliability checks or sooner if context is tight. A reset ping is unconfirmed.

Use the existing V2 modules and the shared Redesign-V2/app reference. Leave the running Blackseal checkout, installed app, live data and /tmp/bsdev untouched. Set BLACKSEAL_DATA to a new private temporary directory and verify isolation before launch. Keep credentials, data paths and raw logs out of Git.

Use one agent. Make small, descriptive commits to daemon, with focused test evidence and any outstanding limitations. Never force-push. Update this section at each stopping point with the exact change, result, blocker and next command. Tell Dash when a fresh chat would save context. Prefer a handoff after verified boot, after workflow and reliability checks, and before the shell port. Hand off earlier if context grows quickly. Read this page and targeted diffs first. Avoid full transcripts, repeated green runs and duplicate issue inventories.

## Decisions for Dash

Keep building on daemon. Tell Dash to hand off after the remaining integration checks, before the audit or earlier if context is tight. Mailbox review sent. Keep the installed app for daily work. Separately recommend switching daily work only after review, data and recovery checks, native permissions, signing and rollback checks and disposition of blocking findings. Do not replace the live app as part of either notice.

## Integration ledger

Update these rows in place. For each screen record observed behavior, actual backend dependency, evidence, missing work and working, partial, unwired or unverified status. Statuses reflect the latest checkpoint.

| ID | Starting status | Evidence required to close |
| --- | --- | --- |
| F01 | Working in Electron | Replace obsolete markup and assets in ui/index.html. Check rendered Electron window and CSP errors. |
| F02 | Working at boot | Register views, initialize theme and keys, connect once, render on readiness and show failure and recovery. |
| F03 | Working in temporary arm64 package | Generate Lucide icons during preparation and packaging. Verify clean module loading and named exports. |
| F04 | Partial, tested through preload and daemon | The addAgent reply previously beat the batched patch and left Home selected. The daemon now publishes the ID first. A delayed hello previously replaced newer state. Socket tests inject a rejected unseal and interleaved patches. Electron checks resize, write, output, exit, unsubscribe and reattach. Still verify chat streams, dictation and action shapes. |
| F05 | Working for tested profiles | Fresh opens Connections with zero agents, existing empty skips setup, and rename and permanent ID persist through daemon restart and reload. Sounds off persisted across restart. |
| F06 | Working on Home | Inspect rendered Pick for Me control for star alone and accessible name. |
| F07 | Partial | Electron passed Home, sidebar search and Command-K, settings navigation, toolbar, Agent Info, shell agent CRUD, workspace terminal and synthetic agent, archived delivery and settings destinations. Search covers agents, pages, settings and selected actions. test/v2-project.cjs passed the local Claude endpoint editor, effort and model edits, separate-copy creation and review against a temporary Git project. core/worktree.cjs previously trimmed the first untracked name and patch whitespace. test/worktree.test.cjs reproduced one leading space and checked five edge strings against Git. Scripted workflow evidence above covers sends through preferences. Standalone file browsing, native picker and wider settings remain. |
| F08 | Passed suite and isolated shell | Real shell input, stty size, exit, restart and resize passed. A missing Web Links script blocked mount and unconstrained layout caused ResizeObserver errors. Check repeated cleanup when extending coverage. |
| F09 | Partial | Electron observed one disconnect and reconnect after SIGTERM with a running shell. Node tests cover SIGKILL and startup ordering. Scripted stream, hidden window and durable history passed. Concurrent and Gemini evidence above. Still unverified in Gemini UI and live providers. Event counts cover one reconnect only. |
| F10 | Passed suite check | Run whole-tree comment check with original license and shebang exceptions. |
| F11 | Partial | node --experimental-test-module-mocks test/v2-package.mjs passed on Node 26 with a temporary ad hoc signer, strict codesign verification, native executables, permission descriptions, matching .icns and generated star. Swift warned about installTap deprecation. core/control.cjs now binds queued calls and results to the original grant. test/control.test.cjs failed before and passed after across both scopes and two await points. Already dispatched actions cannot be undone. npm test passed 245/245. Node fixtures cover dictation ownership, helper exit, update rejection and rollback. Review variant launched. Production-profile launch, real grants, notifications, sound, login launch, keep-awake, identity signing and live update remain unverified. |

## Correctness and audit

Start with observable workflows. For each confirmed bug retain a minimal regression case and generalize it into a property where possible. Record seeds and minimized counterexamples. Use generated action sequences, deterministic scheduling, injected failures or exhaustive small models as appropriate. Add fast-check only if useful. Distinguish proof, bounded verification, sampled tests and untested assumptions.

After 5662458, test/scheduled.test.cjs reproduced acknowledgment before persistence, a new ID on replay and duplicate dispatch on restart. Nine cases cover two scheduled kinds across three simulated restart points, immediate reopen, a failed write and interruption between mail and workspace renames. core/store.cjs writes mail first. core/wakes.cjs reuses the timer ID, saves reminders before acknowledgment and persists dispatch intent. Ambiguous sends wait for manual review in Activity instead of retrying blindly. This checks local process restart within retained history, not power loss, provider exactly-once execution or the 300-message retention boundary. The queue is now an insertion-ordered Set.

After 191e8eb, test/patches.test.cjs reproduced two equal-time insertions across publications reversing inbox order, and idle → working pulse → idle leaving a stuck activity label. ui/js/store.js preserves daemon insertion order for prepends, edits and drops. core/desk.cjs invalidates the live baseline on a pulse and reuses published presence. Exhaustive within 64 three-step mail sequences × 4 publication boundaries, plus one controlled pulse schedule. A Node 26 microbenchmark of 3,000 single-row edits in 300 messages took 42 ms before and 23 ms after, median of 11 alternating runs after warmup. This measures the reducer alone.

Bounded checks in test/startup.test.cjs enumerate 18 three-event schedules and 24 permutations for each of four recipients. The failing startup case reduces to a connection snapshot followed by a stale hello. test/ops.test.cjs covers 24 combinations of endpoint, effort and update order with a fake Claude harness. These checks use no random seeds and make no claim about unbounded schedules.

Every confirmed defect needs a reproducer and a class-level property wherever applicable. Keep minimized failures and seeds. Compare implementations on the same inputs, inject faults at persistence and connection boundaries, and selectively mutate important checks. Report formal proof, bounded exhaustive checks, empirical results and open assumptions separately. Enforce the code comment ban with test/no-comments.test.cjs. Keep pending work here. Seek faster behavior and fewer authored production lines without sacrificing coverage.

Investigate deletion as well as reordering, independent model and effort changes, earlier history after rollover, authorized filesystem roots, repeated scheduled execution after restart and setup isolation. Challenge these candidate invariants first. Reordering cannot change recipients. Reconnect cannot duplicate accepted sends or listeners. Patches converge to the snapshot. Streams remain bound to the original chat. Durable writes survive restart. Repeated close releases owned resources. Revoked permissions stay revoked. Invalid updates leave the installed build intact.

After integration reconcile the 118 items in Halley's December 16 master audit in one linked ledger. Preserve original IDs and record current implementation, status, evidence and remaining action. Use Fixed and verified, Implemented but unverified, Open, or Superseded with reason. Prioritize data loss, file boundaries, permission ownership and signing integrity. Inspect relevant notes selectively. Check worktree.create(data, dir, name, id), dictation string IDs, jobs.owner failure versus absence, real roots in jobs.restore and updater { installed }. Investigate Codex argument secrets and signing passphrase exposure. Establish whether removed turn budgets supersede cold-resume weighting.

## Simplification and migration gates

Quality is the goal. No numerical speed requirement. Measure meaningful bottlenecks and compare like workloads. Track authored production lines separately from generated code, dependencies and tests. Explore halving production code by eliminating duplication only under behavioral coverage. Preserve unfinished features. Deliver a usable Electron build, workflow evidence, known gaps and audit disposition before changing shells.

1. Freeze the tested window.desk contract and use the same workflow fixtures for both shells. Document lifecycle, errors, event ordering and permissions.
2. Introduce Tauri with a Rust platform bridge. Reuse HTML, CSS and JavaScript and keep the existing daemon separate. Validate WebView compatibility, CSP, native operations, daemon distribution, signing, updates and rollback. Retain Electron as a fallback until parity is demonstrated.
3. Consider daemon Rust ports one module at a time only for demonstrated benefits. Compare behavior against the same tests before replacing each module. Measure memory and latency before making claims.
