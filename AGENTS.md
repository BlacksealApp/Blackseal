# Blackseal

Electron Mac app. A background daemon owns agents and chats; the window is a client of it.

## Keep context small

- Pick files from the map below, search them with `rg -n`, then read only the line ranges you need.
- Do not read all of `core/` or `ui/`, or `docs/INTEGRATION.md`, `notes.md` or `ui/css/screens.css` from top to bottom. They are large. Search them.
- Port one module per conversation: read it once, write it, test it, commit, then hand off.
- Send build and test output to a file. Print only failures.
- Search `docs/SPEC.md` and `docs/RUST.md` for the rows you need. Don't open them whole.
- `docs/INTEGRATION.md` and `notes.md` are history and old plans, not current instructions.

## Testing

Blackseal is in production. Check a change with the test that covers it:

    node --test test/<name>.test.cjs

Do not run `test/smoke.cjs` or any `test/v2-*` script unless Dash asks. They are for test builds. `npm run update` runs `npm test` itself. Say what you did not check.

## Map

Backend, `core/`:

| Area | Files |
|---|---|
| App process, window, IPC | `main.cjs` `preload.cjs` `glass.cjs` `update-window.cjs` |
| Daemon and connection | `daemon.cjs` `desk.cjs` (wires the modules together) `client.cjs` `wire.cjs` |
| Requests from the window | `ops.cjs` |
| Chats | `chat.cjs` (provider streams) `chats.cjs` (records, handoff) `replay.cjs` `history.cjs` |
| Starting providers | `launch.cjs` `providers.cjs` `models.cjs` `env.cjs` `terminals.cjs` `jobs.cjs` |
| Agents and teamwork | `agents.cjs` (names, roles, instructions) `team.cjs` `wakes.cjs` `wake-text.cjs` `recover.cjs` `pick.cjs` `consult.cjs` `docket.cjs` (shared checklist) |
| Tools agents call | `bridge.cjs` (MCP definitions) `tools.cjs` (handlers) `mcp-private.cjs` |
| Usage and limits | `usage.cjs` `ledger.cjs` `trends.cjs` `claude-limits.cjs` `statusline.cjs` `openrouter.cjs` |
| Storage and folders | `store.cjs` `brain.cjs` `workspace.cjs` `worktree.cjs` `files.cjs` `secrets.cjs` |
| Mac features | `mac-control.cjs` `control.cjs` `dictation.cjs` `awake.cjs` `keybinds.cjs` |
| Updates | `updater.cjs` `fingerprint.cjs` |

Frontend, `ui/`:

| Area | Files |
|---|---|
| Entry and state | `index.html` `js/start.js` `js/app.js` `js/store.js` |
| Screens | `js/views/<screen>.js` |
| Conversation | `js/convo.js` `js/transcript.js` `js/markdown.js` `js/chats.js` |
| Shared pieces | `js/dom.js` `js/format.js` `js/overlay.js` `js/layout.js` `js/icons.js` |
| Styles | `css/<area>.css`, colors and sizes in `css/tokens.css` |

Rust, `crates/blackseal`: `bridge.rs` (MCP tools for agents). `core/bridge.cjs` is the fallback. Tool definitions for both are in `core/bridge-tools.json`. Plan and rollback in `docs/RUST.md`, invariants in `docs/SPEC.md`.

Other: `native/` Swift and Objective-C helpers, `scripts/` build and update, `test/fakes.cjs` shared fakes.

## Code

No comments in code (`test/no-comments.test.cjs` enforces it).
