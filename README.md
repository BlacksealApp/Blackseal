# Blackseal

A macOS desk for four interactive Claude Code, Codex or shell sessions. Each person uses their own local accounts. No Blackseal cloud account, model-routing service or background agent calls.

**0.1 • Apple Silicon preview.** This is an ad-hoc signed build for evaluation. It has no Apple Developer ID or notarization. For a team rollout, sign and notarize a reviewed build or build locally on each Mac. Do not disable Gatekeeper.

## Get started

1. Install Claude Code and/or Codex CLI and sign in through their subscription flows. Blackseal launches the installed CLIs. Existing provider configuration and billing choices still apply. The app removes inherited OPENAI_API_KEY, ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN before starting a terminal.
2. Open Blackseal. Choose the project folder in the title bar. The first agent launch asks for a project if the current directory is your home folder. Start only the panes you need. The pencil controls are under each provider name. Set any model ID your CLI supports or keep its default.
3. Use ⌘1–4 to expand or restore a pane, ⌘K for commands, ⌘I for mail. Drag the gaps to resize. Closing the window leaves sessions running. Quitting ends them. Stop a session before changing its provider. Use the history button after exit to view its final terminal buffer before restarting.
4. MCP servers → Connect imports a reference to a discovered local configuration. Add server accepts an executable and one argument per line, a streamable HTTP URL, or one JSON server definition. Select the pane names to enable it, then launch or restart those sessions. Shell panes do not load MCP. Claude uses a strict launch file. Codex gets per-launch overrides for known user servers. Global plugins, managed policies and project configuration can still apply. Verify the actual list with /mcp. Connecting existing servers does not rewrite provider files.
5. For a file handoff, ask “Use Blackseal deliver to send the final PDF to my mailroom.” A delivery includes a title, summary and up to 12 regular project files (512 MiB combined). Files are copied into local app data. Click a file to reveal it in Finder. Removing a letter leaves its files on disk.

## Direct Mac control

Start a provider pane. Open the pointer icon → Open System Settings → Accessibility. Grant the installed app access, return and grant a single active pane ten minutes. In development the responsible app may be Electron. macOS may require a restart. Press **⌘⇧Esc** or Stop control to revoke. The built-in tool denies requests without the live grant. Granting a different pane ends the previous grant.

Try “Use Blackseal desktop to list running apps and inspect TextEdit. Tell me which controls you can access. Do not modify anything.” Then try editing a disposable document. The tool calls NSWorkspace and AXUIElement directly. It does not capture the screen, simulate mouse clicks or type through the pasteboard. Inspect running apps and menus, press advertised actions, and set writable text by ID. Accessibility is not universal. Custom canvases, hidden elements, protected fields and some web views need another integration. Use Blender MCP for scene editing.

The desktop permission is powerful. Accessible content is sent to the active model when requested. This grant controls Blackseal's bridge only. A local CLI and tools run under your Mac account and may independently have other permissions. Do not load untrusted MCP commands or projects. The local socket and launch files use a private temporary directory. These are local process boundaries, not isolation against malicious code running as the same user.

## Metering and privacy

Usage reads local JSONL logs incrementally for current/recent Codex date folders and top-level Claude projects. Totals start with the app and include other local sessions. The meter shows recorded tokens and cached reads. Codex allowance and reset data appear when present. For native quota details use /status in Codex or /usage in Claude Code. No dollar price is inferred from subscription tokens. Missing logs, subagents, resumed sessions, streaming records or changed provider formats can affect coverage.

Matching final replies are collected while the corresponding provider runs in the same project. Other active clients in that folder may contribute. Explicit MCP deliveries carry the pane name. Inbox data and working folder preferences live under ~/Library/Application Support/Blackseal. Treat the inbox as private. Custom server definitions use Electron safeStorage at rest. Some Codex overrides can be visible in process arguments. Prefer existing provider-managed connections for secrets. Do not upload your profile or inbox.

## Build on macOS

Use a recent Node.js (tested with 26), npm and Xcode command line tools. Run from the checkout.

```sh
npm ci
npm test
npm start
```

Run `node_modules/.bin/electron test/smoke.cjs` for an isolated four-shell smoke check. Run `npm run package` for an ad-hoc signed native-architecture app and zip under dist. Each developer builds for their own architecture. The distributed preview was built on arm64. The icon and Accessibility helper compile from Swift sources.

## Project map

- [Build plan](PLAN.md)
- [Visual handoff for Opus](design/README.md)
- [Terminal and permissions broker](core/main.cjs)
- [MCP registration](core/providers.cjs) and [stdio companion](core/bridge.cjs)
- [Usage reader](core/ledger.cjs) and [native helper](native/Control.swift)

This is an independent implementation using Electron, node-pty, xterm.js, Lucide and bundled open fonts. No source from Herdr, Orgtree or T3 Code is required.
