# Blackseal

A local-first desktop workspace for a team of AI agents. Run **Claude Code**, **Codex CLI**, **Gemini (Antigravity)**, and external bots together in one Rust + Tauri v2 app — with native subagent viewing, auto-isolated Git worktrees, inline diff & PR review, shared notes, and a background daemon.

![Blackseal Workspace with three agent conversations open together](docs/screenshots/workspace.png)

*The current interface with fictional demo conversations on a sample Rust project (`Helios`). Lyra coordinates parallel worktrees, Orion implements a lock-free ring buffer with subagents, and Halley audits the diff.*

## Why Blackseal

- **Multi-provider team in one app.** Work with Claude, Codex, Gemini, OpenRouter, local model servers, shell agents, and custom external bots side by side. Organize agents into collapsible sidebar folders and keep your open/closed layout saved across restarts.
- **Native subagent viewer.** Watch subagents spawned directly by Claude (`Agent`), Codex (`SubAgentActivity`), and Gemini (`invoke_subagent`) with live status, steps, and inline output inspection — separate from teammate delegations.
- **Auto-isolated Git worktrees.** Parallel write delegations automatically get their own local Git worktree so teammates never stomp on the same checkout, while read-only reviews stay in place.
- **Repo-first diff, commit, push & PR review.** Review colored inline diffs across a repository, click line numbers to send feedback straight to an agent, undo individual files, switch or create branches, commit, push to GitHub, and open pull requests in one live-updating drawer.
- **External Bot & Daemon Bridge.** Connect existing headless bots (Grok bots, Python scripts, n8n, Zapier, Slack/Discord bots) as teammates using the local `blackseal bot` CLI or the optional, off-by-default token-protected HTTP API — keeping all their existing automations and integrations intact.
- **Paired Computers & Isolated Workers.** Pair another Mac or Windows PC over Tailscale/LAN to run compute jobs and SHA-256-verified file transfers with zero SSH via the `computer` MCP tool. On Windows, optional 1-click setup isolates remote jobs under a non-admin `blacksealworker` account.
- **Mobile Web View & Media Streaming.** Monitor agents, reply, and view Inbox images, videos, audio, PDFs, and HTML previews from your phone over Tailscale Serve or LAN — streamed directly from disk with HTTP `Range` support and zero duplicate copies.
- **Shared Docket & Markdown Brain.** Organize tasks into movable **Docket** folders that both you and agents can manage. Keep briefs, roles, and project knowledge in local Markdown **Notes** with linked views.
- **Background daemon.** Keeps agents running when you close or quit the window client. Team settings control automatic wakes, concurrency (up to uncapped), usage reserves, and handoffs.

| Focused conversation & subagents | Git diff, commit & PR review |
| --- | --- |
| ![Agent conversation with active native subagents and benchmark output](docs/screenshots/chat.png) | ![Git Changes drawer showing inline colored diff, worktree banner, commit and PR controls](docs/screenshots/review.png) |

| Home overview | Finished work & Inbox |
| --- | --- |
| ![Home showing agents needing approval, working now, and ready to review](docs/screenshots/home.png) | ![Inbox with a completed benchmark summary and file cards](docs/screenshots/inbox.png) |

## Providers and tools

Use **Claude Code**, **Codex CLI**, or **Antigravity** (for Gemini). OpenRouter and local model servers run through a supported Claude Code or Codex harness. You can also connect **command**, **shell**, and **External Bot** agents. Provider access, authentication, and billing stay with your chosen services.

Connect MCP servers in **Settings → Tools and Servers**, choose which agents can use them, and assign shared or per-agent project folders.

## Run from source

**Requirements:** macOS or Windows, Node.js 22+ and npm, Rust (`rust-toolchain.toml`), and a supported provider CLI installed and signed in. On macOS, install Xcode command line tools (`xcode-select --install`).

### macOS

```sh
git clone https://github.com/BlacksealApp/Blackseal.git
cd Blackseal
npm ci
npm run package -- --preview --out build/preview
BLACKSEAL_DATA="$PWD/build/preview-data" "build/preview/Blackseal Preview.app/Contents/MacOS/Blackseal"
```

### Windows

Windows Tauri builds, Clippy checks, unit tests, and installers (`.exe`, `.msi`) are built and verified in [Windows Tauri CI](.github/workflows/windows-tauri.yml). You can download the `Blackseal-windows-x64` artifact from Actions or build from source:

```powershell
git clone https://github.com/BlacksealApp/Blackseal.git
cd Blackseal
npm ci
cargo build --release --locked -p blackseal --target-dir target
New-Item -ItemType Directory -Force build | Out-Null
Copy-Item target/release/blackseal.exe build/blackseal-x86_64-pc-windows-msvc.exe -Force
Copy-Item target/release/blackseal.exe build/blackseal.exe -Force
cargo build --release --locked -p blackseal-app --features tauri/custom-protocol --target-dir target
Set-Location crates/app
npx --yes @tauri-apps/cli@2 build --config tauri.windows.conf.json --no-sign --bundles nsis,msi
```

On first launch, open **Settings → Connections**, then add an agent with **+** beside Team. For setup, shortcuts, privacy, packaging, and updates, read the [user guide](docs/GUIDE.md). For contributions and validation, see [CONTRIBUTING.md](CONTRIBUTING.md).

> **Beta builds:** Pre-release macOS DMGs are not Apple-notarized yet and Windows installers are unsigned (`--no-sign`), so Gatekeeper (macOS) and SmartScreen (Windows) may show an unrecognized-developer warning on first launch.

## Security and privacy

Settings, chat records, and the Brain live on your computer. Blackseal has no account or hosted relay; your chosen providers and MCP tools receive prompts and tool output under their own terms. External bot (`bsb_...`), remote daemon (`bsr_...`), and mobile (`bsm_...`) tokens are stored only as SHA-256 hashes. Keep remote sharing (`48195`) and mobile access (`48196`) on Tailscale or a trusted local network.

Mac Control uses macOS Accessibility and requires an explicit, temporary grant. See [SECURITY.md](SECURITY.md) and the [privacy and Mac Control details](docs/GUIDE.md#mac-control).

## Inside the app

A Tauri v2 window renders the interface; a separate Rust service (`crates/blackseal`) owns agents, chats, git worktrees, and background work. Small Swift helpers handle macOS integration. The UI is strict TypeScript with xterm.js and Lucide.

- [User guide](docs/GUIDE.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [Trademark policy](TRADEMARK.md)
- [Screenshot workflow](docs/screenshots/README.md)

## License

Licensed under the [Apache License 2.0](LICENSE). The **Blackseal** name, logo, and icons remain reserved; see [TRADEMARK.md](TRADEMARK.md).

Designed and maintained by Dashiell Spencer, with AI agents working inside Blackseal contributing much of the implementation.
