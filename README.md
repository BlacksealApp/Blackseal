# Blackseal

A local-first desktop workspace for a team of AI agents. Work with Claude, Codex and Gemini in one app, organize agents into folders, give them tasks, and follow their conversations, handoffs and finished work.

![Blackseal Workspace with three agent conversations open together](docs/screenshots/workspace.png)

*The current interface with fictional demo conversations. Lyra coordinates a release, Orion implements the changes, and Halley reviews them.*

## Work with your team

Start on **Home**: describe a task and choose an agent, or let Blackseal assign it. Open an agent from the sidebar for a focused conversation, or bring several into **Workspace** to follow them together.

- **Conversations with context.** Streaming replies, expandable tool calls, attachments, conversation history, model and effort controls, and an interactive terminal when you need it.
- **Agents that collaborate.** Teammates message, delegate and request second opinions by name, role or sidebar folder (e.g. picking an idle agent from a Review folder). **Activity** shows task handoffs and results; the shared **Docket** in Workspace tracks what needs doing.
- **Chat replies and file review.** Agents report their work in chat and send finished files to Inbox for review. Answer questions there or browse messages between agents in the Team tab.
- **Shared notes.** **Notes** opens a local Markdown Brain for briefs, roles and project knowledge, with linked notes and a vault map.
- **Background work you can manage.** A daemon keeps agents running when you close or quit the window client. Team settings control automatic work, usage reserves and delegation. **Usage** shows recorded tokens and available provider limits.

| Focused conversation | Finished work |
| --- | --- |
| ![Agent conversation with model controls and a message composer](docs/screenshots/chat.png) | ![Inbox with a completed release summary](docs/screenshots/inbox.png) |

## Providers and tools

Use Claude Code, Codex CLI or Antigravity for Gemini. OpenRouter and local model servers run through a supported Claude Code or Codex harness. You can also add command and shell agents. Provider access, authentication and billing remain with your chosen services.

Connect MCP servers in **Settings → Tools and Servers**, choose which agents can use them, and give agents a shared project folder or their own working folders. Optional git worktrees let agents work in separate copies.

## Run from source

You need macOS, Node.js and npm, Xcode command line tools, Rust, and a supported provider CLI installed and signed in. Windows Tauri builds (`blackseal.exe` and `blackseal-app.exe`) are verified on `windows-latest` CI; full Windows runtime daemon/ConPTY support is in progress.

```sh
git clone https://github.com/oMustang/Blackseal.git
cd Blackseal
npm ci
npm run package -- --preview --out build/preview
BLACKSEAL_DATA="$PWD/build/preview-data" "build/preview/Blackseal Preview.app/Contents/MacOS/Blackseal"
```

On first launch, open **Settings → Connections**, then add an agent with **+** beside Team. Choose its provider, model and working folder. Describe a task on Home or open the agent to chat.

For setup, shortcuts, privacy, packaging and updates, read the [guide](docs/GUIDE.md). For contributions and validation, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Local workspace, connected models

Settings, chat records and the Brain live on your Mac. Blackseal has no account or hosted relay. Your provider and connected tools can send prompts, files and tool output to external services under their own settings. Local-first does not mean offline.

Mac Control uses macOS Accessibility and requires an explicit, temporary grant. Review the [privacy and Mac Control details](docs/GUIDE.md#mac-control) before enabling it.

## Inside the app

A Tauri window shows the interface; a separate Rust service owns agents, chats and background work. Small Swift helpers provide Mac integration. The interface is TypeScript with xterm.js and Lucide.

- [User guide](docs/GUIDE.md)
- [Interface and frontend map](design/README.md)
- [Repository instructions and code map](AGENTS.md)
- [Screenshot workflow](docs/screenshots/README.md)

Designed and maintained by Dashiell Spencer, with AI agents working inside Blackseal contributing much of the implementation.

All rights reserved. Repository access does not grant permission to use or redistribute the code; see [LICENSE](LICENSE).
