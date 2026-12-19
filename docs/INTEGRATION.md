# Electron integration and Rust roadmap

## Resume here

Planning checkpoint, December 19, 2026. The daemon branch started this pass at d35c3f4. Only this plan has been added. No integration tests have run in this pass. The inherited V2 modules, backend changes, staged deletions and tests are still local to Blackseal-next. A clone of the planning commit alone cannot reproduce that work.

Next, run git status --short --branch in Blackseal-next. Review the inherited files for credentials, private data and generated artifacts, then checkpoint the intended source and tests separately before editing. Preserve everything else locally. Inspect settings, then wire startup. Use the existing V2 modules and the shared Redesign-V2/app reference. Leave the running Blackseal checkout, installed app, live data and /tmp/bsdev untouched. Set BLACKSEAL_DATA to a new private temporary directory and verify isolation before launch. Keep credentials, data paths and raw logs out of Git.

Use one agent. Push small, descriptive commits to daemon, with focused test evidence and any outstanding limitations. Never force-push. Update this section at each stopping point with the exact change, result, blocker and next command. Tell Dash when a fresh chat would save context. Prefer a handoff after verified boot, after workflow and reliability checks, and before the shell port. Hand off earlier if context grows quickly. Read this page and targeted diffs first. Avoid full transcripts, repeated green runs and duplicate issue inventories.

## Integration ledger

Update these rows in place. For each screen record observed behavior, actual backend dependency, evidence, missing work and working, partial, unwired or unverified status. Initial statuses come from the handoff.

| ID | Starting status | Evidence required to close |
| --- | --- | --- |
| F01 | Unwired | Replace obsolete markup and assets in ui/index.html. Check rendered Electron window and CSP errors. |
| F02 | Unwired | Register views, initialize theme and keys, connect once, render on readiness and show failure and recovery. |
| F03 | Unwired | Generate Lucide icons during preparation and packaging. Verify clean module loading and named exports. |
| F04 | Unverified | Trace store through window.desk, preload, main, client and daemon. Test action shapes, permanent IDs, snapshots, patches, streams, unsubscribe, terminal I/O and dictation. Keep core/main.cjs and ui/index.html paths stable. |
| F05 | Unverified | Empty profile opens Connections with zero agents and no tour. Existing isolated profile retains settings and agents. |
| F06 | Unverified | Inspect rendered Pick for Me control for star alone and accessible name. |
| F07 | Unverified | Exercise home, sidebar, toolbar, composer, agent CRUD, effort/model endpoint preservation, sends, attachments, interruption, switching chats during work, provider failures, team mail, questions, replies, deliveries, archive, activity, workspace, terminal, notes, graph, files, folders, usage and settings. |
| F08 | Partial | Capture complete terminal test failure and suite hang diagnostics before changing timing. Exercise input, resize, close and repeated cleanup. Run npm test at integration milestone. |
| F09 | Unverified | Test real provider streaming, simultaneous sends, window closure mid-turn, daemon kill and reconnect, listener counts, durable history, Gemini rollover and older chat lookup. |
| F10 | Unverified | Run whole-tree comment check with original license and shebang exceptions. |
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
