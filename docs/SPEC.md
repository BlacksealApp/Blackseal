# Specification

Each invariant has an id, a statement and one evidence label: Proved (Verus), Proved model (Lean), Property tested, Counterexample found, Assumed. Correct the statement here before fixing a bug. I1 to I12 are listed in `docs/RUST.md` and move here as they are settled. `test/contract.test.cjs` runs against every service listed in `test/services.cjs`, so the Rust service must pass the same properties.

| Id | Statement | Evidence |
|---|---|---|
| S1 | A record stream is split only at `\n`. Every JSON object in it is delivered once, in order, for any text inside it and any chunking. Lines that are not JSON objects are skipped. | Property tested: `test/lines.test.cjs` |
| S2 | The bridge answers every request that has an id exactly once. Replies may arrive in any order. No input line stops it. | Property tested on both bridges: `test/lines.test.cjs` |
| S3 | The bridge passes arguments to the service unchanged. Arguments that are not an object become `{}`. | Tested by example on both bridges: `test/bridge.test.cjs` |
| S4 | A bridge call always ends: with the service's reply, "Session closed", or "Blackseal timed out" after 90 seconds without data. | Reply and close tested by example. The timeout is Assumed. |
| S5 | Both bridges offer the same tools. | Holds by construction: both read `core/bridge-tools.json` |
| S6 | Every module in `core` is loaded by something. | Tested: `test/modules.test.cjs` |
| S7 | Every class in the styles is used by the interface. | Tested: `test/styles.test.cjs` |
| S8 | An endless animation advances only from the shared 10 Hz clock, never on its own. | Tested: `test/motion.test.cjs` |
| S9 | The service answers every request that has an id exactly once, whatever else arrives on the connection. | Property tested: `test/contract.test.cjs` |
| S10 | A message that is not a JSON object closes the connection it came from. It never stops the service or another connection. | Property tested: `test/contract.test.cjs` |
| S11 | A usage scan gives the same totals whether it starts from nothing, from a saved position or from a damaged cache, after logs are appended to, cut short, replaced or deleted. A message id is counted once, at its first place in path order. Totals for an hour do not depend on the window asked for. | Property tested, Rust against JavaScript: `test/usage-scan.test.cjs` |
| S12 | Provider logs are only appended to or replaced. An edit in the middle that keeps the last 64 bytes read is not noticed. | Assumed |
| I3 | A window that applies every state, live and mail event holds the same state as a fresh snapshot. | Property tested: `test/contract.test.cjs`. Chat event streams are not covered yet |
| I7 | A change is saved before the service answers it, so an answered change survives the service being killed. If it cannot be saved, the answer is an error. | Property tested for process death: `test/contract.test.cjs`. Power loss is Assumed |

## Counterexamples found

| Broke | What happened | Fixed |
|---|---|---|
| S1 | A reply containing U+2028 or U+2029 was cut in two and dropped, because Node's line reader also splits there | 2026-12-20 |
| S2 | A `null` line stopped the bridge. A request containing U+2028 never got an answer | 2026-12-20 |
| S6 | `core/wallpaper.cjs` was called but never loaded, so the Windows wallpaper failed silently | 2026-12-20 |
| S8 | Endless animations redrew the window on every frame | 2026-12-20 |
| S11 | The order of files on disk decided which copy of a repeated message was counted, and a repeated Codex total was counted again when the first copy fell before the window | 2026-12-20 |
| S9, S10 | A `null` message threw inside the service, and the requests behind it in the same chunk were never answered | 2026-12-20 |
| I7 | Changes were answered up to 150 ms before they were saved, so killing the service lost them | 2026-12-20 |
