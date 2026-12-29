use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

use serde::Serialize;
use serde_json::{Value, json};

use super::{Answer, Desk, text};
use crate::{
    models::Models,
    process::{Environment, hide_window},
    providers::Places,
    worktree::capture,
};

const MODELS_TIMEOUT: Duration = Duration::from_secs(30);
const STATUS_CONNECTED: &str = "connected";
const STATUS_CONFIGURED: &str = "configured";
const STATUS_NEEDS_SIGNIN: &str = "needs-signin";
const STATUS_FAILED: &str = "failed";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct ServerHealth {
    pub provider: String,
    pub name: String,
    pub transport: String,
    pub status: &'static str,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProviderHealth {
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub status: &'static str,
    pub detail: String,
    pub config_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct CatalogError {
    pub provider: String,
    pub message: String,
}

fn non_empty_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn display_command(command: &str) -> &str {
    Path::new(command)
        .file_name()
        .and_then(std::ffi::OsStr::to_str)
        .filter(|name| !name.is_empty())
        .unwrap_or("command")
}

fn looks_like_url(url: &str) -> Result<bool, &'static str> {
    let clean = url.trim();
    let Some((scheme, rest)) = clean.split_once("://") else {
        return Err("URL must start with https:// or http://localhost.");
    };
    let secure = scheme.eq_ignore_ascii_case("https");
    if !secure && !scheme.eq_ignore_ascii_case("http") {
        return Err("Use HTTPS or a local http://localhost endpoint.");
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.contains('@') {
        return Err("Remove embedded credentials from the server URL.");
    }
    let (host, port) = match authority.find(']') {
        Some(end) if authority.starts_with('[') => authority
            .split_at_checked(end + 1)
            .unwrap_or((authority, "")),
        _ => authority
            .find(':')
            .and_then(|at| authority.split_at_checked(at))
            .unwrap_or((authority, "")),
    };
    let port = port.strip_prefix(':').unwrap_or(port);
    if host.is_empty()
        || host.contains([' ', '<', '>', '^', '|', '\\'])
        || !(port.is_empty() || (!port.starts_with('+') && port.parse::<u16>().is_ok()))
    {
        return Err("Server URL is not valid.");
    }
    let is_local = ["localhost", "127.0.0.1", "[::1]"]
        .iter()
        .any(|local| host.eq_ignore_ascii_case(local));
    if !secure && !is_local {
        return Err("Use HTTPS or a local http://localhost endpoint.");
    }
    Ok(is_local)
}

fn is_path_command(command: &str) -> bool {
    command.contains('/') || command.contains('\\')
}

fn executable_at(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.is_file()
            && path
                .metadata()
                .is_ok_and(|meta| meta.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

fn command_available(command: &str, env: &Environment) -> bool {
    if is_path_command(command) {
        executable_at(Path::new(command))
    } else {
        env.binary(command).is_some()
    }
}

fn missing_bearer_var<'a>(config: &'a Value, env_has: &impl Fn(&str) -> bool) -> Option<&'a str> {
    non_empty_str(config, "bearer_token_env_var").filter(|var| !env_has(var))
}

fn inspect_server(
    provider: &str,
    name: &str,
    config: &Value,
    command_ok: &impl Fn(&str) -> bool,
    env_has: &impl Fn(&str) -> bool,
) -> ServerHealth {
    let make = |transport: &str, status: &'static str, detail: String| ServerHealth {
        provider: provider.to_owned(),
        name: name.to_owned(),
        transport: transport.to_owned(),
        status,
        detail,
    };
    if !config.is_object() {
        return make(
            "config",
            STATUS_FAILED,
            "Server entry must be an object.".to_owned(),
        );
    }
    let has_url = non_empty_str(config, "url").is_some();
    let kind = if has_url {
        if non_empty_str(config, "type") == Some("sse") {
            "sse"
        } else {
            "http"
        }
    } else {
        "stdio"
    };
    if config.get("enabled") == Some(&Value::Bool(false)) {
        return make(
            kind,
            STATUS_CONFIGURED,
            "Disabled in configuration.".to_owned(),
        );
    }
    if let Some(url) = non_empty_str(config, "url") {
        return match looks_like_url(url) {
            Err(hint) => make(kind, STATUS_FAILED, hint.to_owned()),
            Ok(is_local) => {
                if let Some(var) = missing_bearer_var(config, env_has) {
                    make(
                        kind,
                        STATUS_NEEDS_SIGNIN,
                        format!("Set {var} in your environment to authenticate this server."),
                    )
                } else if is_local {
                    make(
                        kind,
                        STATUS_CONNECTED,
                        "Valid local HTTP endpoint configured.".to_owned(),
                    )
                } else {
                    make(
                        kind,
                        STATUS_CONNECTED,
                        "Valid HTTPS endpoint configured.".to_owned(),
                    )
                }
            }
        };
    }
    let Some(command) = non_empty_str(config, "command") else {
        return make(
            kind,
            STATUS_FAILED,
            "Add a command or URL to finish configuring this server.".to_owned(),
        );
    };
    if !command_ok(command) {
        let short = display_command(command);
        return make(
            kind,
            STATUS_FAILED,
            format!("Executable \"{short}\" was not found on PATH. Install it or fix the path."),
        );
    }
    if let Some(var) = missing_bearer_var(config, env_has) {
        return make(
            kind,
            STATUS_NEEDS_SIGNIN,
            format!("Executable found, but environment variable {var} is not set."),
        );
    }
    let detail = if is_path_command(command) {
        "Executable found at configured path.".to_owned()
    } else {
        "Executable found on PATH.".to_owned()
    };
    make(kind, STATUS_CONNECTED, detail)
}

fn inspect_servers_map(
    provider: &str,
    servers: &Value,
    command_ok: &impl Fn(&str) -> bool,
    env_has: &impl Fn(&str) -> bool,
) -> Vec<ServerHealth> {
    let Some(map) = servers.as_object() else {
        return vec![ServerHealth {
            provider: provider.to_owned(),
            name: "(config)".to_owned(),
            transport: "config".to_owned(),
            status: STATUS_FAILED,
            detail: "MCP servers section must be an object.".to_owned(),
        }];
    };
    let mut names: Vec<&String> = map.keys().filter(|name| *name != "blackseal").collect();
    names.sort();
    names
        .into_iter()
        .filter_map(|name| {
            let config = map.get(name)?;
            Some(inspect_server(provider, name, config, command_ok, env_has))
        })
        .collect()
}

#[must_use]
pub(crate) fn parse_claude_mcp_json(
    raw: &str,
    command_ok: &impl Fn(&str) -> bool,
    env_has: &impl Fn(&str) -> bool,
) -> Vec<ServerHealth> {
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return vec![ServerHealth {
            provider: "claude".to_owned(),
            name: "(config)".to_owned(),
            transport: "config".to_owned(),
            status: STATUS_FAILED,
            detail: "Claude MCP config is not valid JSON. Check syntax in the config file."
                .to_owned(),
        }];
    };
    let Some(servers) = parsed.get("mcpServers") else {
        return Vec::new();
    };
    inspect_servers_map("claude", servers, command_ok, env_has)
}

#[must_use]
pub(crate) fn parse_codex_mcp_toml(
    raw: &str,
    command_ok: &impl Fn(&str) -> bool,
    env_has: &impl Fn(&str) -> bool,
) -> Vec<ServerHealth> {
    let Ok(table) = toml::from_str::<toml::Table>(raw) else {
        return vec![ServerHealth {
            provider: "codex".to_owned(),
            name: "(config)".to_owned(),
            transport: "config".to_owned(),
            status: STATUS_FAILED,
            detail: "Codex MCP config is not valid TOML. Check syntax in the config file."
                .to_owned(),
        }];
    };
    let Ok(parsed) = serde_json::to_value(table) else {
        return vec![ServerHealth {
            provider: "codex".to_owned(),
            name: "(config)".to_owned(),
            transport: "config".to_owned(),
            status: STATUS_FAILED,
            detail: "Could not inspect Codex MCP config.".to_owned(),
        }];
    };
    let Some(servers) = parsed.get("mcp_servers") else {
        return Vec::new();
    };
    inspect_servers_map("codex", servers, command_ok, env_has)
}

fn read_mcp_file(
    provider: &str,
    path: &Path,
    parse: impl FnOnce(&str) -> Vec<ServerHealth>,
) -> Vec<ServerHealth> {
    if !path.exists() {
        return Vec::new();
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return vec![ServerHealth {
            provider: provider.to_owned(),
            name: "(config)".to_owned(),
            transport: "config".to_owned(),
            status: STATUS_FAILED,
            detail: "Config file could not be read. Check file permissions.".to_owned(),
        }];
    };
    parse(&raw)
}

fn claude_has_oauth_marker(config_path: &Path) -> bool {
    fs::read_to_string(config_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .is_some_and(|value| {
            value
                .get("oauthAccount")
                .is_some_and(|account| !account.is_null())
        })
}

fn path_string(path: &Path) -> Option<String> {
    path.exists().then(|| path.to_string_lossy().into_owned())
}

fn check_claude_provider(
    env: &Environment,
    claude_home: &Path,
    config_path: &Path,
    env_has: &impl Fn(&str) -> bool,
) -> ProviderHealth {
    let installed = env.binary("claude").is_some();
    let config = path_string(config_path);
    if !installed {
        return ProviderHealth {
            id: "claude".to_owned(),
            name: "Claude Code".to_owned(),
            installed: false,
            status: STATUS_FAILED,
            detail: "CLI not installed. Install Claude Code in Connections settings.".to_owned(),
            config_path: config,
        };
    }
    let signed_in = claude_home.join(".credentials.json").is_file()
        || claude_has_oauth_marker(config_path)
        || env_has("ANTHROPIC_API_KEY")
        || env_has("ANTHROPIC_AUTH_TOKEN");
    let (status, detail) = if signed_in {
        (STATUS_CONNECTED, "Installed and sign-in detected.")
    } else {
        (
            STATUS_NEEDS_SIGNIN,
            "Installed. Run claude in a terminal to sign in.",
        )
    };
    ProviderHealth {
        id: "claude".to_owned(),
        name: "Claude Code".to_owned(),
        installed: true,
        status,
        detail: detail.to_owned(),
        config_path: config,
    }
}

fn check_codex_provider(
    env: &Environment,
    codex_home: &Path,
    config_path: &Path,
    env_has: &impl Fn(&str) -> bool,
) -> ProviderHealth {
    let installed = env.binary("codex").is_some();
    let config = path_string(config_path);
    if !installed {
        return ProviderHealth {
            id: "codex".to_owned(),
            name: "Codex".to_owned(),
            installed: false,
            status: STATUS_FAILED,
            detail: "CLI not installed. Install Codex in Connections settings.".to_owned(),
            config_path: config,
        };
    }
    let signed_in = codex_home.join("auth.json").is_file() || env_has("OPENAI_API_KEY");
    let (status, detail) = if signed_in {
        (STATUS_CONNECTED, "Installed and sign-in detected.")
    } else {
        (
            STATUS_NEEDS_SIGNIN,
            "Installed. Run codex login in a terminal to sign in.",
        )
    };
    ProviderHealth {
        id: "codex".to_owned(),
        name: "Codex".to_owned(),
        installed: true,
        status,
        detail: detail.to_owned(),
        config_path: config,
    }
}

fn check_antigravity_provider(env: &Environment, home: &Path) -> ProviderHealth {
    let installed = env.binary("agy").is_some();
    let gemini_dir = home.join(".gemini");
    let config = path_string(&gemini_dir);
    if !installed {
        return ProviderHealth {
            id: "antigravity".to_owned(),
            name: "Antigravity".to_owned(),
            installed: false,
            status: STATUS_FAILED,
            detail: "CLI not installed. Install Antigravity (agy) in Connections settings."
                .to_owned(),
            config_path: config,
        };
    }
    let (status, detail) = if gemini_dir.join("oauth_creds.json").is_file() {
        (STATUS_CONNECTED, "Installed and sign-in detected.")
    } else {
        (
            STATUS_CONFIGURED,
            "Installed. Run agy login in a terminal if requests fail.",
        )
    };
    ProviderHealth {
        id: "antigravity".to_owned(),
        name: "Antigravity".to_owned(),
        installed: true,
        status,
        detail: detail.to_owned(),
        config_path: config,
    }
}

fn openrouter_health(configured: bool, unlocked: bool) -> ProviderHealth {
    let (installed, status, detail) = if !configured {
        (
            false,
            STATUS_CONFIGURED,
            "No API key saved. Add one in Connections to use OpenRouter.",
        )
    } else if unlocked {
        (true, STATUS_CONNECTED, "API key saved and ready.")
    } else if cfg!(windows) {
        (
            true,
            STATUS_NEEDS_SIGNIN,
            "API key saved, but unavailable. Reopen Blackseal or save it again.",
        )
    } else {
        (
            true,
            STATUS_NEEDS_SIGNIN,
            "API key saved. Unlock Keychain or save it again.",
        )
    };
    ProviderHealth {
        id: "openrouter".to_owned(),
        name: "OpenRouter".to_owned(),
        installed,
        status,
        detail: detail.to_owned(),
        config_path: None,
    }
}

fn run_agy_models(exe: &Path, env: &crate::process::Env) -> Result<String, String> {
    let mut command = Command::new(exe);
    command.arg("models").env_clear().envs(env);
    hide_window(&mut command);
    let output = capture(&mut command, Some(MODELS_TIMEOUT))
        .map_err(|error| format!("Could not run agy models: {error}"))?;
    if let Some(problem) = output.problem("agy models") {
        return Err(problem);
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn check_codex_cache(codex_home: &Path) -> Option<String> {
    let cache = codex_home.join("models_cache.json");
    if !cache.exists() {
        return Some("Codex model cache not found yet. Run codex once to populate it.".to_owned());
    }
    match fs::read_to_string(&cache) {
        Ok(raw) if serde_json::from_str::<Value>(&raw).is_ok() => None,
        Ok(_) => Some("Codex models_cache.json is not valid JSON.".to_owned()),
        Err(_) => Some("Codex models_cache.json could not be read.".to_owned()),
    }
}

fn check_claude_config_json(claude_config: &Path) -> Option<String> {
    if !claude_config.exists() {
        return None;
    }
    match fs::read_to_string(claude_config) {
        Ok(raw) if serde_json::from_str::<Value>(&raw).is_ok() => None,
        Ok(_) => Some("Claude config file is not valid JSON.".to_owned()),
        Err(_) => Some("Claude config file could not be read.".to_owned()),
    }
}

fn build_connections_report(
    env: &Environment,
    codex_home: &Path,
    claude_home: &Path,
    openrouter: ProviderHealth,
    checked_at: i64,
) -> Value {
    let cli_env = env.cli();
    let places = Places::new(&env.home, &cli_env);
    let env_has = |name: &str| {
        cli_env
            .get(std::ffi::OsStr::new(name))
            .is_some_and(|value| !value.is_empty())
    };
    let command_ok = |command: &str| command_available(command, env);

    let providers = vec![
        check_claude_provider(env, claude_home, &places.claude, &env_has),
        check_codex_provider(env, codex_home, &places.codex, &env_has),
        check_antigravity_provider(env, &env.home),
        openrouter,
    ];

    let mut servers = read_mcp_file("claude", &places.claude, |raw| {
        parse_claude_mcp_json(raw, &command_ok, &env_has)
    });
    servers.extend(read_mcp_file("codex", &places.codex, |raw| {
        parse_codex_mcp_toml(raw, &command_ok, &env_has)
    }));

    json!({
        "providers": providers,
        "servers": servers,
        "checkedAt": checked_at,
    })
}

fn refresh_catalog_report(env: &Environment, codex_home: PathBuf, now: i64) -> Value {
    let cli_env = env.cli();
    let places = Places::new(&env.home, &cli_env);
    let mut errors = Vec::new();
    let mut models = Models::new(&env.home);

    if env.binary("codex").is_none() {
        errors.push(CatalogError {
            provider: "codex".to_owned(),
            message: "Codex CLI is not installed.".to_owned(),
        });
    } else if let Some(message) = check_codex_cache(&codex_home) {
        errors.push(CatalogError {
            provider: "codex".to_owned(),
            message,
        });
    }

    if env.binary("claude").is_none() {
        errors.push(CatalogError {
            provider: "claude".to_owned(),
            message: "Claude Code CLI is not installed.".to_owned(),
        });
    } else if let Some(message) = check_claude_config_json(&places.claude) {
        errors.push(CatalogError {
            provider: "claude".to_owned(),
            message,
        });
    }

    if let Some(exe) = env.binary("agy") {
        match run_agy_models(&exe, &cli_env) {
            Ok(stdout) => {
                let refreshed = models.refresh(now, env, |_, _| Ok(stdout));
                if !refreshed {
                    errors.push(CatalogError {
                        provider: "antigravity".to_owned(),
                        message: "agy models returned no usable models. Run agy login and retry."
                            .to_owned(),
                    });
                }
            }
            Err(message) => {
                errors.push(CatalogError {
                    provider: "antigravity".to_owned(),
                    message,
                });
            }
        }
    } else {
        errors.push(CatalogError {
            provider: "antigravity".to_owned(),
            message: "Antigravity CLI (agy) is not installed.".to_owned(),
        });
    }

    let catalog = models.list(&codex_home, &places.claude);
    json!({
        "codex": catalog.codex,
        "claude": catalog.claude,
        "antigravity": catalog.antigravity,
        "errors": errors,
        "at": now,
    })
}

impl Desk {
    pub(super) fn check_connections(&mut self, answer: Answer) {
        self.env.recheck();
        let env = self.env.clone();
        let codex_home = self.codex_home();
        let claude_home = self.claude_home();
        let sealed = text(self.state("keys"), "openrouter");
        let configured = !sealed.is_empty();
        let unlocked = configured && self.secrets.open(sealed, "OpenRouter").is_ok();
        let openrouter = openrouter_health(configured, unlocked);
        let checked_at = self.now;
        self.work(
            move || {
                build_connections_report(&env, &codex_home, &claude_home, openrouter, checked_at)
            },
            |desk, report| answer(desk, Ok(report)),
        );
    }

    pub(super) fn refresh_catalog(&mut self, answer: Answer) {
        self.env.recheck();
        let env = self.env.clone();
        let codex_home = self.codex_home();
        let now = self.now;
        self.work(
            move || refresh_catalog_report(&env, codex_home, now),
            |desk, report| {
                let home = desk.env.home.clone();
                desk.reload_models(&home);
                desk.sync();
                answer(desk, Ok(report));
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn has_secret(report: &[ServerHealth], secret: &str) -> bool {
        report
            .iter()
            .any(|row| row.name.contains(secret) || row.detail.contains(secret))
    }

    #[test]
    fn parses_claude_mcp_json_separately_and_hides_secrets() {
        let raw = r#"{
            "mcpServers": {
                "blackseal": { "command": "blackseal-bridge" },
                "linear": {
                    "command": "npx",
                    "args": ["-y", "@linear/mcp", "--token", "super-secret-arg"],
                    "env": { "LINEAR_API_KEY": "lin_secret_value_123" }
                },
                "remote": {
                    "type": "sse",
                    "url": "https://mcp.example.com/sse?token=url-secret-456",
                    "headers": { "Authorization": "Bearer hdr-secret-789" }
                },
                "missing_bin": {
                    "command": "definitely-missing-cli"
                }
            }
        }"#;
        let report = parse_claude_mcp_json(raw, &|cmd| cmd == "npx", &|_| false);
        assert_eq!(report.len(), 3);
        assert!(report.iter().all(|row| row.provider == "claude"));
        assert!(!has_secret(&report, "super-secret-arg"));
        assert!(!has_secret(&report, "lin_secret_value_123"));
        assert!(!has_secret(&report, "url-secret-456"));
        assert!(!has_secret(&report, "hdr-secret-789"));

        let linear = report.iter().find(|row| row.name == "linear");
        assert_eq!(linear.map(|row| row.transport.as_str()), Some("stdio"));
        assert_eq!(linear.map(|row| row.status), Some(STATUS_CONNECTED));

        let remote = report.iter().find(|row| row.name == "remote");
        assert_eq!(remote.map(|row| row.transport.as_str()), Some("sse"));
        assert_eq!(remote.map(|row| row.status), Some(STATUS_CONNECTED));

        let missing = report.iter().find(|row| row.name == "missing_bin");
        assert_eq!(missing.map(|row| row.status), Some(STATUS_FAILED));
    }

    #[test]
    fn parses_codex_mcp_toml_with_auth_and_disabled_states() {
        let raw = r#"
[mcp_servers.docs]
url = "https://docs.example.com/mcp"
bearer_token_env_var = "DOCS_TOKEN"

[mcp_servers.local_api]
url = "http://127.0.0.1:8787/mcp"

[mcp_servers.paused]
command = "node"
enabled = false

[mcp_servers.insecure]
url = "http://remote.example.com/mcp"

[mcp_servers.github]
command = "uvx"
args = ["--token", "codex-secret-arg"]
env = { GH_TOKEN = "ghp_secret_abc" }
"#;
        let report = parse_codex_mcp_toml(raw, &|cmd| cmd == "uvx" || cmd == "node", &|_| false);
        assert_eq!(report.len(), 5);
        assert!(report.iter().all(|row| row.provider == "codex"));
        assert!(!has_secret(&report, "codex-secret-arg"));
        assert!(!has_secret(&report, "ghp_secret_abc"));

        let docs = report.iter().find(|row| row.name == "docs");
        assert_eq!(docs.map(|row| row.status), Some(STATUS_NEEDS_SIGNIN));
        assert!(docs.is_some_and(|row| row.detail.contains("DOCS_TOKEN")));

        let local = report.iter().find(|row| row.name == "local_api");
        assert_eq!(local.map(|row| row.status), Some(STATUS_CONNECTED));

        let paused = report.iter().find(|row| row.name == "paused");
        assert_eq!(paused.map(|row| row.status), Some(STATUS_CONFIGURED));

        let insecure = report.iter().find(|row| row.name == "insecure");
        assert_eq!(insecure.map(|row| row.status), Some(STATUS_FAILED));

        let github = report.iter().find(|row| row.name == "github");
        assert_eq!(github.map(|row| row.status), Some(STATUS_CONNECTED));
    }

    #[test]
    fn invalid_configs_return_actionable_failure_without_raw_contents() {
        let bad_json = r#"{ "mcpServers": { "secret": "never-leak-this" "#;
        let json_report = parse_claude_mcp_json(bad_json, &|_| true, &|_| true);
        assert_eq!(json_report.len(), 1);
        assert_eq!(
            json_report.first().map(|row| row.status),
            Some(STATUS_FAILED)
        );
        assert!(!has_secret(&json_report, "never-leak-this"));

        let bad_toml = "[mcp_servers\ntoken = \"never-leak-toml\"";
        let toml_report = parse_codex_mcp_toml(bad_toml, &|_| true, &|_| true);
        assert_eq!(toml_report.len(), 1);
        assert_eq!(
            toml_report.first().map(|row| row.status),
            Some(STATUS_FAILED)
        );
        assert!(!has_secret(&toml_report, "never-leak-toml"));
    }

    #[test]
    fn rejects_url_with_embedded_credentials_without_leaking_them() {
        let raw =
            r#"{ "mcpServers": { "bad": { "url": "https://user:pw-secret@example.com/mcp" } } }"#;
        let report = parse_claude_mcp_json(raw, &|_| true, &|_| true);
        assert_eq!(report.len(), 1);
        assert_eq!(report.first().map(|row| row.status), Some(STATUS_FAILED));
        assert!(!has_secret(&report, "pw-secret"));
    }

    #[test]
    fn missing_bearer_env_var_does_not_fail_when_present() {
        let raw = r#"
[mcp_servers.docs]
url = "https://docs.example.com/mcp"
bearer_token_env_var = "DOCS_TOKEN"
"#;
        let report = parse_codex_mcp_toml(raw, &|_| true, &|name| name == "DOCS_TOKEN");
        assert_eq!(report.first().map(|row| row.status), Some(STATUS_CONNECTED));
    }

    #[test]
    fn absent_mcp_section_returns_empty_list() {
        assert!(parse_claude_mcp_json("{}", &|_| true, &|_| true).is_empty());
        assert!(parse_codex_mcp_toml("model = \"o3\"", &|_| true, &|_| true).is_empty());
    }
}
