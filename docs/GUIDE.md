# Blackseal guide

Blackseal is a Mac workspace for AI agents. The [README](../README.md) gives the overview; this guide follows the current sidebar and settings.

## Get started

1. Install a supported provider CLI and sign in with that provider. Blackseal supports Claude Code, Codex CLI and Antigravity for Gemini. OpenRouter and local models need a supported Claude Code or Codex harness.
2. Build and launch from source using the commands below. On first launch, **Settings → Connections** shows the available providers and setup options.
3. Click **+** beside Team to add an agent. Choose its provider and model. Give it a name and, optionally, role tags. You can have up to 24 agents.
4. Choose a working folder from the bottom of the sidebar. An agent can inherit that shared folder or use its own folder. Existing sessions retain the folder they launched in.
5. Describe a task on **Home**, choose an agent or automatic assignment, and send it. Click an agent’s name to continue the conversation.

Provider model lists and access depend on the installed CLI and your account. Blackseal uses the provider’s own authentication; existing configuration and billing choices still apply.

## Find your way around

| View | What you do there |
| --- | --- |
| Home | Describe a task, answer questions and see recent deliveries. |
| Agent conversation | Chat, inspect tool output, attach context and continue previous conversations. |
| Workspace | Open several agents together, resize panels, use Auto or Split, save layouts and track a shared Docket checklist. |
| Inbox | Review finished files, answer questions and browse the Team tab. |
| Activity | Follow delegated tasks and their results. |
| Notes | Read and edit the shared Markdown Brain and explore linked notes. |
| Usage | View recorded token history, available provider limits and OpenRouter budget information. |

Search in the sidebar or press **⌘K** to find agents, views, settings and actions. The settings button is at the bottom of the sidebar.

![Home with a task composer and recent deliveries](screenshots/home.png)

*Screenshots use fictional demo data rendered by the current frontend.*

## Conversations and Workspace

Click an agent in the sidebar to open its conversation. Replies stream into the chat; tool rows expand to show details. Use the composer to add files, paste context, quote replies or dictate. Model, effort, working folder and context information are shown with the conversation.

Start a fresh conversation with **⌘N** and browse previous conversations with **⌘J**. Stop a reply with **⌘.**. **⌘T** switches between the conversation and its interactive terminal. Provider permissions still apply; respond to the permission prompts that appear during work.

Use **Workspace** in the sidebar, **⌘G**, or an agent’s **Open in Workspace** control to work with several agents on screen. Resize panels with the gutters. Auto and Split provide starting layouts; saved layouts preserve arrangements you want to reuse. The Docket button shows a shared checklist where you and agents can add items, mark work in progress and check off finished work.

Closing the window or choosing **Quit Blackseal** leaves the daemon and agents running. Choose **Blackseal → Quit and Stop All Agents** to stop them all. Keep This Mac Awake, in the sidebar or General settings, prevents sleep while agents work; the display can still sleep.

## Teamwork and finished work

Agents have permanent IDs, unique names and optional role tags. A role can attach instructions from `Roles/<tag>.md` in the Brain. Teammates can address an agent by name or route work to a role such as `reviewer`.

The built-in team tool supports messages, delegated tasks and second opinions. An incoming message can wake an idle agent, subject to Team settings and usage limits. Results return to the agent that delegated the task. Agents receive the context included in the handoff; they do not automatically share their entire conversations.

**Settings → Team** controls automatic work, usage reserves, context handoff and whether agents can delegate to peers or higher levels. Continue After Usage Resets can be set for the team or individually for each agent, including from Agent Info. Second opinions use separate provider requests and count against provider usage. They can be disabled there too.

Agents use the Docket once they have a plan and skip it for quick answers. They report work, checks and blockers in chat.

**Inbox** receives finished files for review. Questions and inter-agent messages have their own views. Use **Files**, **Questions**, **Archived** or **Team** to narrow the list. Select an item to read it. Delivered files can be opened, previewed with Quick Look, shared or revealed in Finder. Archiving a delivery does not delete the file. Answering an agent’s question can wake it to continue.

**Activity** groups tasks with their results so you can follow who asked for work and what came back.

## Projects and Notes

The folder control at the bottom of the sidebar selects the shared working folder. Agent details let an agent use a different folder or an optional separate git worktree. Worktree merges use the configured project check before fast-forwarding the base.

**Notes** opens the shared Brain, a folder of Markdown files. It includes regular notes, agent briefs and role instructions. Edit notes in the app; edits save automatically. Link notes with `[[Title]]`, search or filter them, and open **Vault Map** to explore their connections. If a save fails or conflicts with another edit, preserve the edits offered by the app before refreshing.

![Notes showing a shared launch brief](screenshots/notes.png)

You can choose another notes folder, including a mounted or synced folder. Synchronization is handled by that service, not Blackseal. Use a dedicated folder and consider version history when several people or devices edit it.

## Connections and tools

**Settings → Connections** shows provider setup and the OpenRouter key. Local model servers are configured when adding an agent and need a compatible harness. OpenRouter keys and custom server definitions use Electron’s encrypted storage on macOS.

**Settings → Tools and Servers** connects MCP servers. Import a discovered local configuration or add a command or HTTP server, then enable it for the intended agents. Restart affected sessions so launch-time configuration takes effect. Provider-managed plugins and project configuration can also apply; inspect the provider’s actual tool list when diagnosing a connection.

Only connect commands and servers you trust. They run with the permissions of your Mac account and may communicate with external services.

## Mac Control

Open **Settings → Mac Control**, allow Accessibility in macOS System Settings, then choose **Allow for 10 Minutes** for an agent. In development, macOS may identify Electron as the responsible app. Restart it if macOS requires that after granting access.

Use **Stop** in Mac Control or **⌘⇧Esc** from any app to revoke the grant. Granting access to another agent replaces the previous grant. Blackseal refuses to grant control if its emergency shortcut is unavailable.

The built-in desktop tool uses macOS Accessibility to list apps, inspect accessible controls, invoke their actions and set writable text. It does not capture screenshots. Before inspected text or app lists are returned to the model, Blackseal asks you to share the result. Custom canvases, protected fields and some web views need a different integration.

The grant controls Blackseal’s own desktop bridge. Provider tools, shell commands and other MCP servers have their own permissions. Accessible content you approve may be sent to the selected provider.

## Dictation

Use the microphone in the composer or **⌘⇧D**. Allow microphone and speech access when macOS prompts. Blackseal requires on-device recognition for the current language and limits each recording to 55 seconds. Review the transcription before sending it. Blackseal does not write dictation audio to disk; provider-native voice features follow their own settings.

## Usage and privacy

**Usage** reads local provider logs and shows token history and provider allowances when available. It can include sessions outside Blackseal. Missing logs, resumed sessions and provider format changes can affect coverage. Subscription token counts are not a dollar bill; check the provider for authoritative allowance and billing details.

Blackseal stores settings and records under `~/Library/Application Support/Blackseal` by default. The Brain and project files live in their selected folders. Mail is persisted across restarts, with the newest 300 items retained. Do not upload your profile, provider logs, credentials or private Brain to the repository.

Blackseal has no account, analytics or hosted relay. Providers and connected tools may receive prompts, approved app content and file data and may retain logs. Review their settings for retention and telemetry. Local process permissions do not isolate tools from other code running as your Mac user.

## Keyboard shortcuts

These are the defaults. Change them in **Settings → Keyboard**.

| Shortcut | Action |
| --- | --- |
| ⌘K | Search and commands |
| ⌘0 | Home |
| ⌘1–9 | Focus an agent |
| ⌘G | Workspace |
| ⌘I | Inbox |
| ⌘B | Notes |
| ⌘U | Usage |
| ⌘, | Settings |
| ⌘⇧N | New agent |
| ⌘N | New conversation |
| ⌘J | Conversation history |
| ⌘T | Show or hide terminal |
| ⌘. | Stop reply |
| ⌘⇧I | Agent info |
| ⌘⇧D | Dictate |
| ⌘⇧Esc | Revoke Mac Control |

## Build on macOS

Install Node.js with npm and its headers, and Xcode command line tools. Then, from the checkout:

```sh
npm ci
npm start
```

Dependency installation also generates icons and compiles the native helpers. For validation, run the unit test that covers your change:

```sh
node --test test/renderer.test.cjs
```

`npm test` runs all unit test files. The smoke and `v2-*` scripts are for explicitly requested test-build checks; see [repository instructions](../AGENTS.md).

`npm run package` creates a locally signed Mac app for the current architecture in a temporary folder. Pass `--out DIR` to choose an output folder or `--zip` to produce a shareable ZIP:

```sh
npm run package -- --zip
```

The preview uses ad-hoc signing, without Apple Developer ID signing or notarization. For distribution, sign and notarize a reviewed build, or build locally. Do not disable Gatekeeper.

## Build on Windows

The same source builds the Windows app. Install Node.js with npm, then run the same commands from the checkout:

```sh
npm ci
npm start
npm run package -- --zip
```

`npm run package` builds for the system it runs on. On Windows it creates an unsigned x64 app; pass `--arch arm64` for ARM. `npm run package:windows` makes the Windows app from a Mac. Dictation, Mac Control and in-app updates are not available on Windows. Liquid Glass uses your desktop wallpaper there; it follows the Windows **Transparency effects** setting.

Run **Check Blackseal.cmd** beside `Blackseal.exe` to test a build. It uses separate data and saves a report and pictures in `check results`.

### Updates

Keep one installed app, one source checkout and your Brain folder. Use **Settings → Software Update** or run `npm run update` from the checkout.

The updater fetches and fast-forwards the upstream branch, exports the commit to a temporary folder, installs dependencies, runs tests and packages the app. It verifies the build and signature before replacing the installed bundle after Blackseal quits. Application data and the Brain live outside the bundle and are retained.

Updates reject tracked changes or a checkout that has diverged from upstream. Untracked files are not included in the build. `npm run update -- --check` reports status; `--dry-run` builds and verifies without installing.

## Source map

- [Repository instructions and module map](../AGENTS.md)
- [Current frontend structure](../design/README.md)
- [Contribution and validation workflow](../CONTRIBUTING.md)
- [Screenshot workflow](screenshots/README.md)

`PLAN.md`, `notes.md` and `docs/INTEGRATION.md` are historical plans and implementation records, not the current user guide.
