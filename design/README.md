# Blackseal interface

Historical design notes for the original terminal interface. See [the integration ledger](../docs/INTEGRATION.md) for current Electron behavior and outstanding checks.

The launcher is the startup screen. Each name opens or returns to one live terminal. Keep model and folder details in the name’s tooltip and options. Use ⌘0 for the launcher, ⌘G for the grid and ⌘K for the menu.

- `art.js` draws four original geometric marks. Color and silhouette identify a pane. Keep names visible for keyboard and screen-reader navigation.
- `theme.css` owns layout, the terminal frame, controls and sheets. Only the Blackseal wordmark uses bundled Grenze Gotisch 400 (`--display`). Titles and interface text use the system sans. Terminal content and code use bundled IBM Plex Mono.
- `chat.css` styles the optional composer. Keep secondary commands in its overflow menu.
- `dither.css` handles Usage. Chart data comes from local logs.
- `ui/desk.js` mounts persistent xterm instances. Preserve their DOM and input handlers when switching views. The terminal owns Escape, control sequences and provider progress.
- `ui/voice.js` keeps microphone transcripts editable until insertion. No automatic submission.

Review the launcher, focused pane, grid, permission indicators and drawers at 860 × 580 and 1440 × 900. Keep 96 px clear for window controls and honor reduced motion.
