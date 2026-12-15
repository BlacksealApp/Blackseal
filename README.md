# Blackseal

**Blackseal, built in Blackseal.** A local-first macOS workspace where AI coding agents from different model providers work together as one team.

Blackseal wraps existing agent harnesses—Claude Code, Codex, Google Antigravity (Gemini), OpenRouter, and local servers (`llama.cpp`, Strata, Basalt, Ollama)—behind one native Electron workspace and a shared MCP tool bridge. Agents keep permanent identities and role tags, message or delegate tasks to each other across providers, run headlessly in the background within token budgets, share a local Markdown **Brain**, and deliver finished files to a **Mailroom**.

| | |
|---|---|
| ![Agents](docs/screenshots/home.png) | ![Chat](docs/screenshots/chat.png) |
| ![Mailroom](docs/screenshots/mailroom.png) | ![Settings](docs/screenshots/settings.png) |

### Key design choices

- **Orchestrator, not another harness:** Wraps native CLIs so upstream model and harness improvements carry through automatically.
- **Permanent agent IDs & capped roles:** Mail, chats, and plans bind to immutable IDs so renames/removals never break routing; role instructions are capped at 1,500 characters to keep cached prompts cheap and predictable.
- **Bounded autonomous work:** Cross-agent wakes run with per-turn token budgets and real spend logging; per-agent git worktrees isolate concurrent edits.
- **Local-first privacy:** No Blackseal account, analytics, or hosted relay. Local-model runs disable harness telemetry, API keys use Keychain encryption (`safeStorage`), and macOS Accessibility control requires a revocable 10-minute grant.
- **Safe self-updates:** Builds, tests, and verifies signatures in a temporary directory before swapping `/Applications/Blackseal.app`.

> **License & authorship:** Private repository, read access by invitation. All rights reserved (see [LICENSE](LICENSE)). Built with Electron, Node, and Swift (automated unit suites + Electron smoke test). Architecture, requirements, design reviews, and release testing by Dashiell Spencer; code written primarily by AI agents orchestrated inside Blackseal.

---

**Local-first Mac workspace. No Blackseal account, analytics, or hosted relay.** Terminal rendering, usage accounting, the Markdown graph and Accessibility inspection run on your Mac. Blackseal does not capture screenshots. Before returning inspected text or a list of apps to the CLI, Blackseal asks you to share it once. Declining withholds the result.

**Connected services have their own privacy boundaries.** Claude and Codex can send prompts, approved Mac data and tool output to their providers and retain logs. Other MCP servers, shell commands, GitHub and file sync services can also exchange data. The Accessibility gate applies only to Blackseal’s own bridge. Keep sensitive files out of shared folders. This app is not an offline environment or a guarantee of zero retention.

Choose a name to open its chat, or for a shell its terminal. Open terminal in the agent menu starts the interactive Claude Code or Codex session instead. Blackseal starts idle. Input goes straight to the same terminal while the provider works. The CLI controls live steering, queueing, interrupts, permissions, progress and history. Escape reaches the terminal. Click Blackseal or press ⌘0 for the launcher and ⌘G for open panes. Right-click a name for options, or use ⌘K → Agents.

Click the microphone or press ⌘⇧D to dictate. Grant macOS microphone and speech access when prompted. Dictation requires on-device recognition for the current language and ends after 55 seconds at most. Select Done, review the text, then Insert to paste without submitting it. Escape in the review field discards it. Blackseal does not write audio to disk. The native provider's own voice features remain subject to its settings.

**Chat** is how an agent opens: click its name. It brings back the agent's last session, whether it ran in chat or the terminal, with every message, thinking line, tool call, checklist and turn time, and continues it. It keeps one CLI session open per chat and works like the CLI: replies stream in, thinking shows as a dim "thought for Ns" line (click it for the reasoning when the model shares it), and each tool call is one row with its output or diff behind a click. Each message has its time, and each turn ends with "Worked for Ns". If the turn ends before it reaches the model, it comes back into the composer. The red stop button interrupts. Esc closes menus and sheets; Settings → Esc key makes it stop replies too. Permission prompts appear as Allow / Deny cards. Idle chat sessions close after 15 minutes and resume where they left off.

The composer keeps large pastes, files, quotes and dragged chats as chips. Click a chip to select it, Backspace or × removes it, and double-click turns a paste back into text. Select text in a reply to Copy or Quote it. Drag a message by its grip, or a chat from Switch chats, into another agent's composer to share it. The chat bar shows the model, thinking level and context use. Click the model for effort, fast mode (⌥F) and Model and folder. The mic dictates straight into the composer (⌘⇧D). The ⋯ menu holds new chats (⌘N), chat switching, saved briefs, attachments and the interactive terminal. Threads and drafts are scoped to the current agent, model and folder while the app stays open. External chat attachments are copied into the project. Dropping a Finder file directly on the terminal pastes a quoted path.

**Consultations** are enabled by default. In a chat turn agent 1 can call the team tool with action `consult`, a short question and recipient 2 or 3. Each is limited to one separate request per turn with a 75 second timeout. Each uses the selected provider account and counts against its quota. Consultations skip busy agents, use no existing conversation and receive no Blackseal bridge. Turn them off in Workspace settings. Pane positions define these roles, whatever the agents are named.

**0.4 • Apple Silicon preview.** This is an ad-hoc signed build for evaluation. It has no Apple Developer ID or notarization. For a team rollout, sign and notarize a reviewed build or build locally on each Mac. Do not disable Gatekeeper.

## Get started

1. Install Claude Code and/or Codex CLI and sign in through their subscription flows. Blackseal launches the installed CLIs. Existing provider configuration and billing choices still apply. The app removes inherited OPENAI_API_KEY, ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN before starting a terminal.
2. Open Blackseal. Choose the project folder below the agent names. Agents start in Organization/Brain by default. Choose an optional shared project focus or give each agent its own folder through its terminal settings. Running sessions retain their launch folder when the shared focus changes. Start only the panes you need. Open the agent menu and choose Model and folder to set a model and reasoning effort. Codex reads the local model catalog and includes GPT-6.3 Astra when that catalog lags. Refresh model list reloads the local catalog. Other model accepts a custom ID. Codex 0.177.3 was verified with 6.3 Astra. An optional per-user runtime in the app data runtime/node_modules/.bin directory takes priority over PATH. Model access still depends on the CLI and account. Claude offers CLI aliases and cached extra options, subject to account access. Agents are named after their model and thinking level, such as Astra - H or Opus - M. When two agents run the same model they are numbered: Sol - M1, Sol - H2. Levels are N minimal, L low, M medium, H high, X xhigh and Mx max. An agent with no level set uses the CLI's default from ~/.codex/config.toml or ~/.claude/settings.json, including Claude's per-model setting.
3. Use ⌘1–4 to expand or restore a pane, ⌘K for commands, ⌘I for mail. Drag the gaps to resize. Closing the window leaves sessions running. Quitting ends them. Stop a session before changing its provider. Choose Last output from the agent menu after exit to read the final terminal buffer before restarting.
4. ⌘K → MCP servers → Connect imports a reference to a discovered local configuration. Add server accepts an executable and one argument per line, a streamable HTTP URL, or one JSON server definition. Select the pane names to enable it, then launch or restart those sessions. Shell panes do not load MCP. Claude uses a strict launch file. Codex gets per-launch overrides for known user servers. Global plugins, managed policies and project configuration can still apply. Verify the actual list with /mcp. Connecting existing servers does not rewrite provider files.
5. For a file handoff, ask “Use Blackseal deliver to send the final PDF to my mailroom.” A delivery includes a title, summary and up to 12 regular project file links, shown as Quick Look thumbnails. Letters are kept across updates and restarts (newest 300). Click a thumbnail to open the file, or the folder icon to reveal it. Removing a letter leaves its files on disk. ⌘K → Live preview shows the newest images, PDFs and pages in an agent's project, refreshing as it writes them.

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

**Agents and providers.** The + in the header (or Add agent on the home list) adds an agent, up to 12; four keep the resizable 2×2 split, other counts tile evenly. Remove agent is in each agent's menu and works any time: a working agent is stopped, the others keep running, and the grid closes the gap once agents after it are between turns. ⌘1–9 focus agents. In an agent's settings, Model offers Claude Code, Codex, Antigravity (Google's Gemini agent, `agy`; unified chat view, headless tasks, and Blackseal's tools), OpenRouter and local model servers such as llama.cpp's llama-server, Strata, Basalt and Ollama. Those run inside a harness you pick, Claude Code (Anthropic Messages API) or Codex (Responses API; llama.cpp's support is still partial): the harness supplies tools, files and chat, your model does the thinking, and only model requests reach the server; the harness's telemetry and error reports are turned off. The OpenRouter key is stored with Keychain encryption, and a local server with a start command is started on demand and stopped when Blackseal quits. Command (any terminal agent such as aider) and Shell.

**Names and roles.** Every agent has a permanent hidden id that its mail, chats and plan mode point to, so adding, removing or renaming agents never reroutes anything. Its name is unique and yours to pick (or shuffle from a pool of star and moon names); teammates address it by name. Role tags (Settings → Roles) attach a short Brain file from `Roles/<tag>.md` to the agent's instructions, up to 1,500 characters, and let teammates send work to the tag (`to: "reviewer"` picks a free reviewer). Chats Blackseal starts are titled `[Blackseal] <name> · <first words>` in Claude Code and Codex, so they're recognizable in IDE and resume lists (Codex terminal sessions are titled once their thread appears, and marked with the blackseal originator). OpenRouter and local agents run through Claude Code and get the same. Antigravity has no system-prompt or title option: each launch writes a custom agent (`~/.gemini/config/agents/blackseal-<id>.md`) whose body carries the name and roles, removed when the session ends. Interactive agy ignores a custom agent's MCP servers, so Blackseal's bridge sits in `~/.gemini/config/mcp_config.json` and finds its launch ticket in `BLACKSEAL_TICKET`; outside Blackseal it offers no tools. Gemini CLI no longer serves personal Google accounts (June 2026). Briefs live at `Briefs/<name>.md` and follow renames.

**Working as a team.** Type `/plan` in a chat to toggle plan mode (Claude and Codex; a Plan label shows it). ⌘K → New task sends work to the agent a small model picks, with the reason and one-click Move to another agent. Agents can `delegate` tasks: to a level below always (levels are Top, Mid and Bottom, set per agent or read from the model), to the same level or above only if Settings → Delegation allows it; the result comes back with `reply_to` and wakes the delegator. Agents `ask` you questions with options under ⌘K → Questions (the Mailroom shows a banner); your answer wakes them. For a shared git repo, an agent's settings can give it its own worktree and branch; Merge into rebases, runs the check you set, and fast-forwards the base, one merge at a time.

The built-in team tool lists the agents, their roles and folders, sends a message to an agent by name or role tag, and reads the calling agent's inbox. Messages work across projects and appear in the Team Inbox (⌘K → Team Inbox), not the Mailroom. Sending wakes an idle recipient unless sent with `wake=false` (an FYI), subject to per-turn token budgets. Messages are kept across restarts, like deliveries. Agents do not automatically share their entire conversation or project contents.
