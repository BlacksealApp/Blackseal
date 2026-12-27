# Security Policy

## Reporting a Vulnerability

Please report security issues privately through GitHub Security Advisories on [BlacksealApp/Blackseal](https://github.com/BlacksealApp/Blackseal/security/advisories/new) instead of opening a public issue.

Include a short description, steps to reproduce, and the affected platform (macOS or Windows) and version/commit.

## Security Model

- **Local-first storage:** Settings, chat records, and the Markdown Brain live on your computer. Blackseal has no hosted account or relay.
- **Provider CLIs:** Prompts, files, and tool output are sent to whichever providers and MCP servers you configure under their own terms and authentication.
- **Secrets:** Provider keys are stored in macOS Keychain or Windows Credential Manager. External bot tokens (`bsb_...`) are shown once and stored only as SHA-256 hashes.
- **External Bot HTTP API:** Disabled by default. When enabled, it binds to `127.0.0.1:48190` and requires a valid `Authorization: Bearer bsb_...` token on every endpoint. If you expose it beyond loopback, place it behind TLS, Tailscale, or a reverse proxy.
- **Mac Control:** Uses macOS Accessibility and requires an explicit, temporary per-agent grant (10 minutes, revocable anytime with `⇧⌘Esc`).
