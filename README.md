# Blackseal

A Mac app where AI coding agents from different providers work as one team. Claude, Codex and Gemini agents run side by side, hand each other tasks, review each other's work and deliver finished files to one inbox. Built in Blackseal.

![Five agents fixing an updater bug together](docs/screenshots/team.png)

*Demo profile replaying a real Blackseal fix. Lyra (Claude) finds the bug and splits the work: Orion (Codex) writes the fix, Halley (Gemini) reviews it, Atlas (Gemini) smoke-tests it and Vesta (Claude) writes the release note.*

## What it does

- **One team, any provider.** Runs Claude Code, Codex, Antigravity (Gemini), OpenRouter and local model servers in one workspace, up to 12 agents.
- **Agents work together.** They message, delegate and consult each other by name or role (`to: "reviewer"`). Results come back and wake the sender.
- **Work continues in the background.** Idle agents wake when a task arrives and finish it without you watching, within per-turn token budgets and a daily cap.
- **Shared memory and output.** A local Markdown Brain holds notes and briefs. Finished files arrive in the Mailroom.

| | |
|---|---|
| ![Lead agent delegating, collecting the review and delivering](docs/screenshots/delegation.png) | ![Team Inbox showing the hand-offs](docs/screenshots/inbox.png) |

## Design choices

- **Orchestrator, not another harness.** Wraps the native CLIs, so upstream model and tool improvements carry through.
- **Permanent agent IDs.** Mail, chats and plans point to IDs, so renaming or removing an agent never misroutes work.
- **Bounded autonomy.** Token budgets and spend logging on every wake. Optional git worktree per agent, merged one at a time after checks.
- **Local-first.** No account, analytics or hosted relay. API keys are encrypted with Keychain. Mac control needs a revocable 10-minute grant.
- **Safe self-updates.** Builds and tests in a temporary folder, verifies the signature, and swaps the app only once it knows Blackseal has quit.

## How it was built

I designed the architecture, wrote the requirements, reviewed the designs and tested each release. AI agents working inside Blackseal wrote most of the code. About 19k lines of Electron, Node and Swift, with 14 unit test suites and an Electron smoke test.

## Run it

Needs macOS on Apple Silicon, Node.js, Xcode command line tools and at least one signed-in CLI (Claude Code, Codex or Antigravity).

```sh
npm ci
npm test
npm start
```

Setup, Mac control, privacy, building and updating: [docs/GUIDE.md](docs/GUIDE.md).

Private repository, read access by invitation. All rights reserved ([LICENSE](LICENSE)).
