# Blackseal

Tauri Mac app with a Rust service. The service owns agents and chats; the window is a client of it.

## Keep context small

- Pick files from the map below, search them with `rg -n`, then read only the line ranges you need.
- Do not read all of `crates/` or `ui/`, or `docs/INTEGRATION.md`, `notes.md` or `ui/css/screens.css` from top to bottom. They are large. Search them.
- Port one module per conversation: read it once, write it, test it, commit, then hand off.
- Send build and test output to a file. Print only failures.
- Search `docs/SPEC.md` and `docs/RUST.md` for the rows you need. Don't open them whole.
- `docs/INTEGRATION.md` and `notes.md` are history and old plans, not current instructions.

## Testing

Blackseal is in production. Check a change with the test that covers it:

    cargo test -p blackseal --test <name>
    node --test test/<name>.test.cjs

Node tests that start the service use `build/blackseal`. After changing Rust, run `node scripts/prepare.cjs` first. `npm run update` runs `npm test` itself, but not `cargo test`. Say what you did not check.

`crates/blackseal/tests/recorded/` holds answers of the JavaScript service that Rust replaced. They cannot be made again. If a behavior changes on purpose, change or remove the test that reads the recording and say so.

## Map

Service, `crates/blackseal/src/`:

| Area | Files |
|---|---|
| Entry and connection | `main.rs` `wire.rs` `service/{daemon,hub,mod}.rs` |
| Requests from the window | `service/{ops,changes,notes,previews,views}.rs` |
| Chats | `chat/` (provider streams) `service/{chats,records,follows}.rs` `transcript.rs` `replay.rs` `history.rs` `logs.rs` |
| Starting providers | `launch.rs` `providers.rs` `models.rs` `process.rs` `terminals.rs` `jobs.rs` `service/{runs,terminals}.rs` |
| Agents and teamwork | `agents.rs` `team.rs` `wake_text.rs` `recover.rs` `pick.rs` `docket.rs` `service/{team,wakes,consult,assign}.rs` |
| Tools agents call | `bridge.rs` `bridge-tools.json` (definitions) `service/tools.rs` (handlers) `private.rs` |
| Usage and limits | `usage.rs` `ledger.rs` `trends.rs` `limits.rs` `openrouter.rs` `service/usage.rs` |
| Storage and folders | `store.rs` `brain.rs` `workspace.rs` `worktree.rs` `files.rs` `secrets.rs` |
| Search | `code_index.rs` `search_index.rs` `search_budget.rs` `scope.rs` |

Window, `crates/app/src/`:

| Area | Files |
|---|---|
| Start, menus, page | `main.rs` `desk.rs` `desk.js` `menu.rs` `media.rs` `carry.js` |
| Connection to the service | `client.rs` `relay.rs` |
| Mac features | `mac.rs` `voice.rs` `vault.rs` |
| Updates | `update.rs`, which runs `scripts/update-app.cjs` with the rules in `scripts/updater.cjs` |

Frontend, `ui/`:

| Area | Files |
|---|---|
| Entry and state | `index.html` `js/start.js` `js/app.js` `js/store.js` |
| Screens | `js/views/<screen>.js` |
| Conversation | `js/convo.js` `js/transcript.js` `js/markdown.js` `js/chats.js` |
| Shared pieces | `js/dom.js` `js/format.js` `js/overlay.js` `js/layout.js` `js/icons.js` |
| Styles | `css/<area>.css`, colors and sizes in `css/tokens.css` |

Other: `native/` Swift helpers, `scripts/` build and update, `test/services.cjs` starts a service for Node tests, `test/fakes.cjs` fake providers. Plan and rollback in `docs/RUST.md`, invariants in `docs/SPEC.md`.

## Code

No comments in code (`test/no-comments.test.cjs` enforces it).
