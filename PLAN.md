# Blackseal • macOS build plan

Historical design notes for the original terminal interface. For current behavior, see the [README](README.md), [user guide](docs/GUIDE.md) and [frontend map](design/README.md). This plan does not describe the current interface.

A personal workspace for each team member. Four real, independently started terminals share a project. No automatic hiring, polling agents or model calls at startup.

1. Prove the desktop bridge first. Give both CLIs a local stdio MCP server with a per-session capability. Let the operator grant one terminal temporary access to the Mac, inspect permissions and revoke access immediately. Use macOS Accessibility references directly. No screenshots. Avoid depending on another desktop app's private interfaces.
2. Connect four resizable PTYs to a signed-in Claude Code, Codex or shell. Preserve native interactive prompts. Keep sessions live while the window is hidden. No API billing setup.
3. Add a persistent mailroom for final responses and deliberate file deliveries. Show measured usage from local provider logs with cache separation, provenance and reset times where available.
4. Manage MCP entries in the UI and apply per-pane selections on launch. Keep credentials out of the repository and provider globals. Provide a way to bring existing connections in.
5. Put colors, typography, illustration and layout in a separate design directory. Package for Mac, check terminal I/O, tool negotiation and delivery, and document what still requires real OS grants or signing.

Release criteria for wider distribution: test on another Mac, verify both providers on real accounts, approve and revoke macOS permissions, sign with Developer ID and notarize. No shared credentials, remote server or Windows dependency in this build.

## Provider docket

- Gemini Neon — verify the model identifier and account access, then add its model adapter, streaming responses, cancellation and quota display.
- OpenRouter — add a model picker with explicit routing and cost information. Evaluate direct local inference separately so a user can keep prompts on-device.
