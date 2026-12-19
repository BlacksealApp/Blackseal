# Electron integration and Rust roadmap

## Resume here

Boot checkpoint, December 19, 2026. Local daemon branch. aa779f6 preserved inherited edits, a075632 wired ui/index.html, ui/js/start.js, store, views, core/main.cjs, core/desk.cjs and icon preparation. 7539ab4 fixed test shutdown order and isolated agy. Automatic approval review rejected publishing unreviewed branch history. No push completed. Review the outbound history and obtain explicit publication approval before sending it.

Validation used Node 26.13.0. Run node scripts/icons.mjs then node_modules/.bin/electron test/v2-smoke.cjs. This uses an isolated temporary profile, real daemon and in-memory Keychain substitute. Locked startup and Retry, fresh Connections, settings navigation, agent patch via window.desk, accessible star and reload passed. Real Keychain was unavailable. Full node --test --test-timeout=30000 test/*.test.cjs passed 233/233 three times with sockets enabled. The earlier hang and terminal ENOTEMPTY were teardown failures. Shut down writers before removing homes and keep host provider probes out of tests.

Next run git status --short --branch in Blackseal-next. Start F04/F07 with a bounded comparison of view actions and registered handlers. Check sidebar palette, agent inspector and notification navigation first. Extend V2 smoke using real editor clicks, terminal I/O and daemon restart. Test existing empty profiles and reconnect ordering. Continue F09–F11, then reconcile Halley. No Rust work yet. Dash prioritizes efficient use of context and quality over numeric speed targets. Tell Dash explicitly when to switch chats.

Use the existing V2 modules and the shared Redesign-V2/app reference. Leave the running Blackseal checkout, installed app, live data and /tmp/bsdev untouched. Set BLACKSEAL_DATA to a new private temporary directory and verify isolation before launch. Keep credentials, data paths and raw logs out of Git.

Use one agent. Make small, descriptive commits to daemon, with focused test evidence and any outstanding limitations. Never force-push. Update this section at each stopping point with the exact change, result, blocker and next command. Tell Dash when a fresh chat would save context. Prefer a handoff after verified boot, after workflow and reliability checks, and before the shell port. Hand off earlier if context grows quickly. Read this page and targeted diffs first. Avoid full transcripts, repeated green runs and duplicate issue inventories.

## Integration ledger

Update these rows in place. For each screen record observed behavior, actual backend dependency, evidence, missing work and working, partial, unwired or unverified status. Statuses reflect the latest checkpoint.

| ID | Starting status | Evidence required to close |
| --- | --- | --- |
| F01 | Working in Electron | Replace obsolete markup and assets in ui/index.html. Check rendered Electron window and CSP errors. |
| F02 | Working at boot | Register views, initialize theme and keys, connect once, render on readiness and show failure and recovery. |
| F03 | Partial, packaging pending | Generate Lucide icons during preparation and packaging. Verify clean module loading and named exports. |
| F04 | Partial | Trace store through window.desk, preload, main, client and daemon. Test action shapes, permanent IDs, snapshots, patches, streams, unsubscribe, terminal I/O and dictation. Keep core/main.cjs and ui/index.html paths stable. |
| F05 | Partial, fresh and reload passed | Empty profile opens Connections with zero agents and no tour. Existing isolated profile retains settings and agents. |
| F06 | Working on Home | Inspect rendered Pick for Me control for star alone and accessible name. |
| F07 | Partial | Exercise home, sidebar, toolbar, composer, agent CRUD, effort/model endpoint preservation, sends, attachments, interruption, switching chats during work, provider failures, team mail, questions, replies, deliveries, archive, activity, workspace, terminal, notes, graph, files, folders, usage and settings. |
| F08 | Working in three suite runs | Capture complete terminal test failure and suite hang diagnostics before changing timing. Exercise input, resize, close and repeated cleanup. Run npm test at integration milestone. |
| F09 | Unverified | Test real provider streaming, simultaneous sends, window closure mid-turn, daemon kill and reconnect, listener counts, durable history, Gemini rollover and older chat lookup. |
| F10 | Passed suite check | Run whole-tree comment check with original license and shebang exceptions. |
| F11 | Unverified | Check microphone, dictation, Accessibility and revocation, notifications, sound, login launch, keep-awake, packaging, signing, update rejection and rollback in isolation. Record unavailable grants and untested paths. |

## Correctness and audit

Start with observable workflows. For each confirmed bug retain a minimal regression case and generalize it into a property where possible. Record seeds and minimized counterexamples. Use generated action sequences, deterministic scheduling, injected failures or exhaustive small models as appropriate. Add fast-check only if useful. Distinguish proof, bounded verification, sampled tests and untested assumptions.

Challenge these candidate invariants first. Reordering cannot change recipients. Reconnect cannot duplicate accepted sends or listeners. Patches converge to the snapshot. Streams remain bound to the original chat. Durable writes survive restart. Repeated close releases owned resources. Revoked permissions stay revoked. Invalid updates leave the installed build intact.

After integration reconcile the 118 items in Halley's December 16 master audit in one linked ledger. Preserve original IDs and record current implementation, status, evidence and remaining action. Use Fixed and verified, Implemented but unverified, Open, or Superseded with reason. Prioritize data loss, file boundaries, permission ownership and signing integrity. Inspect relevant notes selectively. Check worktree.create(data, dir, name, id), dictation string IDs, jobs.owner failure versus absence, real roots in jobs.restore and updater { installed }. Investigate Codex argument secrets and signing passphrase exposure. Establish whether removed turn budgets supersede cold-resume weighting.

## Simplification and migration gates

Quality is the goal. No numerical speed requirement. Measure meaningful bottlenecks and compare like workloads. Track authored production lines separately from generated code, dependencies and tests. Explore halving production code by eliminating duplication only under behavioral coverage. Preserve unfinished features. Deliver a usable Electron build, workflow evidence, known gaps and audit disposition before changing shells.

1. Freeze the tested window.desk contract and use the same workflow fixtures for both shells. Document lifecycle, errors, event ordering and permissions.
2. Introduce Tauri with a Rust platform bridge. Reuse HTML, CSS and JavaScript and keep the existing daemon separate. Validate WebView compatibility, CSP, native operations, daemon distribution, signing, updates and rollback. Retain Electron as a fallback until parity is demonstrated.
3. Consider daemon Rust ports one module at a time only for demonstrated benefits. Compare behavior against the same tests before replacing each module. Measure memory and latency before making claims.
