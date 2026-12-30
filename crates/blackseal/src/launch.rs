use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    thread,
    time::{Duration, SystemTime},
};

use regex::Regex;
#[cfg(unix)]
use rustix::process::{Pid, Signal, kill_process_group};
use serde_json::{Map, Value, json};

use crate::{
    agents, jobs, names, private,
    process::{Env, Environment},
    providers::{self, Kind, Places, Start},
    replay::Dirs,
    secrets::Secrets,
    store::{self, truthy},
    team::may_delegate,
    workspace::{display, normalize},
    worktree,
};

pub const CHATTY: [&str; 3] = ["claude", "codex", "antigravity"];
const KEEP_LAUNCH_FILES: Duration = Duration::from_hours(7 * 24);
const PROBE_TIMEOUT: Duration = Duration::from_secs(60);
const PROBE_ROUNDS: usize = 12;
const TIMER_TOOLS: [&str; 2] = ["schedule", "wait"];
const LOCAL_SERVER: &str = "http://127.0.0.1:8080";
const SERVER_START_SECONDS: u32 = 120;
const PROMPT_FLAG: &str = "--append-system-prompt";

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}

fn field<'a>(value: &'a Value, name: &str) -> &'a str {
    value.get(name).and_then(Value::as_str).unwrap_or_default()
}

#[must_use]
pub fn chatty(pane: &Value) -> bool {
    CHATTY.contains(&field(pane, "provider"))
}

#[must_use]
pub fn title(pane: &Value, first: &str) -> String {
    let mut out = format!("[Blackseal] {}", field(pane, "name"));
    if !first.is_empty() {
        let words: Vec<&str> = first
            .split(crate::text::space)
            .filter(|word| !word.is_empty())
            .collect();
        out.push_str(" · ");
        out.push_str(crate::text::slice(&words.join(" "), 0, 50));
    }
    out
}

#[must_use]
pub fn bridge_command(program: &Path, ticket: &Path) -> Value {
    json!({
        "command": program.to_string_lossy(),
        "args": ["bridge", ticket.to_string_lossy()],
        "env": {},
    })
}

fn quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

#[must_use]
pub fn is_source(folder: &Path) -> bool {
    let named = store::read_json(&folder.join("package.json"))
        .ok()
        .flatten()
        .is_some_and(|package| field(&package, "name") == "blackseal");
    named && folder.join(".git").exists()
}

fn read(file: &Path) -> Value {
    store::read_json(file).ok().flatten().unwrap_or_default()
}

fn write_private(file: &Path, text: &str) -> io::Result<()> {
    store::private(OpenOptions::new().write(true).create(true).truncate(true))
        .open(file)?
        .write_all(text.as_bytes())
}

#[derive(Clone, Debug)]
pub struct Paths {
    pub data: PathBuf,
    pub temp: PathBuf,
    pub base: PathBuf,
    pub build: Option<PathBuf>,
    pub socket: PathBuf,
    pub limits: PathBuf,
    pub program: PathBuf,
}

#[derive(Default)]
struct Servers {
    stopped: bool,
    running: BTreeMap<String, Child>,
}

impl Servers {
    fn alive(&mut self, url: &str) -> bool {
        let alive = self
            .running
            .get_mut(url)
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)));
        if !alive {
            self.running.remove(url);
        }
        alive
    }

    fn stop(&mut self, url: &str) {
        let Some(mut child) = self.running.remove(url) else {
            return;
        };
        if matches!(child.try_wait(), Ok(None)) {
            #[cfg(unix)]
            let _ = kill_process_group(Pid::from_child(&child), Signal::TERM);
            #[cfg(windows)]
            let _ = crate::process::terminate_pid(child.id());
            thread::spawn(move || child.wait());
        }
    }
}

fn reachable(url: &str) -> bool {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .max_redirects_will_error(false)
        .proxy(None)
        .timeout_global(Some(Duration::from_millis(1500)))
        .build()
        .into();
    agent.get(url).call().is_ok()
}

pub struct ModelServer {
    url: String,
    serve: Option<String>,
    home: PathBuf,
    env: Env,
    servers: Arc<Mutex<Servers>>,
}

impl ModelServer {
    fn start(&self, serve: &str) -> io::Result<()> {
        let mut servers = lock(&self.servers);
        if servers.stopped {
            return Err(io::Error::from(io::ErrorKind::Interrupted));
        }
        if !servers.alive(&self.url) {
            #[cfg(unix)]
            let mut command = {
                let mut cmd = Command::new("/bin/zsh");
                cmd.args(["-lc", serve]);
                std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
                cmd
            };
            #[cfg(windows)]
            let mut command = {
                let mut cmd = Command::new("cmd.exe");
                cmd.args(["/C", serve]);
                crate::process::hide_window(&mut cmd);
                cmd
            };
            let child = command
                .current_dir(&self.home)
                .env_clear()
                .envs(&self.env)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            servers.running.insert(self.url.clone(), child);
        }
        Ok(())
    }

    pub fn ensure(self) -> io::Result<()> {
        let url = &self.url;
        if reachable(url) {
            return Ok(());
        }
        let Some(serve) = &self.serve else {
            return Err(io::Error::other(format!(
                "Nothing is answering at {url}. Start your model server, or add its start command in this agent's settings."
            )));
        };
        self.start(serve)?;
        for _ in 0..SERVER_START_SECONDS {
            thread::sleep(Duration::from_secs(1));
            if reachable(url) {
                return Ok(());
            }
            if !lock(&self.servers).alive(url) {
                break;
            }
        }
        lock(&self.servers).stop(url);
        Err(io::Error::other(format!(
            "The model server didn't come up at {url}. Check its start command."
        )))
    }
}

fn stamp(exe: &Path) -> io::Result<String> {
    let found = fs::metadata(exe)?;
    let millis = store::mtime_nanos(&found) / 1_000_000;
    Ok(format!("{}:{millis}", found.len()))
}

fn known(file: &Path, stamp: &str) -> Option<Vec<String>> {
    let saved = read(file);
    if field(&saved, "stamp") != stamp {
        return None;
    }
    let tools: Vec<String> = saved
        .get("tools")?
        .as_array()?
        .iter()
        .filter_map(|tool| Some(tool.as_str()?.to_owned()))
        .collect();
    (!tools.is_empty()).then_some(tools)
}

fn offered(tool: &str) -> bool {
    tool.starts_with(|first: char| first.is_ascii_lowercase())
        && tool
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        && !tool.starts_with("browser_")
}

#[derive(Clone)]
pub struct Probe {
    exe: PathBuf,
    stamp: String,
    file: PathBuf,
    dir: PathBuf,
    agent: PathBuf,
    env: Env,
    gate: Arc<Mutex<()>>,
}

impl Probe {
    fn ask(&self, extra: &[&str], input: &str) -> io::Result<(String, String)> {
        let trusted = json!({"trustedWorkspaces": [self.dir.to_string_lossy()]}).to_string();
        let mut command = Command::new(&self.exe);
        command
            .args(["--settings", &trusted])
            .args(extra)
            .args(["--input-format", "stream-json"])
            .args(["--output-format", "stream-json", "-p="])
            .current_dir(&self.dir)
            .env_clear()
            .envs(&self.env);
        let output = worktree::feed(&mut command, Some(input.into()), Some(PROBE_TIMEOUT))?;
        Ok((
            String::from_utf8_lossy(&output.stdout).into_owned(),
            String::from_utf8_lossy(&output.stderr).into_owned(),
        ))
    }

    fn listed(&self) -> io::Result<Vec<String>> {
        let (out, _) = self.ask(&[], "")?;
        let init = out
            .split('\n')
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find(|event| field(event, "event") == "init");
        Ok(init
            .as_ref()
            .and_then(|event| event.pointer("/init/tools")?.as_array())
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|tool| offered(tool))
            .map(str::to_owned)
            .collect())
    }

    fn narrow(&self, mut tools: Vec<String>) -> io::Result<Option<Vec<String>>> {
        let pattern = |source| Regex::new(source).map_err(io::Error::other);
        let missing = pattern(r#"tool \\?"([a-z0-9_]+)\\?" not found"#)?;
        let success = pattern(r#""status":[\t\n\x0B\x0C\r ]*"SUCCESS""#)?;
        let question = format!(
            "{}\n",
            json!({"event": "user", "message": {"role": "user", "content": "Reply OK"}})
        );
        for _ in 0..PROBE_ROUNDS {
            if tools.is_empty() {
                break;
            }
            write_private(
                &self.agent,
                &format!(
                    "---\nname: blackseal-toolcheck\ndescription: \"Blackseal tool check\"\nsubagent: false\ntools: {}\n---\nReply OK.\n",
                    json!(tools)
                ),
            )?;
            let (out, err) = self.ask(&["--agent", "blackseal-toolcheck"], &question)?;
            let all = format!("{out}{err}");
            let rejected: Vec<&str> = missing
                .captures_iter(&all)
                .filter_map(|found| Some(found.get(1)?.as_str()))
                .collect();
            if rejected.is_empty() {
                if !success.is_match(&out) {
                    return Ok(None);
                }
                let saved = json!({"stamp": self.stamp, "tools": tools});
                store::write_atomic(&self.file, &saved.to_string())?;
                return Ok(Some(tools));
            }
            tools.retain(|tool| !rejected.contains(&tool.as_str()));
        }
        Ok(None)
    }

    fn find(&self) -> io::Result<Option<Vec<String>>> {
        store::create_dir(&self.dir)?;
        if let Some(parent) = self.agent.parent() {
            store::create_dir(parent)?;
        }
        let found = self.listed().and_then(|tools| self.narrow(tools));
        let _ = fs::remove_file(&self.agent);
        found
    }

    #[must_use]
    pub fn run(&self) -> Option<Vec<String>> {
        let _one = lock(&self.gate);
        known(&self.file, &self.stamp).or_else(|| self.find().ok().flatten())
    }
}

pub enum Tools {
    Missing,
    Known(Vec<String>),
    Probe(Probe),
}

type Owners = Arc<Mutex<BTreeMap<PathBuf, u64>>>;

pub struct Run {
    pub exe: PathBuf,
    pub args: Vec<String>,
    pub env: Env,
    pub key: String,
    pub config: PathBuf,
    pub ticket: PathBuf,
    pub cwd: PathBuf,
    agent: Option<PathBuf>,
    owner: u64,
    owners: Owners,
    servers: Vec<private::Server>,
}

impl Run {
    #[must_use]
    pub fn agent_file(&self) -> Option<&Path> {
        self.agent.as_deref()
    }

    pub fn cleanup(&mut self) {
        self.servers.clear();
        let _ = fs::remove_file(&self.ticket);
        if let Some(file) = self.agent.take() {
            let mut owners = lock(&self.owners);
            if owners.get(&file) == Some(&self.owner) {
                owners.remove(&file);
                let _ = fs::remove_file(&file);
            }
        }
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        self.cleanup();
    }
}

pub type EndpointLaunch = (Vec<String>, Vec<(&'static str, String)>);

#[derive(Clone, Copy)]
pub struct Request<'a> {
    pub state: &'a Map<String, Value>,
    pub pane: &'a Value,
    pub cwd: &'a Path,
    pub terminal: bool,
    pub title: &'a str,
    pub tools: Option<&'a [String]>,
    pub models: &'a [String],
    pub secrets: &'a Secrets,
}

struct Endpoint<'a> {
    router: bool,
    url: String,
    key: &'a str,
}

impl<'a> Request<'a> {
    fn provider(&self) -> &'a str {
        field(self.pane, "provider")
    }

    fn endpoint(&self) -> io::Result<Option<Endpoint<'a>>> {
        let Some(endpoint) = self.pane.get("endpoint").filter(|one| truthy(Some(one))) else {
            return Ok(None);
        };
        if field(endpoint, "kind") != "openrouter" {
            let url = field(endpoint, "url");
            let url = if url.is_empty() { LOCAL_SERVER } else { url };
            return Ok(Some(Endpoint {
                router: false,
                url: url.to_owned(),
                key: "local",
            }));
        }
        let sealed = self
            .state
            .get("keys")
            .map(|keys| field(keys, "openrouter"))
            .filter(|sealed| !sealed.is_empty())
            .ok_or_else(|| io::Error::other("Add an OpenRouter key in Settings → Accounts."))?;
        Ok(Some(Endpoint {
            router: true,
            url: "https://openrouter.ai/api".to_owned(),
            key: self.secrets.open(sealed, "your OpenRouter key")?,
        }))
    }

    fn endpoint_env(&self) -> io::Result<Vec<(&'static str, String)>> {
        let Some(endpoint) = self.endpoint()? else {
            return Ok(Vec::new());
        };
        let key = endpoint.key.to_owned();
        if self.provider() == "codex" {
            return Ok(vec![("BLACKSEAL_ENDPOINT_KEY", key)]);
        }
        if self.provider() != "claude" {
            return Ok(Vec::new());
        }
        let mut env = vec![
            ("ANTHROPIC_BASE_URL", endpoint.url),
            ("ANTHROPIC_AUTH_TOKEN", key),
            ("ANTHROPIC_API_KEY", String::new()),
        ];
        let model = field(self.pane, "model");
        if !model.is_empty() {
            env.extend(
                [
                    "ANTHROPIC_MODEL",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL",
                    "ANTHROPIC_DEFAULT_SONNET_MODEL",
                    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                    "CLAUDE_CODE_SUBAGENT_MODEL",
                ]
                .map(|name| (name, model.to_owned())),
            );
        }
        env.extend(
            [
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
                "DISABLE_TELEMETRY",
                "DISABLE_ERROR_REPORTING",
            ]
            .map(|name| (name, "1".to_owned())),
        );
        Ok(env)
    }

    fn endpoint_args(&self) -> io::Result<Vec<String>> {
        if self.provider() != "codex" {
            return Ok(Vec::new());
        }
        let Some(endpoint) = self.endpoint()? else {
            return Ok(Vec::new());
        };
        let name = if endpoint.router {
            "OpenRouter"
        } else {
            "Local model server"
        };
        let url = endpoint.url.strip_suffix('/').unwrap_or(&endpoint.url);
        let provider = providers::inline(&json!({
            "name": name,
            "base_url": format!("{url}/v1"),
            "wire_api": "responses",
            "env_key": "BLACKSEAL_ENDPOINT_KEY",
        }));
        Ok([
            "model_provider=\"blackseal\"".to_owned(),
            format!("model_providers.blackseal={provider}"),
            "analytics.enabled=false".to_owned(),
            "web_search=\"disabled\"".to_owned(),
            "approval_policy=\"on-request\"".to_owned(),
        ]
        .into_iter()
        .flat_map(|value| ["-c".to_owned(), value])
        .collect())
    }

    fn expose_delegate(&self) -> bool {
        let id = field(self.pane, "id");
        !self.terminal
            && chatty(self.pane)
            && self.state.get("autoWake") != Some(&Value::Bool(false))
            && self
                .state
                .get("panes")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .any(|other| {
                    field(other, "id") != id
                        && chatty(other)
                        && may_delegate(self.state, id, field(other, "id"))
                })
    }
}

fn join_prompts(args: Vec<String>) -> Vec<String> {
    let mut rest = Vec::new();
    let mut texts = Vec::new();
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        if arg == PROMPT_FLAG {
            texts.extend(args.next());
        } else {
            rest.push(arg);
        }
    }
    if !texts.is_empty() {
        rest.extend([PROMPT_FLAG.to_owned(), texts.join("\n\n")]);
    }
    rest
}

pub struct Launcher {
    paths: Paths,
    env: Arc<Environment>,
    places: Places,
    dirs: Dirs,
    owners: Owners,
    owner: u64,
    servers: Arc<Mutex<Servers>>,
    gate: Arc<Mutex<()>>,
}

impl Launcher {
    pub fn new(paths: Paths, env: Arc<Environment>) -> io::Result<Self> {
        let cli = env.cli();
        let dirs = Dirs::new(&env.home, |name| cli.get(&OsString::from(name)).cloned());
        let places = Places::new(&env.home, &cli);
        let launcher = Self {
            paths,
            env,
            places,
            dirs,
            owners: Owners::default(),
            owner: 0,
            servers: Arc::default(),
            gate: Arc::default(),
        };
        store::create_dir(&launcher.launch_dir())?;
        launcher.sweep()?;
        Ok(launcher)
    }

    fn launch_dir(&self) -> PathBuf {
        self.paths.data.join("launch")
    }

    fn gemini(&self) -> PathBuf {
        self.env.home.join(".gemini/config")
    }

    fn sweep(&self) -> io::Result<()> {
        let dir = self.launch_dir();
        let used = jobs::launch_paths(&self.dirs.claude.join("jobs"));
        jobs::restore(used.iter().map(String::as_str), std::slice::from_ref(&dir));
        for entry in fs::read_dir(&dir)?.flatten() {
            let file = entry.path();
            let old = fs::metadata(&file)
                .and_then(|found| found.modified())
                .ok()
                .and_then(|at| SystemTime::now().duration_since(at).ok())
                .is_some_and(|age| age > KEEP_LAUNCH_FILES);
            if old && !used.contains(&display(&normalize(&file))) {
                let _ = fs::remove_file(&file).or_else(|_| fs::remove_dir_all(&file));
            }
        }
        Ok(())
    }

    fn executable(&self, pane: &Value) -> io::Result<PathBuf> {
        let provider = field(pane, "provider");
        if provider == "shell" {
            return Ok(PathBuf::from(&self.env.shell));
        }
        if provider == "command" {
            if !truthy(pane.get("command")) {
                return Err(io::Error::other(
                    "Set this agent's command in its settings.",
                ));
            }
            #[cfg(unix)]
            return Ok("/bin/zsh".into());
            #[cfg(windows)]
            return Ok(PathBuf::from(&self.env.shell));
        }
        let name = if provider == "antigravity" {
            "agy"
        } else {
            provider
        };
        self.env.binary(name).ok_or_else(|| {
            io::Error::other(match provider {
                "antigravity" => if cfg!(windows) {
                    "Install Antigravity first: irm https://antigravity.google/cli/install.ps1 | iex, then run agy login.".to_owned()
                } else {
                    "Install Antigravity first: curl -fsSL https://antigravity.google/cli/install.sh | bash, then run agy login.".to_owned()
                },
                "claude" => "Install Claude Code and sign in first.".to_owned(),
                "codex" => "Install Codex and sign in first.".to_owned(),
                other => format!("Install {other} and sign in first."),
            })
        })
    }

    #[must_use]
    pub fn source_folder(&self, state: &Map<String, Value>) -> Option<PathBuf> {
        let update = state
            .get("updateSource")
            .and_then(Value::as_str)
            .map(PathBuf::from);
        [
            self.paths.build.clone(),
            update,
            Some(self.paths.base.clone()),
        ]
        .into_iter()
        .flatten()
        .find(|folder| !folder.as_os_str().is_empty() && is_source(folder))
    }

    fn claude_trusts(&self, folder: &str) -> bool {
        read(&self.places.claude)
            .get("projects")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .any(|(project, settings)| {
                let under = format!("{}/", project.strip_suffix('/').unwrap_or(project));
                truthy(settings.get("hasTrustDialogAccepted"))
                    && (folder == project || folder.starts_with(&under))
            })
    }

    fn shared_folders(&self, request: &Request<'_>) -> Vec<String> {
        let within = |child: &str, parent: &str| {
            let base = parent.trim_end_matches('/');
            child == parent || child.starts_with(&format!("{base}/"))
        };
        let brain = request
            .state
            .get("brainRoot")
            .and_then(Value::as_str)
            .filter(|brain| !brain.is_empty() && Path::new(brain).is_dir())
            .map(str::to_owned);
        let projects_path = self.env.home.join("Projects");
        let projects = projects_path
            .is_dir()
            .then(|| projects_path.to_string_lossy().into_owned())
            .filter(|dir| !request.terminal || self.claude_trusts(dir));
        let source = self
            .source_folder(request.state)
            .map(|source| source.to_string_lossy().into_owned())
            .filter(|source| !request.terminal || self.claude_trusts(source));
        let cwd = request.cwd.to_string_lossy();
        let mut folders: Vec<String> = Vec::new();
        for folder in [brain, projects, source].into_iter().flatten() {
            if !within(&folder, &cwd) && !folders.iter().any(|kept| within(&folder, kept)) {
                folders.push(folder);
            }
        }
        folders
    }

    fn enabled_servers(&self, request: &Request<'_>, run: &mut Run) -> io::Result<Vec<Value>> {
        let enabled = list(request.pane.get("enabled"));
        let mut servers = Vec::new();
        for server in list(request.state.get("servers")) {
            let name = server.get("name").unwrap_or(&Value::Null);
            if !enabled.contains(name) {
                continue;
            }
            let mut server = server.clone();
            if !truthy(server.get("source")) {
                let what = format!("the saved details for {}", field(&server, "name"));
                let opened = request.secrets.open(field(&server, "sealed"), &what)?;
                let config: Value = serde_json::from_str(opened)?;
                providers::valid(&config)?;
                let hidden = ["env", "headers", "http_headers"]
                    .iter()
                    .any(|key| truthy(config.get(*key)))
                    || !list(config.get("args")).is_empty()
                    || field(&config, "url").contains('?');
                let config = if hidden {
                    let (local, guard) = private::protect(
                        &config,
                        &self.paths.temp,
                        request.cwd,
                        &self.env.agent(),
                        &self.paths.program,
                    )?;
                    run.servers.push(guard);
                    local
                } else {
                    config
                };
                if let Some(server) = server.as_object_mut() {
                    server.insert("config".into(), config);
                }
            }
            servers.push(server);
        }
        Ok(servers)
    }

    fn status_line(&self) -> String {
        let settings = read(&self.dirs.claude.join("settings.json"));
        let own = settings
            .pointer("/statusLine/command")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mut line = format!(
            "{} statusline {}",
            quote(&self.paths.program.to_string_lossy()),
            quote(&self.paths.limits.to_string_lossy())
        );
        if !own.is_empty() {
            line.push(' ');
            line.push_str(&quote(own));
        }
        line
    }

    fn write_agent_file(
        &self,
        request: &Request<'_>,
        servers: &[Value],
        run: &mut Run,
    ) -> io::Result<String> {
        let name = format!("blackseal-{}", field(request.pane, "id"));
        let file = self.gemini().join("agents").join(format!("{name}.md"));
        if let Some(parent) = file.parent() {
            store::create_dir(parent)?;
        }
        let described = format!("{}, a Blackseal agent", field(request.pane, "name"));
        let mut lines = vec![
            "---".to_owned(),
            format!("name: {name}"),
            format!("description: {}", json!(described)),
            "subagent: false".to_owned(),
        ];
        if let Some(tools) = request.tools {
            let kept: Vec<&String> = tools
                .iter()
                .filter(|tool| !TIMER_TOOLS.contains(&tool.as_str()))
                .collect();
            lines.push(format!("tools: {}", json!(kept)));
        }
        lines.extend([
            format!("mcpServers: {}", json!(servers)),
            "---".to_owned(),
            agents::instructions(request.state, request.pane, None),
            String::new(),
        ]);
        write_private(&file, &lines.join("\n"))?;
        lock(&self.owners).insert(file.clone(), run.owner);
        run.agent = Some(file);
        Ok(name)
    }

    fn unshare_bridge(&self, bridge: &Value) -> io::Result<()> {
        let file = self.gemini().join("mcp_config.json");
        let Value::Object(mut config) = read(&file) else {
            return Ok(());
        };
        let mut shared = bridge.clone();
        if let Some(args) = shared.get_mut("args").and_then(Value::as_array_mut) {
            args.truncate(1);
        }
        let Some(servers) = config.get_mut("mcpServers").and_then(Value::as_object_mut) else {
            return Ok(());
        };
        let stale = servers.get("blackseal").is_some_and(|entry| {
            entry == &shared
                || (entry.get("command") == shared.get("command")
                    && entry
                        .get("args")
                        .and_then(Value::as_array)
                        .is_some_and(|args| args.len() == 1 && args.first() == Some(&json!("bridge"))))
        });
        if !stale {
            return Ok(());
        }
        servers.remove("blackseal");
        let text = serde_json::to_string_pretty(&config)?;
        store::write_atomic(&file, &format!("{text}\n"))
    }

    fn blank(&mut self, request: &Request<'_>) -> io::Result<Run> {
        let exe = self.executable(request.pane)?;
        let half = || private::entropy().map(u128::from_be_bytes);
        let key = format!("{:032x}{:032x}", half()?, half()?);
        let name: String = key.chars().take(12).collect();
        self.owner += 1;
        Ok(Run {
            exe,
            args: Vec::new(),
            env: Env::new(),
            config: self.launch_dir().join(format!("{name}.json")),
            ticket: self.paths.temp.join(format!("{name}.ticket")),
            key,
            cwd: request.cwd.to_owned(),
            agent: None,
            owner: self.owner,
            owners: Arc::clone(&self.owners),
            servers: Vec::new(),
        })
    }

    pub fn prepare(&mut self, request: &Request<'_>) -> io::Result<Run> {
        let mut run = self.blank(request)?;
        let pane = request.pane;
        let provider = request.provider();
        let kind = Kind::parse(provider)
            .ok_or_else(|| io::Error::other(format!("Install {provider} and sign in first.")))?;
        let ticket = json!({
            "key": run.key,
            "socket": self.paths.socket.to_string_lossy(),
            "delegate": request.expose_delegate(),
            "usagePilot": request.state.get("usagePilot") == Some(&Value::Bool(true)),
        });
        write_private(&run.ticket, &ticket.to_string())?;
        let bridge = bridge_command(&self.paths.program, &run.ticket);
        let servers = if matches!(kind, Kind::Shell | Kind::Command) {
            Vec::new()
        } else {
            self.enabled_servers(request, &mut run)?
        };
        let status = (request.terminal && kind == Kind::Claude).then(|| self.status_line());
        let env = self.env.cli();
        let started = providers::launch(&Start {
            kind,
            servers: &servers,
            enabled: list(pane.get("enabled")),
            bridge: bridge.clone(),
            model: field(pane, "model"),
            effort: field(pane, "effort"),
            config: &run.config,
            status_line: status.as_deref(),
            antigravity: request.models,
            env: &env,
            places: &self.places,
        })?;
        let mut args = started.args;
        let instructions = || agents::instructions(request.state, pane, None);
        if kind == Kind::Codex {
            let text = json!(instructions());
            args.extend(["-c".to_owned(), format!("developer_instructions={text}")]);
        } else if kind == Kind::Claude {
            args.extend([PROMPT_FLAG.to_owned(), instructions()]);
        }
        args.extend(request.endpoint_args()?);
        let chat = !request.terminal && !truthy(pane.get("endpoint"));
        if kind == Kind::Claude && chat {
            args.extend([PROMPT_FLAG.to_owned(), "For source reads, use Blackseal code inspect or search then read when available. Otherwise use rg -n and Read with offset and limit. Start with at most 80 lines total per batch. Reuse excerpts. Avoid cat, whole-file dumps and parallel reads of entire modules. Expand only for a named dependency or missing context. Save build and test logs to a file and show only failures.".to_owned()]);
            if request.state.get("claudeCodingTools") == Some(&Value::Bool(true)) {
                args.push("--tools=Read,Edit,Write,Bash,Glob,Grep,ToolSearch,Agent".to_owned());
            }
        }
        let mut extra = request.endpoint_env()?;
        let folders = self.shared_folders(request);
        let added = folders
            .iter()
            .flat_map(|folder| ["--add-dir".to_owned(), folder.clone()]);
        match kind {
            Kind::Antigravity => {
                let name =
                    self.write_agent_file(request, &started.mcp.unwrap_or_default(), &mut run)?;
                self.unshare_bridge(&bridge)?;
                extra.push((
                    "BLACKSEAL_TICKET",
                    run.ticket.to_string_lossy().into_owned(),
                ));
                let mut trusted = vec![run.cwd.to_string_lossy().into_owned()];
                trusted.extend(folders.iter().cloned());
                let settings = json!({
                    "permissions": {"allow": ["mcp(blackseal/*)"]},
                    "trustedWorkspaces": trusted,
                });
                args.extend(["--agent".to_owned(), name]);
                args.extend(["--settings".to_owned(), settings.to_string()]);
                args.extend(added);
            }
            Kind::Codex if !folders.is_empty() => args.extend([
                "-c".to_owned(),
                format!("sandbox_workspace_write.writable_roots={}", json!(folders)),
            ]),
            Kind::Claude => args.extend(added),
            Kind::Command => {
                args.extend(["-lc".to_owned(), field(pane, "command").to_owned()]);
            }
            Kind::Codex | Kind::Shell => {}
        }
        if request.terminal && kind == Kind::Claude && !request.title.is_empty() {
            args.extend(["-n".to_owned(), request.title.to_owned()]);
        }
        if request.terminal && kind == Kind::Codex {
            extra.push(("CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "blackseal".to_owned()));
        }
        if kind == Kind::Codex
            && let Some(limit) = agents::effective_subagent_cli_limit(pane, request.state)
        {
            args.extend([
                "-c".to_owned(),
                format!("agents.max_threads={limit}"),
            ]);
            if limit >= 16 {
                args.extend(["-c".to_owned(), "agents.max_depth=4".to_owned()]);
            }
        }
        if kind == Kind::Claude
            && let Some(limit) = agents::effective_subagent_cli_limit(pane, request.state)
        {
            extra.push(("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", limit.to_string()));
        }
        run.args = join_prompts(args);
        run.env = self.env.agent();
        run.env.extend(
            extra
                .into_iter()
                .map(|(name, value)| (name.into(), value.into())),
        );
        if kind == Kind::Claude && chat {
            claude_limits(request.state, &mut run.env, &self.effective_model(pane));
        }
        Ok(run)
    }

    pub fn endpoint_launch(
        &self,
        state: &Map<String, Value>,
        pane: &Value,
        cwd: &Path,
        secrets: &Secrets,
    ) -> io::Result<EndpointLaunch> {
        let request = Request {
            state,
            pane,
            cwd,
            terminal: false,
            title: "",
            tools: None,
            models: &[],
            secrets,
        };
        Ok((request.endpoint_args()?, request.endpoint_env()?))
    }

    #[must_use]
    pub fn effective_model(&self, pane: &Value) -> String {
        let own = field(pane, "model");
        if !own.is_empty() || truthy(pane.get("endpoint")) {
            return own.to_owned();
        }
        let defaults = names::defaults(&self.dirs.codex, &self.dirs.claude);
        match field(pane, "provider") {
            "codex" => defaults.codex.model,
            "claude" => defaults.claude.model,
            _ => None,
        }
        .unwrap_or_default()
    }

    #[must_use]
    pub fn antigravity_tools(&self) -> Tools {
        let Some(exe) = self.env.binary("agy") else {
            return Tools::Missing;
        };
        let Ok(stamp) = stamp(&exe) else {
            return Tools::Missing;
        };
        let file = self.paths.data.join("antigravity-tools.json");
        if let Some(tools) = known(&file, &stamp) {
            return Tools::Known(tools);
        }
        Tools::Probe(Probe {
            exe,
            stamp,
            file,
            dir: self.launch_dir().join("agy-probe"),
            agent: self.gemini().join("agents/blackseal-toolcheck.md"),
            env: self.env.cli(),
            gate: Arc::clone(&self.gate),
        })
    }

    #[must_use]
    pub fn model_server(&self, pane: &Value) -> Option<ModelServer> {
        let endpoint = pane.get("endpoint")?;
        if field(endpoint, "kind") != "local" {
            return None;
        }
        let url = field(endpoint, "url");
        let serve = field(endpoint, "serve");
        Some(ModelServer {
            url: if url.is_empty() { LOCAL_SERVER } else { url }.to_owned(),
            serve: (!serve.is_empty()).then(|| serve.to_owned()),
            home: self.env.home.clone(),
            env: self.env.cli(),
            servers: Arc::clone(&self.servers),
        })
    }

    pub fn stop(&mut self) {
        {
            let mut servers = lock(&self.servers);
            servers.stopped = true;
            let urls: Vec<String> = servers.running.keys().cloned().collect();
            for url in urls {
                servers.stop(&url);
            }
        }
        for file in lock(&self.owners).keys() {
            let _ = fs::remove_file(file);
        }
    }
}

fn list(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn claude_limits(state: &Map<String, Value>, env: &mut Env, model: &str) {
    for (key, cap) in [
        ("BASH_MAX_OUTPUT_LENGTH", 6000),
        ("CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS", 2500),
    ] {
        let current = env
            .get(&OsString::from(key))
            .and_then(|v| v.to_str()?.parse::<u32>().ok());
        if !current.is_some_and(|n| n > 0 && n <= cap) {
            env.insert(key.into(), cap.to_string().into());
        }
    }
    env.remove(&OsString::from("CLAUDE_CODE_AUTO_COMPACT_WINDOW"));
    let set = |name: &str| {
        env.get(&OsString::from(name))
            .is_some_and(|value| !value.is_empty())
    };
    if truthy(state.get("handoffPercent"))
        || truthy(state.get("handoffTokens"))
        || set("DISABLE_AUTO_COMPACT")
        || set("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE")
    {
        return;
    }
    let limit = if crate::chat::claude_window(model) >= 1_000_000 {
        "500000"
    } else {
        "250000"
    };
    env.insert("CLAUDE_CODE_AUTO_COMPACT_WINDOW".into(), limit.into());
}

#[test]
fn claude_chat_limits_replace_stale_windows_and_keep_smaller_reads() {
    let key = OsString::from("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
    let bash = OsString::from("BASH_MAX_OUTPUT_LENGTH");
    let read = OsString::from("CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS");
    let mut env = Env::from([
        (key.clone(), "160000".into()),
        (bash.clone(), "30000".into()),
        (read.clone(), "1500".into()),
    ]);
    claude_limits(&Map::new(), &mut env, "haiku");
    assert_eq!(env.get(&key).and_then(|v| v.to_str()), Some("250000"));
    assert_eq!(env.get(&bash).and_then(|v| v.to_str()), Some("6000"));
    assert_eq!(env.get(&read).and_then(|v| v.to_str()), Some("1500"));
    claude_limits(&Map::new(), &mut env, "claude-opus-5-6");
    assert_eq!(env.get(&key).and_then(|v| v.to_str()), Some("500000"));
    env.insert("DISABLE_AUTO_COMPACT".into(), "1".into());
    claude_limits(&Map::new(), &mut env, "haiku");
    assert!(!env.contains_key(&key));
}
