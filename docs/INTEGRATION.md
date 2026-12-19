# Electron integration and Rust roadmap

## Resume here

F04/F07 checkpoint, December 19, 2026. Local daemon branch from 08e24df. 42dfaa4 orders agent creation and connection events, 1df9b5c keeps model edits on the selected endpoint, a509fc8 fixes terminal loading, layout and reconnect, and 8a74059 wires search, Agent Info, read-only worktree review and notification navigation. Automatic approval review previously rejected publishing unreviewed history. No push completed. Review outbound history and obtain explicit publication approval first.

Node 26.13.0 with sockets enabled passed npm test, 237/237. The sandbox denies socket listen with EPERM. Both isolated Electron runs passed using a real daemon and in-memory Keychain substitute. Run node scripts/icons.mjs then node_modules/.bin/electron test/v2-smoke.cjs and node_modules/.bin/electron test/v2-smoke.cjs --existing-empty. These scripts create private temporary profiles. Native Keychain and OS notification delivery remain unverified.

Next run git status --short --branch in Blackseal-next. Continue F04/F07 with test/fakes.cjs, ui/js/chats.js and ui/js/views/compose.js. Exercise a fake Claude send through the real Electron composer, switch chats during streaming, then interrupt, fail and retry. Check IDs, drafts, listener counts, attachments and durable history. Follow with team mail, notes, graph, files and the remaining workflows below, then F09–F11 and Halley. Send Dash a mailbox message when hands-on testing is needed. Tell Dash explicitly to switch chats after workflow and reliability verification, earlier if context is growing quickly. Defer Rust until Electron is verified.

Use the existing V2 modules and the shared Redesign-V2/app reference. Leave the running Blackseal checkout, installed app, live data and /tmp/bsdev untouched. Set BLACKSEAL_DATA to a new private temporary directory and verify isolation before launch. Keep credentials, data paths and raw logs out of Git.

Use one agent. Make small, descriptive commits to daemon, with focused test evidence and any outstanding limitations. Never force-push. Update this section at each stopping point with the exact change, result, blocker and next command. Tell Dash when a fresh chat would save context. Prefer a handoff after verified boot, after workflow and reliability checks, and before the shell port. Hand off earlier if context grows quickly. Read this page and targeted diffs first. Avoid full transcripts, repeated green runs and duplicate issue inventories.

## Integration ledger

Update these rows in place. For each screen record observed behavior, actual backend dependency, evidence, missing work and working, partial, unwired or unverified status. Statuses reflect the latest checkpoint.

| ID | Starting status | Evidence required to close |
| --- | --- | --- |
| F01 | Working in Electron | Replace obsolete markup and assets in ui/index.html. Check rendered Electron window and CSP errors. |
| F02 | Working at boot | Register views, initialize theme and keys, connect once, render on readiness and show failure and recovery. |
| F03 | Partial, packaging pending | Generate Lucide icons during preparation and packaging. Verify clean module loading and named exports. |
| F04 | Partial, tested through preload and daemon | The addAgent reply previously beat the batched patch and left Home selected. The daemon now publishes the ID first. A delayed hello previously replaced newer state. Socket tests inject a rejected unseal and interleaved patches. Electron checks resize, write, output, exit, unsubscribe and reattach. Still verify chat streams, dictation and action shapes. |
| F05 | Working for tested profiles | Fresh opens Connections with zero agents, existing empty skips setup, and rename and permanent ID persist through daemon restart and reload. Verify nondefault settings persistence separately. |
| F06 | Working on Home | Inspect rendered Pick for Me control for star alone and accessible name. |
| F07 | Partial | Electron passed Home, sidebar search and Command-K, settings navigation, toolbar, Agent Info, shell agent CRUD, workspace terminal and synthetic agent, archived delivery and settings destinations. Search covers agents, pages, settings and selected actions. Worktree review and endpoint editor need UI tests. Verify sends, attachment and failure flows, team mail, questions, replies, archive, activity, notes, graph, files, folders, usage and settings writes. |
| F08 | Passed suite and isolated shell | Real shell input, stty size, exit, restart and resize passed. A missing Web Links script blocked mount and unconstrained layout caused ResizeObserver errors. Check repeated cleanup when extending coverage. |
| F09 | Partial | Electron observed one disconnect and reconnect after SIGTERM with a running shell. Node tests cover SIGKILL and startup ordering. Verify real provider streaming, simultaneous sends, window closure mid-turn, listener counts, durable history, Gemini rollover and older chat lookup. |
| F10 | Passed suite check | Run whole-tree comment check with original license and shebang exceptions. |
| F11 | Unverified | Check microphone, dictation, Accessibility and revocation, notifications, sound, login launch, keep-awake, packaging, signing, update rejection and rollback in isolation. Record unavailable grants and untested paths. |

## Correctness and audit

Start with observable workflows. For each confirmed bug retain a minimal regression case and generalize it into a property where possible. Record seeds and minimized counterexamples. Use generated action sequences, deterministic scheduling, injected failures or exhaustive small models as appropriate. Add fast-check only if useful. Distinguish proof, bounded verification, sampled tests and untested assumptions.

Bounded checks in test/startup.test.cjs enumerate 18 three-event schedules and 24 permutations for each of four recipients. The failing startup case reduces to a connection snapshot followed by a stale hello. test/ops.test.cjs covers 24 combinations of endpoint, effort and update order with a fake Claude harness. These checks use no random seeds and make no claim about unbounded schedules.

Challenge these candidate invariants first. Reordering cannot change recipients. Reconnect cannot duplicate accepted sends or listeners. Patches converge to the snapshot. Streams remain bound to the original chat. Durable writes survive restart. Repeated close releases owned resources. Revoked permissions stay revoked. Invalid updates leave the installed build intact.

After integration reconcile the 118 items in Halley's December 16 master audit in one linked ledger. Preserve original IDs and record current implementation, status, evidence and remaining action. Use Fixed and verified, Implemented but unverified, Open, or Superseded with reason. Prioritize data loss, file boundaries, permission ownership and signing integrity. Inspect relevant notes selectively. Check worktree.create(data, dir, name, id), dictation string IDs, jobs.owner failure versus absence, real roots in jobs.restore and updater { installed }. Investigate Codex argument secrets and signing passphrase exposure. Establish whether removed turn budgets supersede cold-resume weighting.

## Simplification and migration gates

Quality is the goal. No numerical speed requirement. Measure meaningful bottlenecks and compare like workloads. Track authored production lines separately from generated code, dependencies and tests. Explore halving production code by eliminating duplication only under behavioral coverage. Preserve unfinished features. Deliver a usable Electron build, workflow evidence, known gaps and audit disposition before changing shells.

1. Freeze the tested window.desk contract and use the same workflow fixtures for both shells. Document lifecycle, errors, event ordering and permissions.
2. Introduce Tauri with a Rust platform bridge. Reuse HTML, CSS and JavaScript and keep the existing daemon separate. Validate WebView compatibility, CSP, native operations, daemon distribution, signing, updates and rollback. Retain Electron as a fallback until parity is demonstrated.
3. Consider daemon Rust ports one module at a time only for demonstrated benefits. Compare behavior against the same tests before replacing each module. Measure memory and latency before making claims.
