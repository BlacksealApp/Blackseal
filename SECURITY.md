# Security Policy

## Reporting a Vulnerability

Please report security issues privately through GitHub Security Advisories on [BlacksealApp/Blackseal](https://github.com/BlacksealApp/Blackseal/security/advisories/new) instead of opening a public issue.

Include a short description, steps to reproduce, and the affected platform (macOS or Windows) and version/commit.

## Security Model

- **Local-first storage:** Settings, chat records, and the Markdown Brain live on your computer. Blackseal has no hosted account or relay.
- **Provider CLIs:** Prompts, files, and tool output are sent to whichever providers and MCP servers you configure under their own terms and authentication.
- **Secrets:** Provider keys are stored in macOS Keychain or Windows Credential Manager. External bot (`bsb_...`), remote daemon (`bsr_...`), and mobile (`bsm_...`) tokens are stored only as SHA-256 hashes.
- **External Bot HTTP API:** Disabled by default. When enabled, it binds to `127.0.0.1:48190` and requires a valid `Authorization: Bearer bsb_...` token on every endpoint. If you expose it beyond loopback, place it behind TLS, Tailscale, or a reverse proxy.
- **Remote Daemon & Paired Computers (`48195`):** Optional and protected by `bsr_...` tokens or short-lived, rate-limited 6-digit pairing codes (120 s TTL, 5 attempts). Because this is a raw TCP protocol without built-in TLS, **use it over Tailscale, WireGuard, or an SSH tunnel** rather than exposing port `48195` directly to the public internet. File transfers are sandboxed to the configured work folder (`RemoteWork` by default) and block credential files/paths.
- **Isolated Windows Compute Workers:** On Windows, [scripts/setup-worker-account.ps1](scripts/setup-worker-account.ps1) creates a non-admin `blacksealworker` local account with `SeBatchLogonRight`, restricted ACLs (`C:\BlacksealWork` and `C:\ProgramData\BlacksealWorker`), and a separate copy of `blackseal.exe`. Auto-approved remote jobs also apply command/program guardrails against credential theft and download-and-execute patterns; switch Approval to **Ask** when running untrusted commands on a non-isolated machine.
- **Mobile Web View (`48196`):** Optional and token-protected (`bsm_...`). Binds to loopback by default unless you explicitly enable Wi-Fi access or expose it via Tailscale Serve (`https://...ts.net`). Inbox files stream on demand via `/api/mail-file` with `Range` support; inline `.html` and `.svg` attachments are served with `Content-Security-Policy: sandbox allow-scripts` (opaque origin, no `allow-same-origin`) so they cannot access your mobile token or `/api/*` endpoints.
- **Tailscale & Taildrop:** Uses your existing local `tailscale` CLI session for private HTTPS preview links (`tailscale serve`) and device-to-device file sends (`tailscale file cp`). Blackseal never configures Tailscale Funnel or public internet exposure.
- **Mac Control:** Uses macOS Accessibility and requires an explicit, temporary per-agent grant (10 minutes, revocable anytime with `⇧⌘Esc`).
- **Beta Release Signing:** Pre-release macOS DMGs use a self-signed local certificate (not Apple Developer ID / notarized) and Windows installers are built with `--no-sign`, so Gatekeeper and SmartScreen warnings are expected until formal code signing is configured.
