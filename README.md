# Blackseal

**Local-first Mac workspace. No Blackseal account, analytics, or hosted relay.** Terminal rendering, usage accounting, the Markdown graph and Accessibility inspection run on your Mac. Blackseal does not capture screenshots. Before returning inspected text or a list of apps to the CLI, Blackseal asks you to share it once. Declining withholds the result.

**Connected services have their own privacy boundaries.** Claude and Codex can send prompts, approved Mac data and tool output to their providers and retain logs. Other MCP servers, shell commands, GitHub and file sync services can also exchange data. The Accessibility gate applies only to Blackseal’s own bridge. Keep sensitive files out of shared folders. This app is not an offline environment or a guarantee of zero retention.

Choose a name to open its chat, or for a shell its terminal. Open terminal in the agent menu starts the interactive Claude Code or Codex session instead. Blackseal starts idle. Input goes straight to the same terminal while the provider works. The CLI controls live steering, queueing, interrupts, permissions, progress and history. Escape reaches the terminal. Click Blackseal or press ⌘0 for the launcher and ⌘G for all four panes. Right-click a name for options, or use ⌘K → Agents.

Click the microphone or press ⌘⇧D to dictate. Grant macOS microphone and speech access when prompted. Dictation requires on-device recognition for the current language and ends after 55 seconds at most. Select Done, review the text, then Insert to paste without submitting it. Escape in the review field discards it. Blackseal does not write audio to disk. The native provider's own voice features remain subject to its settings.

**Chat** is how an agent opens: click its name. It brings back the agent's last session, whether it ran in chat or the terminal, with every message, thinking line, tool call, checklist and turn time, and continues it. It keeps one CLI session open per chat and works like the CLI: replies stream in, thinking shows as a dim "thought for Ns" line (click it for the reasoning when the model shares it), and each tool call is one row with its output or diff behind a click. Each message has its time, and each turn ends with "Worked for Ns". If the turn ends before it reaches the model, it comes back into the composer. Esc or the red stop button interrupts. Permission prompts appear as Allow / Deny cards. Idle chat sessions close after 15 minutes and resume where they left off.

The composer keeps large pastes, files, quotes and dragged chats as chips. Click a chip to select it, Backspace or × removes it, and double-click turns a paste back into text. Select text in a reply to Copy or Quote it. Drag a message by its grip, or a chat from Switch chats, into another agent's composer to share it. The chat bar shows the model, thinking level and context use. Click the model for effort, fast mode (⌥F) and Model and folder. The mic dictates straight into the composer (⌘⇧D). The ⋯ menu holds new chats (⌘N), chat switching, saved briefs, attachments and the interactive terminal. Threads and drafts are scoped to the current agent, model and folder while the app stays open. External chat attachments are copied into the project. Dropping a Finder file directly on the terminal pastes a quoted path.

**Consultations** are enabled by default. In a chat turn agent 1 can call the team tool with action `consult`, a short question and recipient 2 or 3. Each is limited to one separate request per turn with a 75 second timeout. Each uses the selected provider account and counts against its quota. Consultations skip busy agents, use no existing conversation and receive no Blackseal bridge. Turn them off in Workspace settings. Pane positions define these roles, whatever the agents are named.

**0.4 • Apple Silicon preview.** This is an ad-hoc signed build for evaluation. It has no Apple Developer ID or notarization. For a team rollout, sign and notarize a reviewed build or build locally on each Mac. Do not disable Gatekeeper.

## Get started

1. Install Claude Code and/or Codex CLI and sign in through their subscription flows. Blackseal launches the installed CLIs. Existing provider configuration and billing choices still apply. The app removes inherited OPENAI_API_KEY, ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN before starting a terminal.
2. Open Blackseal. Choose the project folder below the agent names. Agents start in Organization/Brain by default. Choose an optional shared project focus or give each agent its own folder through its terminal settings. Running sessions retain their launch folder when the shared focus changes. Start only the panes you need. Open the agent menu and choose Model and folder to set a model and reasoning effort. Codex reads the local model catalog and includes GPT-6.3 Astra when that catalog lags. Refresh model list reloads the local catalog. Other model accepts a custom ID. Codex 0.177.3 was verified with 6.3 Astra. An optional per-user runtime in the app data runtime/node_modules/.bin directory takes priority over PATH. Model access still depends on the CLI and account. Claude offers CLI aliases and cached extra options, subject to account access. Agents are named after their model and thinking level, such as Astra - H or Opus - M. When two agents run the same model they are numbered: Sol - M1, Sol - H2. Levels are N minimal, L low, M medium, H high, X xhigh and Mx max. An agent with no level set uses the CLI's default from ~/.codex/config.toml or ~/.claude/settings.json, including Claude's per-model setting.
3. Use ⌘1–4 to expand or restore a pane, ⌘K for commands, ⌘I for mail. Drag the gaps to resize. Closing the window leaves sessions running. Quitting ends them. Stop a session before changing its provider. Choose Last output from the agent menu after exit to read the final terminal buffer before restarting.
4. ⌘K → MCP servers → Connect imports a reference to a discovered local configuration. Add server accepts an executable and one argument per line, a streamable HTTP URL, or one JSON server definition. Select the pane names to enable it, then launch or restart those sessions. Shell panes do not load MCP. Claude uses a strict launch file. Codex gets per-launch overrides for known user servers. Global plugins, managed policies and project configuration can still apply. Verify the actual list with /mcp. Connecting existing servers does not rewrite provider files.
5. For a file handoff, ask “Use Blackseal deliver to send the final PDF to my mailroom.” A delivery includes a title, summary and up to 12 regular project file links. New letters stay in memory until you quit. Click a file to reveal it in Finder. Removing a letter leaves its files on disk.

## Direct Mac control

Start a provider pane. Use ⌘K → Mac control → Open System Settings → Accessibility. Grant the installed app access, return and grant a single active pane ten minutes. In development the responsible app may be Electron. macOS may require a restart. Press **⌘⇧Esc** or Stop control to revoke. The built-in tool denies requests without the live grant. Granting a different pane ends the previous grant.

Try “Use Blackseal desktop to list running apps and inspect TextEdit. Tell me which controls you can access. Do not modify anything.” Then try editing a disposable document. The tool calls NSWorkspace and AXUIElement directly. It does not capture the screen, simulate mouse clicks or type through the pasteboard. Inspect running apps and menus, press advertised actions, and set writable text by ID. Accessibility is not universal. Custom canvases, hidden elements, protected fields and some web views need another integration. Use Blender MCP for scene editing.

The desktop permission is powerful. Accessible content is sent to the active model when requested. This grant controls Blackseal's bridge only. A local CLI and tools run under your Mac account and may independently have other permissions. Do not load untrusted MCP commands or projects. The local socket and launch files use a private temporary directory. These are local process boundaries, not isolation against malicious code running as the same user.

## Metering and privacy

Usage reads local JSONL logs incrementally for current/recent Codex date folders and top-level Claude projects. Totals start with the app and include other local sessions. The meter shows recorded tokens and cached reads. Codex allowance and reset data appear when present. For native quota details use /status in Codex or /usage in Claude Code. No dollar price is inferred from subscription tokens. Missing logs, subagents, resumed sessions, streaming records or changed provider formats can affect coverage.

Automatic inbox collection is off. Older letters and previously delivered copies may remain in the original local app data folder. New letters are session-only. Preferences including folder paths, pane labels and server choices are stored in ~/Library/Application Support/Blackseal. Custom server definitions use Electron safeStorage at rest. Some Codex overrides can be visible in process arguments. Prefer existing provider-managed connections for secrets. Do not upload your profile or inbox.

## Build on macOS

Use a recent Node.js (tested with 26), npm and Xcode command line tools. Run from the checkout.

```sh
npm ci
npm test
npm start
```

Run `node_modules/.bin/electron test/smoke.cjs` for an isolated four-shell smoke check. Run `npm run package` for an ad-hoc signed native-architecture app in a temporary folder (`--out DIR` to choose one, `--zip` for a ZIP to share). Each developer builds for their own architecture.

### Updating

Keep one installed app (`/Applications/Blackseal.app`), one source checkout and one Brain folder. Use **Settings → Check for updates** (also in the Blackseal menu) or run `npm run update` from the checkout. Both:

1. fetch the upstream branch and fast-forward the checkout,
2. export the commit into temporary storage, install dependencies, run the tests and package the app there,
3. verify the bundle's signature, build stamp and runtime,
4. once Blackseal quits (running agents stop at this point), swap the bundle in place and reopen it,
5. remove the temporary folder.

Nothing before the swap touches the installed app, so a failed build leaves it as it was. Brain, settings and chat history live outside the bundle and are kept. Updates refuse to run when the checkout has uncommitted changes to tracked files or has diverged from upstream. Untracked files are never built into the app. `npm run update -- --check` reports without building, and `--dry-run` builds and checks without installing. Each build records its source folder and commit in `Contents/Resources/app/update.json`. That is how the app finds the checkout. An app built before this existed asks for the folder once. The distributed preview was built on arm64. The icon, Accessibility and dictation helpers compile from Swift sources.

## Project map

- [Build plan](PLAN.md)
- [Interface notes](design/README.md)
- [Terminal and permissions broker](core/main.cjs)
- [MCP registration](core/providers.cjs) and [stdio companion](core/bridge.cjs)
- [Usage reader](core/ledger.cjs) and [native helper](native/Control.swift)

This is an independent implementation using Electron, node-pty, xterm.js, Lucide and bundled open fonts. No source from Herdr, Orgtree or T3 Code is required.

## Projects and Brain

Open the folder menu to switch projects, browse GitHub repositories with your signed-in gh CLI, or choose iCloud Drive and other mounted folders. Codex Desktop OAuth connectors are not copied into CLI sessions. Drive folders must be mounted on this Mac.

Open Brain and choose a dedicated Markdown folder. For Syncthing, share that folder alone with trusted devices and enable versioning. Use one sync service per folder. New notes are written only on Save. Link notes with [[Title]]. Copy brief uses local excerpts and places them on the system clipboard. It never submits them automatically. Refresh after a remote edit. On a save conflict copy your edits before refreshing. The graph draws up to 120 nodes from the first 600 eligible notes under 256 KiB, eight directories deep. The vault is a plain Markdown subset, not a full Obsidian parser.

Question highlighting is a heuristic over the visible terminal buffer. Read the original provider prompt before responding. No automated answers.

## Organization and agent projects

Blackseal opens one organization. Its default working folder is in the local app data Organization directory. Each agent can inherit the shared focus or use its own project folder, independent of the other agents. Stop only the affected agent before changing its folder. Selecting the shared focus changes the folder for future launches and the Brain view. Existing processes keep their working directory.

The built-in team tool lists the four agents and their folders, sends a message to an agent numbered 1–4, and reads the calling agent's inbox. Messages work across projects and appear in the mailroom. Sending does not start a model turn or inject text into another terminal. The recipient must call team inbox to read them, for example after you ask it to check messages. Messages remain in memory until Blackseal quits, like new deliveries. Agents do not automatically share their entire conversation or project contents.

## Reading another agent's conversation

Agents never see each other's chats by default. When you ask, an agent can use the built-in conversations tool. `list` shows recent Claude Code and Codex conversations whose working folder is a Blackseal folder: the organization, the shared focus, an agent project or a recent project. Each entry has its id, agent, title, message count and last update. `read` returns one conversation by id, the last 40 messages by default or a `from`/`to` range of message numbers. Each message has its speaker, agent name, timestamp and text. Only user and assistant text is returned. Tool calls, tool output, thinking and system text are left out. Each read opens a Keep private / Share once dialog, because the reading CLI may send the text to its own provider, including across providers. Blackseal matches running sessions to agents through Claude's session registry and the Codex rollout file each process has open, and keeps that mapping so stopped sessions stay labeled. Sessions it never saw running are labeled unknown.
