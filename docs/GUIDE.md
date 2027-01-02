# Blackseal guide

Blackseal is a Mac and Windows workspace for AI agents. The [README](../README.md) gives the overview; this guide follows the current sidebar and settings.

## Get started

1. [Download Blackseal](https://github.com/BlacksealApp/Blackseal/releases/latest). Choose the arm64 DMG for Apple silicon or the x64 setup EXE for Windows. You can also [build from source](../README.md#run-from-source).
2. Start with one provider. Install Claude Code, Codex CLI or Antigravity for Gemini and sign in with that provider. Check **Settings → Connections** in Blackseal. OpenRouter and local models need a supported Claude Code or Codex harness.
3. Choose a project folder at the bottom of the sidebar. Start with a small project you know well.
4. Click **+** beside **Team**, choose a provider and model, and name your agent.
5. On **Home**, select that agent and try the prompt below. Open the conversation to review the response.

> Find the entry point for this project. Show me the first function it calls and link both files with line numbers. Leave the files unchanged.

Check one of the references against your code. When you add a second agent, open **Workspace** to follow both conversations. Each agent can inherit the shared folder or use its own. Existing sessions keep the folder they launched in.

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
| Usage | View token history, estimated API costs, provider limits and OpenRouter budget information. |

Search in the sidebar or press **⌘K** to find agents, views, settings and actions. The settings button is at the bottom of the sidebar.

![Home with a task composer and recent deliveries](screenshots/home.png)

*Screenshots use fictional demo data rendered by the current frontend.*

## Conversations and Workspace

A soft glow around an agent’s icon in the sidebar means it’s working. Click the agent to open its conversation. Replies stream into the chat; tool rows expand to show details. Use the composer to add files, paste context, quote replies or dictate. Model, effort, working folder and context information are shown with the conversation.

Handoffs appear as one thread in conversation history. **Show earlier messages** loads prior messages on demand. Use **⌘F** or **Find in conversation** to search messages across linked parts and jump to a result. Replies stay in the active part. Earlier messages do not extend the model’s context. Choose **Show individual parts** in the history menu to open a specific session. New conversations stay separate.

Agents can pass a conversation ID to the conversations search tool to limit results to its linked sessions. Matches retain the original session ID and message number for precise reads. Removed sessions, missing provider logs and older rollovers without saved links can leave gaps.

Start a fresh conversation with **⌘N** and browse previous conversations with **⌘J**. Stop a reply with **⌘.**. **⌘T** switches between the conversation and its interactive terminal. Provider permissions still apply; respond to the permission prompts that appear during work.

Use **Workspace** in the sidebar, **⌘G**, or an agent’s **Open in Workspace** control to work with several agents on screen. Resize panels with the gutters. Auto and Split provide starting layouts; saved layouts preserve arrangements you want to reuse. The Docket button shows a shared checklist where you and agents can add items, mark work in progress and check off finished work.

On Mac, closing the window or choosing **Quit Blackseal** leaves the daemon and agents running while the Mac stays awake. Choose **Blackseal → Quit and Stop All Agents** to stop them all. On Windows, closing the window quits the app. Keep the host awake and connected throughout long jobs.

## Work from another device

**Choose where the work will run.** If you want to close your laptop while a desktop renders, start with the desktop as host. Set up the provider, project files and render tools there. Keep Blackseal open on the desktop.

1. On the desktop, go to **Settings → General → Other computers**. Turn on **Share this computer**. If access is limited to this computer, choose **Allow other computers**. Select **Show 6-digit code**. Only share with trusted devices on a private network.
2. On the laptop, use **Join another computer → Connect** in the same section. Enter the desktop’s address and pairing code and follow the restart prompt. Verify the host name and project folder before starting a job.
3. On the host, use **Settings → General → Phone** to turn on **Phone access** and pair the phone. For access away from home, configure **Away from home** with Tailscale. Test the phone on cellular data before leaving.
4. Ask the agent to deliver a small preview to **Inbox**. Open it on your phone. You need a working connection to see new results. If you go offline, the host can keep working and you can reconnect later.

**Use a paired worker** when you only need its GPU or another tool. The original computer still hosts the workspace. Keep it awake to collect results.

**Make host** moves workspace state to a paired computer and replaces its workspace. Save anything you need on both computers first. Finish active work before switching. Isolated workers cannot become hosts. The transfer includes conversations and Inbox records. Project folders, external files, provider sign-ins and phone connections need separate setup. Follow the restart prompts and verify the new host before sending work.

**Disconnect** returns the window to its local workspace after a restart. It does not copy remote changes back. To see the desktop’s latest Inbox on your laptop, stay connected to that desktop.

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

**Settings → Connections** shows provider setup, the OpenRouter key, and **External Bots & Daemon API** (connect local or cloud bots via the `blackseal bot` CLI or optional token-protected HTTP API). Local model servers are configured when adding an agent and need a compatible harness. Provider secrets use macOS Keychain or Windows Credential Manager; bot tokens are stored only as SHA-256 hashes.

**Settings → Tools and Servers** connects MCP servers. Import a discovered local configuration or add a command or HTTP server, then enable it for the intended agents. Restart affected sessions so launch-time configuration takes effect. Provider-managed plugins and project configuration can also apply; inspect the provider’s actual tool list when diagnosing a connection.

Only connect commands and servers you trust. They run with the permissions of your Mac account and may communicate with external services.

## Mac Control

Open **Settings → Mac Control**, allow Accessibility in macOS System Settings, then choose **Allow for 10 Minutes** for an agent. Restart Blackseal if macOS requires that after granting access.

Use **Stop** in Mac Control or **⌘⇧Esc** from any app to revoke the grant. Granting access to another agent replaces the previous grant. Blackseal refuses to grant control if its emergency shortcut is unavailable.

The built-in desktop tool uses macOS Accessibility to list apps, inspect accessible controls, invoke their actions and set writable text. It does not capture screenshots. Before inspected text or app lists are returned to the model, Blackseal asks you to share the result. Custom canvases, protected fields and some web views need a different integration.

The grant controls Blackseal’s own desktop bridge. Provider tools, shell commands and other MCP servers have their own permissions. Accessible content you approve may be sent to the selected provider.

## Dictation

Use the microphone in the composer or **⌘⇧D**. Allow microphone and speech access when macOS prompts. Blackseal requires on-device recognition for the current language and limits each recording to 55 seconds. Review the transcription before sending it. Blackseal does not write dictation audio to disk; provider-native voice features follow their own settings.

## Usage and privacy

**Usage** reads local provider logs and shows token history and provider allowances when available. It can include sessions outside Blackseal. Today, Week and Month cover the current local day, seven days and 28 days respectively. Open the small API total to see models, token counts, cost drivers and exclusions. Select a provider to see its subtotal. Estimates cover text tokens at standard USD API rates as of January 1, 2027. Check provider statements for actual charges. Subscriptions, service tiers, tools and other fees can produce different results.

Blackseal counts each recorded request once and prices cache reads and writes separately where available. It assumes short writes when the duration is missing. The rate table covers [Claude Opus and Sonnet 5.5–5.6, Haiku 5.5 and Opus 4.8](https://platform.claude.com/docs/en/about-claude/pricing), [GPT-6.3 Astra, 6.2 Sol, 6.1 Terra and 6 Luna](https://developers.openai.com/api/docs/pricing), [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol), and [Gemini Carbon, Helium, Hydrogen and Neon](https://aistudio.google.com/docs/pricing). OpenRouter estimates use the published weighted average for [DeepSeek V4.1 Flash](https://openrouter.ai/deepseek/deepseek-v4.1-flash) on linked sessions. Unlinked Flash logs use the same reference rate and remain under the source that recorded them. The account balance and monthly spend are shown separately.

A partial estimate excludes requests without a matching rate or usable model. Older Gemini records can use the model saved with the chat. Agent estimates cover only retained session links. Missing logs and deleted chats can limit coverage. Blackseal ignores historical cumulative Claude cost counters when calculating these estimates.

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
| ⌘F | Find in the open conversation |
| ⌘T | Show or hide terminal |
| ⌘. | Stop reply |
| ⌘⇧I | Agent info |
| ⌘⇧D | Dictate |
| ⌘⇧Esc | Revoke Mac Control |

## Build on macOS

Install Node.js with npm, Xcode command line tools and [Rust](https://rustup.rs). Then, from the checkout:

```sh
npm ci
npm run package -- --preview --out build/preview
BLACKSEAL_DATA="$PWD/build/preview-data" "build/preview/Blackseal Preview.app/Contents/MacOS/Blackseal"
```

Dependency installation also generates icons and compiles the service and the native helpers. The preview has its own name and refuses to open without `BLACKSEAL_DATA`, so it never touches your real data. For validation, run the unit test that covers your change:

```sh
node --test test/renderer.test.cjs
```

`npm test` runs all Node tests and `cargo test --workspace` all Rust tests; see [CONTRIBUTING.md](../CONTRIBUTING.md).

`npm run package` creates a locally signed Mac app for the current architecture in a temporary folder. Pass `--out DIR` to choose an output folder or `--zip` to produce a shareable ZIP:

```sh
npm run package -- --zip
```

The preview uses ad-hoc signing, without Apple Developer ID signing or notarization. For distribution, sign and notarize a reviewed build, or build locally. Do not disable Gatekeeper.

### Updates

Keep one installed app, one source checkout and your Brain folder. Use **Settings → Software Update** or run `npm run update` from the checkout.

The updater fetches and fast-forwards the upstream branch, exports the commit to a temporary folder, installs dependencies, runs tests and packages the app. It verifies the build and signature before replacing the installed bundle after Blackseal quits. Application data and the Brain live outside the bundle and are retained.

Updates reject tracked changes or a checkout that has diverged from upstream. Untracked files are not included in the build. `npm run update -- --check` reports status; `--dry-run` builds and verifies without installing.

## More

- [Overview](../README.md)
- [Contribution and validation workflow](../CONTRIBUTING.md)
