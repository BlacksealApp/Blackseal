use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};

use serde_json::{Map, Value, json};

use crate::{
    limits,
    process::Env,
    store::{private, truthy},
};

const SYSTEM_PROMPT: &str = "Use team send to @user for finished files and blackseal.desktop when the user requests Mac control.";
const EFFORTS: [&str; 5] = ["-low", "-medium", "-high", "-xhigh", "-max"];
const DEFAULT_ANTIGRAVITY: &str = "gemini-4-neon-high";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Shell,
    Command,
    Claude,
    Codex,
    Antigravity,
}

impl Kind {
    #[must_use]
    pub fn parse(name: &str) -> Option<Self> {
        [
            Self::Shell,
            Self::Command,
            Self::Claude,
            Self::Codex,
            Self::Antigravity,
        ]
        .into_iter()
        .find(|kind| kind.name() == name)
    }

    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Shell => "shell",
            Self::Command => "command",
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Codex,
    Claude,
    Desktop,
}

impl Source {
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Desktop => "desktop",
        }
    }
}

pub struct Places {
    pub codex: PathBuf,
    pub claude: PathBuf,
    pub desktop: PathBuf,
}

impl Places {
    #[must_use]
    pub fn new(home: &Path, env: &Env) -> Self {
        let root = |name: &str, fallback: PathBuf| {
            env.get(std::ffi::OsStr::new(name))
                .filter(|value| !value.is_empty())
                .map_or(fallback, PathBuf::from)
        };
        #[cfg(target_os = "windows")]
        let desktop = root("APPDATA", home.join("AppData/Roaming"))
            .join("Claude/claude_desktop_config.json");
        #[cfg(not(target_os = "windows"))]
        let desktop = home.join("Library/Application Support/Claude/claude_desktop_config.json");
        Self {
            codex: root("CODEX_HOME", home.join(".codex")).join("config.toml"),
            claude: root("CLAUDE_CONFIG_DIR", home.to_owned()).join(".claude.json"),
            desktop,
        }
    }
}

pub struct Found {
    pub name: String,
    pub source: Source,
    pub config: Value,
}

pub struct Start<'a> {
    pub kind: Kind,
    pub servers: &'a [Value],
    pub enabled: &'a [Value],
    pub bridge: Value,
    pub model: &'a str,
    pub effort: &'a str,
    pub config: &'a Path,
    pub status_line: Option<&'a str>,
    pub antigravity: &'a [String],
    pub env: &'a Env,
    pub places: &'a Places,
}

#[derive(Debug, Default)]
pub struct Setup {
    pub args: Vec<String>,
    pub mcp: Option<Vec<Value>>,
}

fn refuse<T>(message: &str) -> io::Result<T> {
    Err(io::Error::other(message))
}

fn word(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn json_file(file: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(file).ok()?).ok()
}

fn toml_file(file: &Path) -> Option<Value> {
    let table = toml::from_str::<toml::Table>(&fs::read_to_string(file).ok()?).ok()?;
    serde_json::to_value(table).ok()
}

#[must_use]
pub fn discover(places: &Places) -> Vec<Found> {
    let maps = [
        (Source::Codex, toml_file(&places.codex), "mcp_servers"),
        (Source::Claude, json_file(&places.claude), "mcpServers"),
        (Source::Desktop, json_file(&places.desktop), "mcpServers"),
    ];
    let mut found = Vec::new();
    for (source, file, field) in maps {
        let Some(Value::Object(servers)) =
            file.and_then(|mut file| file.get_mut(field).map(Value::take))
        else {
            continue;
        };
        for (name, config) in servers {
            if word(&name)
                && name != "blackseal"
                && (truthy(config.get("command")) || truthy(config.get("url")))
            {
                found.push(Found {
                    name,
                    source,
                    config,
                });
            }
        }
    }
    found
}

fn address(url: &str) -> io::Result<()> {
    let clean: String = url
        .trim_matches(|c: char| c <= ' ')
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .collect();
    let Some((scheme, rest)) = clean.split_once(':').filter(|(scheme, _)| {
        scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b))
    }) else {
        return refuse("Invalid URL");
    };
    let secure = scheme.eq_ignore_ascii_case("https");
    if !secure && !scheme.eq_ignore_ascii_case("http") {
        return refuse("Use HTTPS or a local server.");
    }
    let authority = rest
        .trim_start_matches(['/', '\\'])
        .split(['/', '\\', '?', '#'])
        .next()
        .unwrap_or_default();
    let (user, host) = authority.rsplit_once('@').unwrap_or(("", authority));
    let (name, port) = match host.find(']') {
        Some(end) if host.starts_with('[') => host.split_at_checked(end + 1).unwrap_or((host, "")),
        _ => host
            .find(':')
            .and_then(|at| host.split_at_checked(at))
            .unwrap_or((host, "")),
    };
    let port = port.strip_prefix(':').unwrap_or(port);
    if name.is_empty()
        || name.contains([' ', '<', '>', '^', '|'])
        || !(port.is_empty() || port.parse::<u16>().is_ok() && !port.starts_with('+'))
    {
        return refuse("Invalid URL");
    }
    if !secure
        && !["localhost", "127.0.0.1", "[::1]"]
            .iter()
            .any(|local| name.eq_ignore_ascii_case(local))
    {
        return refuse("Use HTTPS or a local server.");
    }
    if !user.is_empty() && user != ":" {
        return refuse("Remove credentials from the address.");
    }
    Ok(())
}

pub fn valid(server: &Value) -> io::Result<&Value> {
    if !server.is_object() {
        return refuse("Enter one MCP server.");
    }
    if let Some(url) = server.get("url").filter(|url| truthy(Some(url))) {
        address(url.as_str().unwrap_or_default())?;
    } else if server
        .get("command")
        .and_then(Value::as_str)
        .is_none_or(str::is_empty)
        || server
            .get("args")
            .filter(|args| truthy(Some(args)))
            .is_some_and(|args| {
                args.as_array()
                    .is_none_or(|args| !args.iter().all(Value::is_string))
            })
    {
        return refuse("Set an executable and a list of arguments.");
    }
    for field in ["env", "headers", "http_headers"] {
        if server
            .get(field)
            .filter(|v| truthy(Some(v)))
            .is_some_and(|v| {
                v.as_object()
                    .is_none_or(|v| !v.values().all(Value::is_string))
            })
        {
            return refuse("Use string values for headers and environment variables.");
        }
    }
    Ok(server)
}

#[must_use]
pub fn inline(value: &Value) -> String {
    match value {
        Value::Array(list) => format!(
            "[{}]",
            list.iter().map(inline).collect::<Vec<_>>().join(",")
        ),
        Value::Object(map) => format!(
            "{{{}}}",
            map.iter()
                .map(|(name, value)| format!("{}={}", json!(name), inline(value)))
                .collect::<Vec<_>>()
                .join(",")
        ),
        other => {
            let mut other = other.clone();
            limits::plain(&mut other);
            other.to_string()
        }
    }
}

fn either<'a>(config: &'a Value, names: &[&str]) -> Option<&'a Value> {
    names
        .iter()
        .filter_map(|name| config.get(name))
        .find(|value| truthy(Some(value)))
}

struct Selected {
    all: Map<String, Value>,
    native: HashSet<String>,
}

fn select(start: &Start<'_>, found: &[Found]) -> io::Result<Selected> {
    let mut selected = Selected {
        all: Map::from_iter([("blackseal".to_owned(), start.bridge.clone())]),
        native: HashSet::new(),
    };
    for server in start.servers {
        let name = server.get("name");
        if !start.enabled.iter().any(|one| Some(one) == name) {
            continue;
        }
        let name = name.and_then(Value::as_str).unwrap_or_default();
        let original = either(server, &["original"])
            .and_then(Value::as_str)
            .unwrap_or(name);
        let source = either(server, &["source"]);
        let config = match source {
            Some(source) => found
                .iter()
                .find(|d| d.name == original && Some(d.source.name()) == source.as_str())
                .map(|d| &d.config),
            None => server.get("config"),
        };
        let Some(config) = config.filter(|config| truthy(Some(config))) else {
            return refuse(&format!("Missing MCP configuration for {name}"));
        };
        selected.all.insert(name.to_owned(), valid(config)?.clone());
        if source.and_then(Value::as_str) == Some("codex") && original == name {
            selected.native.insert(name.to_owned());
        } else {
            selected.native.remove(name);
        }
    }
    Ok(selected)
}

fn antigravity(start: &Start<'_>, selected: &Map<String, Value>) -> Setup {
    let mcp = selected
        .iter()
        .map(|(name, c)| {
            let or = |names: &[&str], empty: Value| either(c, names).cloned().unwrap_or(empty);
            if let Some(url) = either(c, &["url"]) {
                json!({"name": name, "serverUrl": url, "headers": or(&["headers", "http_headers"], json!({}))})
            } else {
                    let mut out = Map::from_iter([("name".to_owned(), name.clone().into())]);
                    if let Some(command) = c.get("command") {
                        out.insert("command".into(), command.clone());
                    }
                    out.insert("args".into(), or(&["args"], json!([])));
                    out.insert("env".into(), or(&["env"], json!({})));
                    out.into()
            }
        })
        .collect();
    let ids = start.antigravity;
    let listed = |id: &str| ids.iter().any(|one| one == id);
    let mut model = start.model.to_owned();
    let mut effort = start.effort;
    if model.is_empty() && listed(DEFAULT_ANTIGRAVITY) {
        DEFAULT_ANTIGRAVITY.clone_into(&mut model);
    }
    if !model.is_empty() && !effort.is_empty() {
        let base = EFFORTS
            .iter()
            .find_map(|suffix| model.strip_suffix(suffix))
            .unwrap_or(&model);
        if ids.is_empty() || listed(&format!("{base}-{effort}")) {
            model = base.to_owned();
        } else {
            effort = "";
        }
    }
    let mut args = Vec::new();
    for (flag, value) in [("--model", model.as_str()), ("--effort", effort)] {
        if !value.is_empty() {
            args.extend([flag.to_owned(), value.to_owned()]);
        }
    }
    Setup {
        args,
        mcp: Some(mcp),
    }
}

fn save(file: &Path, content: &Value) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    private(&mut options);
    options
        .open(file)?
        .write_all(content.to_string().as_bytes())
}

fn claude(
    start: &Start<'_>,
    selected: &Map<String, Value>,
    args: &mut Vec<String>,
) -> io::Result<()> {
    let mut servers = Map::new();
    for (name, c) in selected {
        let headers = either(c, &["headers", "http_headers"]);
        let mut server = if let Some(url) = either(c, &["url"]) {
            let kind = if c.get("type").and_then(Value::as_str) == Some("sse") {
                "sse"
            } else {
                "http"
            };
            let mut server = json!({"type": kind, "url": url});
            if let (Some(headers), Some(server)) = (
                headers.or_else(|| c.get("http_headers")),
                server.as_object_mut(),
            ) {
                server.insert("headers".into(), headers.clone());
            }
            server
        } else {
            let mut server = json!({"type": "stdio"});
            if let Some(server) = server.as_object_mut() {
                if let Some(command) = c.get("command") {
                    server.insert("command".into(), command.clone());
                }
                for (field, empty) in [("args", json!([])), ("env", json!({}))] {
                    let value = either(c, &[field]).cloned().unwrap_or(empty);
                    server.insert(field.into(), value);
                }
            }
            server
        };
        if let Some(variable) = c
            .get("bearer_token_env_var")
            .and_then(Value::as_str)
            .filter(|v| word(v) && !v.contains('-'))
            && start
                .env
                .get(std::ffi::OsStr::new(variable))
                .is_some_and(|token| !token.is_empty())
            && let Some(server) = server.as_object_mut()
        {
            let mut merged = server
                .get("headers")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            merged.insert(
                "Authorization".into(),
                format!("Bearer ${{{variable}}}").into(),
            );
            server.insert("headers".into(), merged.into());
        }
        servers.insert(name.clone(), server);
    }
    save(start.config, &json!({"mcpServers": servers}))?;
    let config = start.config.to_string_lossy().into_owned();
    args.extend(
        [
            "--disallowedTools=ScheduleWakeup,CronCreate,CronDelete,CronList,RemoteTrigger",
            "--strict-mcp-config",
            "--mcp-config",
            &config,
            "--append-system-prompt",
            SYSTEM_PROMPT,
        ]
        .map(str::to_owned),
    );
    if let Some(command) = start.status_line.filter(|command| !command.is_empty()) {
        let settings = format!(
            "{}.settings.json",
            config.strip_suffix(".json").unwrap_or(&config)
        );
        save(
            Path::new(&settings),
            &json!({"statusLine": {"type": "command", "command": command, "padding": 0}}),
        )?;
        args.extend(["--settings".to_owned(), settings]);
    }
    Ok(())
}

fn codex(selected: &Selected, found: &[Found], args: &mut Vec<String>) -> io::Result<()> {
    for server in found.iter().filter(|d| d.source == Source::Codex) {
        if !selected.all.contains_key(&server.name) {
            args.extend([
                "-c".to_owned(),
                format!("mcp_servers.{}.enabled=false", server.name),
            ]);
        }
    }
    for (name, c) in &selected.all {
        if c.get("type").and_then(Value::as_str) == Some("sse") {
            return refuse(&format!(
                "{name} uses legacy SSE. Select a streamable HTTP server for Codex."
            ));
        }
        if selected.native.contains(name) {
            args.extend(["-c".to_owned(), format!("mcp_servers.{name}.enabled=true")]);
            continue;
        }
        let mut config = Map::new();
        if let Some(url) = either(c, &["url"]) {
            config.insert("url".into(), url.clone());
        } else {
            if let Some(command) = c.get("command") {
                config.insert("command".into(), command.clone());
            }
            let list = either(c, &["args"]).cloned().unwrap_or_else(|| json!([]));
            config.insert("args".into(), list);
        }
        for (field, names) in [
            ("env", &["env"][..]),
            ("http_headers", &["headers", "http_headers"]),
            ("bearer_token_env_var", &["bearer_token_env_var"]),
        ] {
            if let Some(value) = either(c, names) {
                config.insert(field.into(), value.clone());
            }
        }
        config.insert("enabled".into(), true.into());
        args.extend([
            "-c".to_owned(),
            format!("mcp_servers.{name}={}", inline(&config.into())),
        ]);
    }
    Ok(())
}

pub fn launch(start: &Start<'_>) -> io::Result<Setup> {
    let mut setup = Setup::default();
    match start.kind {
        Kind::Shell => setup.args.push("-l".to_owned()),
        Kind::Command => {}
        kind => {
            let found = discover(start.places);
            let selected = select(start, &found)?;
            if kind == Kind::Antigravity {
                return Ok(antigravity(start, &selected.all));
            }
            let args = &mut setup.args;
            if !start.effort.is_empty() {
                if kind == Kind::Claude {
                    args.extend(["--effort".to_owned(), start.effort.to_owned()]);
                } else {
                    args.extend([
                        "-c".to_owned(),
                        format!("model_reasoning_effort={}", json!(start.effort)),
                    ]);
                }
            }
            if !start.model.is_empty() {
                args.extend(["--model".to_owned(), start.model.to_owned()]);
            }
            if kind == Kind::Claude {
                claude(start, &selected.all, args)?;
            } else {
                codex(&selected, &found, args)?;
            }
        }
    }
    Ok(setup)
}
