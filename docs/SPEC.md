# Specification

The JavaScript service this file compares with was removed after the move to Rust. Its answers are kept in `crates/blackseal/tests/recorded/`; `test/modules.test.cjs` and `core/wallpaper.cjs` below name files that no longer exist.

Each invariant has an id, a statement and one evidence label: Proved (Verus), Proved model (Lean), Property tested, Counterexample found, Assumed. Correct the statement here before fixing a bug. I1 to I12 are listed in `docs/RUST.md` and move here as they are settled. `test/contract.test.cjs` runs against every service listed in `test/services.cjs`, so the Rust service must pass the same properties.

| Id | Statement | Evidence |
|---|---|---|
| S1 | A record stream is split only at `\n`. Every JSON object in it is delivered once, in order, for any text inside it and any chunking. Lines that are not JSON objects are skipped. | Property tested: `test/bridge.test.cjs` |
| S2 | The bridge answers every request that has an id exactly once. Replies may arrive in any order. No input line stops it. | Property tested on both bridges: `test/bridge.test.cjs` |
| S3 | The bridge passes arguments to the service unchanged. Arguments that are not an object become `{}`. | Tested by example on both bridges: `test/bridge.test.cjs` |
| S4 | A bridge call always ends: with the service's reply, "Session closed", or "Blackseal timed out" after 90 seconds without data. | Reply and close tested by example. The timeout is Assumed. |
| S5 | Both bridges offer the same tools. | Holds by construction: both read `crates/blackseal/src/bridge-tools.json` |
| S6 | Every module in `core` is loaded by something. | Tested: `test/modules.test.cjs` |
| S7 | Every class in the styles is used by the interface. | Tested: `test/styles.test.cjs` |
| S8 | An endless animation either only turns a layer, which the system draws without redrawing the page, or advances from the shared 30 Hz clock. | Tested: `test/motion.test.cjs` |
| S9 | The service answers every request that has an id exactly once, whatever else arrives on the connection. | Property tested: `test/contract.test.cjs` |
| S10 | A message that is not a JSON object closes the connection it came from. It never stops the service or another connection. | Property tested: `test/contract.test.cjs` |
| S11 | A usage scan gives the same totals whether it starts from nothing, from a saved position or from a damaged cache, after logs are appended to, cut short, replaced or deleted. A message id is counted once, at its first place in path order. Totals for an hour do not depend on the window asked for. | Property tested, Rust against JavaScript: `crates/blackseal/tests/logs.rs` |
| S12 | Provider logs are only appended to or replaced. An edit in the middle that keeps the last 64 bytes read is not noticed. | Assumed |
| S14 | Opening the workspace never loses saved data. A file that cannot be read stops the start and stays in place. A damaged file is copied aside, and its backup is back on disk before the start goes on. | Tested on both: `store.rs`, `crates/blackseal/src/store.rs` |
| S15 | A file in a credential folder, a `.env` file or folder, or a session ticket is never sent, previewed or indexed, however its path is spelled. A copy or hard link under another name is not noticed. | Tested on both: `files.rs`, `crates/blackseal/src/files.rs`. The second sentence is Assumed |
| S16 | An attached file keeps its own name. A file already in the project stays where it is; anything else is copied to a private folder. | Tested on both: `files.rs`, `crates/blackseal/src/files.rs` |
| S17 | A merge brings in exactly the commit that was rebased and checked, from the agent's own branch, and a failed one loses no commit. A deleted worktree folder comes back from its branch. | Tested on both: `worktree.rs`, `crates/blackseal/src/worktree.rs` |
| S18 | Writing a note without its rev never replaces or doubles a note of that name. With its rev, it replaces only the version that was read. | Tested on both: `brain.rs`, `crates/blackseal/src/brain.rs` |
| S19 | Code search covers every tracked source file under 256 KB, except hidden, ignored, secret, vendored, built, generated and minified ones. | Tested on both: `code_index.rs`, `crates/blackseal/src/code_index.rs` |
| S20 | Text shortened for a chat row or a transcript never splits a surrogate pair. | Tested on both by example: `chat/tests.rs`, `test/transcript.test.cjs` |
| S21 | An agent can have any role name. Picking an agent reads it as plain text unless it is a built-in role. | Tested on both by example: `crates/blackseal/tests/decisions.rs`, `crates/blackseal/src/pick.rs` |
| S22 | A reset date without a year means the next day with that date, Feb 29 included. | Tested on both by example: `crates/blackseal/tests/decisions.rs`, `crates/blackseal/src/recover.rs` |
| S23 | A damaged row in the saved limit history or model list costs that row, never the rest of the file or the start of the service. | Tested on both: `crates/blackseal/tests/usage_group.rs`, `crates/blackseal/tests/usage_group.rs`, `crates/blackseal/tests/usage_group.rs` |
| S24 | A count or amount that has the wrong type is not guessed at: a token count is 0, a budget is refused. | Tested on both: `crates/blackseal/tests/usage_group.rs`, `crates/blackseal/tests/usage_group.rs`, `crates/blackseal/tests/usage_group.rs` |
| S25 | A shortcut names only listed keys and actions. Any other word is refused, including names every JavaScript object has. | Tested on both: `test/keybinds.test.cjs`, `crates/blackseal/src/keybinds.rs` |
| S26 | A damaged MCP config, or a damaged server in one, costs only that server. The rest are still offered. | Tested on both: `crates/blackseal/tests/agents.rs`, `crates/blackseal/src/providers.rs` |
| S27 | Starting an agent takes time. If it was deleted, given other work or lost its conversation meanwhile, the start fails and leaves no process. | Tested on both: `test/contract.test.cjs` |
| I1 | Reconnecting never repeats an accepted send. The window never sends a call again by itself; a send whose connection closes after the service read it reaches the provider once. | Property tested: `test/contract.test.cjs`. Proved model: `proofs/Sends.lean`, which also shows that resending would repeat |
| I2 | A message sent to a chat is either given to its agent once or returned to the user, never both. | Property tested for Codex against a random fake server: `chat/tests.rs`. Claude and Antigravity by example. |
| I2 | An automatic message is marked on disk before it is sent, so it reaches its agent at most once, plus once for each time the user releases it. After a crash during delivery it is held, not sent again. | Proved model: `proofs/Letters.lean`. Crash tested on both: `test/service-chats.test.cjs`. Assumed: a provider that ended without echoing a message did not act on it |
| I3 | A window that applies every state, live and mail event holds the same state as a fresh snapshot. A window that applies a chat's events above the `seq` it opened at holds the same transcript as a fresh `openChat`. | Property tested: `test/contract.test.cjs` |
| I5 | Automatic turns never exceed the concurrency limit, delegation nests at most 2 deep, and nothing runs without a letter someone or some rule created: at most 8 turns per letter, counting 3 retries and the returned result. | Proved model: `proofs/Wakes.lean`. An agent that keeps creating reminders, delegations or handoffs counts as new work and is not bounded. Turns the user starts are not counted, and the limit is assumed not to be lowered midway |
| I6 | Handed off work belongs to the old conversation, the handoff message or the new conversation, never two, and one handoff opens at most one conversation. | Proved model: `proofs/Handoff.lean`. By example on both: `test/service-chats.test.cjs`. Assumed: the user does not keep working in the old conversation meanwhile |
| I7 | A change is saved before the service answers it, so an answered change survives the service being killed. If it cannot be saved, the answer is an error. | Property tested for process death: `test/contract.test.cjs`. Power loss is Assumed |
| S13 | Each chat numbers its events from 1 with no gap or repeat. A window that sees a gap opens the chat again. | Property tested: `test/contract.test.cjs` |

## Service protocol

Both services must keep this until phase 7, so either can open the same data and rollback stays possible.

| Id | Statement | Evidence |
|---|---|---|
| P1 | The window talks to the service over `daemon.sock` in the data folder. Each message is one JSON object on one line, split as in S1. A line over 120 MB closes the connection. | Tested: `wire.rs` |
| P2 | The first message must be `{hello: {token}}` with the token in `daemon.key`, within 5 seconds. Otherwise the service sends `{refused}` and closes. Then it sends `{welcome: {protocol, build, pid, sealed, state}}`. | Tested by example: `test/service-ops.test.cjs` |
| P3 | A request is `{id, op, args}`. The answer is `{id, result}` or `{id, error}` with a sentence for Dash. A request without `id` gets no answer. Arguments that are not an object become `{}`. An unknown `op` is an error. | Property tested: S9 |
| P4 | The service sends `{event, value}` to every window. `state` is merged into the top level, `live` replaces one agent's live entry, `mail` is `{set, drop}`, `chat` is `{agent, chat, seq, at, kind, value}` and applies through `ui/js/transcript.js`. The rest are notices that change no state. | Property tested: I3 |
| P5 | The service asks with `{ask, kind, ...}`. The window answers `{answer, value}`. No answer in 5 minutes, or the window closing, counts as an error. | Answers tested by example through a desk: `test/service-chats-more.test.cjs`, `crates/app/src/mac.rs`. The timeout and closing are Assumed |
| P6 | A window from a different build asks the service to `retire` with the same `protocol`, or to `shutdown` with a different one. A retiring service closes once no agent is working, and the window starts the new one. | Tested by example: "an idle background service is replaced when the app's code changes" in `test/service-ops.test.cjs` |
| P7 | The tool socket takes one call per connection, at most 2 MB, and answers with one MCP result: text content, `isError` on failure. | Tested on both bridges: `test/bridge.test.cjs` |
| P8 | One service owns a data folder. It holds an exclusive lock on `daemon.lock` from before it touches the socket until its files are gone. A second service waits up to 10 seconds for the lock and leaves as soon as the owner answers. | Property tested on both services: `test/contract.test.cjs`. Windows relies on named pipes being exclusive and is Assumed |

Operations live in `service/ops.rs` in three groups. Reads change nothing and save nothing. Live operations act on running processes and terminals. Changes are saved before the answer (I7) and then sent to every window as events (I3). `test/contract.test.cjs` lists the changes it drives; any new operation joins that list.

## Saved files

The data folder is `~/Library/Application Support/Blackseal`. Formats do not change before phase 7.

| File | Holds | Rules |
|---|---|---|
| `workspace.json` | Agents (`panes`), settings, prefs, docket, roles, servers, chat records | Written whole to a temporary file, then renamed. Copied to `.backup` at each start. A damaged file is kept as `workspace.damaged-<time>.json` and the backup is used |
| `window.json` | A copy of the window's own settings (theme, panels, drafts), an object of strings, for the Tauri window to start from | Written by the last Electron app when the page loads and when the window loses focus or hides, if changed. Written whole, then renamed |
| `mail.json`, `mail.json.backup` | The newest 300 letters | Same writes. Damaged rows are kept in `mail.damaged-<id>.json`; good rows from both are merged. Recovered wakes are held, not sent |
| `daemon.json`, `daemon.key`, `daemon.sock`, `daemon.log`, `daemon.lock` | Running service, window token, socket, log, owner's lock | Token and saved files are mode 600 |
| `chats/antigravity/<session>.jsonl` | Antigravity transcripts | Appended |
| `claude-limits.json`, `gemini-limits.json`, `gemini-usage.jsonl`, `limit-history.json`, `openrouter-budget.json`, `usage-cache` | Usage and limits | `usage-cache` may be lost or damaged at any time (S11) |
| `search-index/history` | History index: offsets and metadata, never message text | May be lost or damaged at any time (H1) |
| `Organization/` | Notes, roles and agent instructions | Plain Markdown that Dash may edit |

Power loss is Assumed: files are renamed into place but not flushed to disk.

## History

`blackseal history` answers `list`, `search` and `read` over provider logs.

| Id | Statement | Evidence |
|---|---|---|
| H1 | Rust lists, searches and reads exactly what JavaScript does, after any appends (including a half-written line), edits, deletions and a lost or damaged index. | Property tested, Rust against JavaScript: `crates/blackseal/tests/logs.rs`. Same results on Dash's real logs for every query tried |
| H2 | Filters have no false negatives. A chat skipped by the word filter or the saved index has no match, so filtered and unfiltered searches agree. | Property tested on both: `crates/blackseal/tests/logs.rs` |
| H3 | The word scanner finds the same words, positions and lengths as splitting the text, counted in UTF-16 units as JavaScript does. | Property tested: `ruler_matches_plain_slicing_and_words` in `crates/blackseal/src/text.rs` |
| H4 | The quick ranker gives the same score, to the bit, and the same snippet as the plain ranker. | Property tested: `quick_ranking_matches_plain_ranking` in `crates/blackseal/src/history.rs` |
| H5 | A read of `(at, wanted)` returns exactly bytes `[at, at + wanted)` of the log, or nothing if the log is shorter. | Property tested through H1 |
| H6 | A snippet window scores the words of its own text. A word cut by either edge of the window counts as the part inside it, as in JavaScript. | Property tested through H4 |
| H7 | A log that changed is read again: a different device, inode, size, or modified or change time in nanoseconds. | Property tested: `crates/blackseal/tests/logs.rs`. Where change time is missing, a same-size edit that keeps the modified time is Assumed not to happen (S12) |

Deliberate differences from JavaScript: Rust has no 200 MB limit per log and no 4 MB limit per line. A lone surrogate in a log becomes U+FFFD in Rust, where JavaScript keeps it.

## Counterexamples found

| Broke | What happened | Fixed |
|---|---|---|
| S1 | A reply containing U+2028 or U+2029 was cut in two and dropped, because Node's line reader also splits there | 2026-12-20 |
| S2 | A `null` line stopped the bridge. A request containing U+2028 never got an answer | 2026-12-20 |
| S6 | `core/wallpaper.cjs` was called but never loaded, so the Windows wallpaper failed silently | 2026-12-20 |
| S8 | Endless animations redrew the window on every frame | 2026-12-20 |
| S8 | The shared clock ran at 10 Hz, so the working ring looked laggy | 2026-12-21 |
| S8 | The working ring moved a dash along its outline, which redrew the page on every step however slow the clock | 2026-12-21 |
| S14 | After a recovery the workspace existed only in memory, so a service killed before the next save started empty, ignoring the backup | 2026-12-21 |
| S14 | Any read error, such as too many open files, counted as damage: the workspace was renamed and the service could start empty | 2026-12-21 |
| S15 | `~/.ſsh` opens `~/.ssh` on a Mac but did not count as secret, and neither did files in a `.env` folder | 2026-12-21 |
| S16 | A project file named `12-plan.md` was shown to agents as `plan.md` | 2026-12-21 |
| S17 | A worktree on another branch had that branch checked and its own branch merged. A commit made during the check was merged unchecked, or lost if the check failed. A deleted folder could not be created again | 2026-12-21 |
| S18 | With 600 or more notes, `zeta` was saved as `Notes/zeta.md` although `zeta.md` existed | 2026-12-21 |
| S19 | Names such as `admin.js` counted as minified and were never searched | 2026-12-21 |
| I6 | A long first turn after a handoff was asked to hand off, then refused when it did | 2026-12-21 |
| I2 | A service killed within 150 ms of delivering a teammate message or task delivered it again on restart | 2026-12-21 |
| I2 | A message waiting when a Codex turn ended or failed was returned as a draft and also run in the next turn | 2026-12-21 |
| S20 | Long labels, output and errors were cut inside an emoji | 2026-12-21 |
| S21 | A role named `constructor` stopped every pick with an error | 2026-12-21 |
| S22 | `resets Feb 29` counted as no date when said in a year without one | 2026-12-21 |
| S23 | A saved model list holding `[{}]` stopped the service from starting, and a `null` row in the limit history stopped every new reading | 2026-12-21 |
| S24 | A token count written as text was joined to the total instead of added, and a budget of `true` became $1 | 2026-12-21 |
| S25 | `Cmd+K+constructor` was accepted as `Cmd+K`, and a shortcut could be saved for an action named `constructor` | 2026-12-21 |
| S26 | An MCP config holding `null`, or a server set to `null`, stopped the list of found servers with an error | 2026-12-21 |
| S11 | The order of files on disk decided which copy of a repeated message was counted, and a repeated Codex total was counted again when the first copy fell before the window | 2026-12-20 |
| S9, S10 | A `null` message threw inside the service, and the requests behind it in the same chunk were never answered | 2026-12-20 |
| I7 | Changes were answered up to 150 ms before they were saved, so killing the service lost them | 2026-12-20 |
| H1 | A log line that is `null` or not an object threw in JavaScript | 2026-12-20 |
| H1 | Message content that was not an array threw | 2026-12-20 |
| H1 | An Antigravity time outside the date range threw a RangeError | 2026-12-20 |
| H1, H7 | Modified times were compared in rounded milliseconds, so the newest-first order differed | 2026-12-20 |
| H7 | A same-size edit was missed where change time was not available | 2026-12-20 |
| H1 | A read of a chat without a title had no title, where the list had one | 2026-12-20 |
| H1 | Two folders with the same slug listed one log twice | 2026-12-20 |
| H1, H3 | Titles and snippets were cut between the two halves of a surrogate pair | 2026-12-20 |
| H1 | Semantic results with equal scores came back in a different order | 2026-12-20 |
| H2 | Final sigma (ς) lowered differently from σ, so the word filter skipped a chat that matched | 2026-12-20 |
| P8 | Two services started together after a crash could each remove the other's socket and both run on the same data | 2026-12-21 |
| S27 | Deleting an agent while its terminal or chat was starting left its process running, and a chat could start beside a terminal | 2026-12-21 |
| I3 | A window that joined while a change was waiting to be sent kept showing that change if it was undone before the send | 2026-12-22 |
