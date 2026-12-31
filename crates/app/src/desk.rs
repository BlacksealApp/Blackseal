use std::{
    collections::BTreeMap,
    fmt::Write,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread,
};

use blackseal::store::{valid_server as valid, write_atomic};
use serde_json::{Map, Value, json};
#[cfg(target_os = "macos")]
use smappservice_rs::{AppService, ServiceStatus, ServiceType};
use tauri::{
    AppHandle, Manager, Theme, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    ipc::{Channel, InvokeResponseBody},
    webview::NewWindowResponse,
    window::Color,
};
#[cfg(target_os = "macos")]
use tauri::{ActivationPolicy, LogicalPosition, TitleBarStyle, Wry, menu::MenuItem};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_notification::NotificationExt;

use crate::{
    client::{Answer, Client, Hooks, RemoteTarget, Setup, lock, quoted, test_remote},
    mac::Mac,
    media::Media,
    relay::{PACE, Relay},
    update::{self, Said},
    vault::Vault,
    voice::Voice,
};

const PRIVATE: [&str; 7] = [
    "secrets",
    "shutdown",
    "retire",
    "saveKey",
    "addServer",
    "grant",
    "updateSource",
];
pub const LIVE: &str = "dev.blackseal.workspace";
const EMERGENCY: &str = "CmdOrCtrl+Shift+Escape";
const ACCESSIBILITY: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
const PREVIEW: &str = "This works in the installed app, not in the preview.";
const GONE: &str = "That file was moved or deleted.";

pub struct Desk {
    app: AppHandle,
    data: PathBuf,
    client: OnceLock<Arc<Client>>,
    worker: Mutex<Option<blackseal::service::worker::WorkerHandle>>,
    page: Arc<Mutex<Option<Channel<InvokeResponseBody>>>>,
    relay: Relay,
    quiet: AtomicBool,
    sounds: AtomicBool,
    #[cfg(target_os = "macos")]
    zoom: Mutex<f64>,
    #[cfg(target_os = "macos")]
    tray_status: Mutex<Option<MenuItem<Wry>>>,
    #[cfg(target_os = "macos")]
    working_agents: Mutex<std::collections::BTreeSet<String>>,
    media: Media,
    mac: Mac,
    updating: AtomicBool,
    vault: Vault,
    voice: Arc<Voice>,
}

struct Events(AppHandle);

fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn string<'a>(value: &'a Value, name: &str) -> &'a str {
    value.get(name).and_then(Value::as_str).unwrap_or_default()
}

fn truthy(value: &Value, name: &str) -> bool {
    value.get(name) == Some(&Value::Bool(true))
}

fn base() -> PathBuf {
    let packed = std::env::current_exe()
        .and_then(fs::canonicalize)
        .ok()
        .and_then(|program| Some(program.parent()?.parent()?.join("Resources")))
        .filter(|folder| folder.join("build/blackseal").is_file());
    if let Some(folder) = packed {
        return folder;
    }
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    fs::canonicalize(&root).unwrap_or(root)
}

fn daemon_program() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(dir) = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf))
        {
            for candidate in [
                dir.join("blackseal.exe"),
                dir.join("blackseal-x86_64-pc-windows-msvc.exe"),
            ] {
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
        base().join("build/blackseal.exe")
    }
    #[cfg(not(target_os = "windows"))]
    {
        base().join("build/blackseal")
    }
}

fn carried(data: &Path) -> String {
    let saved = fs::read_to_string(data.join("window.json"))
        .ok()
        .and_then(|saved| serde_json::from_str::<BTreeMap<String, String>>(&saved).ok())
        .and_then(|saved| serde_json::to_string(&saved).ok());
    saved.map_or_else(String::new, |saved| {
        format!("({})({saved});", include_str!("carry.js").trim_end())
    })
}

fn token(data: &Path, vault: Option<&Vault>) -> Result<String, String> {
    let file = data.join(if vault.is_some() {
        "daemon.key"
    } else {
        "window.key"
    });
    let saved = fs::read_to_string(&file)
        .ok()
        .and_then(|saved| vault.map_or(Some(saved.clone()), |vault| vault.open(&saved)))
        .filter(|saved| {
            saved.len() == 64
                && saved
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        });
    if let Some(saved) = saved {
        return Ok(saved);
    }
    let mut bytes = [0u8; 32];
    #[cfg(unix)]
    {
        use std::io::Read;
        fs::File::open("/dev/urandom")
            .and_then(|mut random| random.read_exact(&mut bytes))
            .map_err(text)?;
    }
    #[cfg(not(unix))]
    {
        use std::hash::{BuildHasher, RandomState};
        for chunk in bytes.chunks_mut(8) {
            let value = RandomState::new().hash_one(std::process::id()).to_le_bytes();
            for (slot, byte) in chunk.iter_mut().zip(value) {
                *slot = byte;
            }
        }
    }
    let token = bytes.iter().fold(String::new(), |mut token, byte| {
        write!(token, "{byte:02x}").ok();
        token
    });
    let kept = match vault {
        Some(vault) => vault.seal(&token)?,
        None => token.clone(),
    };
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(data).map_err(text)?;
    write_atomic(&file, &kept).map_err(text)?;
    Ok(token)
}

impl Hooks for Events {
    fn event(&self, name: &str, value: &str) {
        let desk = Arc::clone(&self.0.state::<Arc<Desk>>());
        desk.heard(name, value);
        if name == "connection"
            && serde_json::from_str(value).is_ok_and(|value: Value| truthy(&value, "refused"))
        {
            thread::spawn(move || desk.restart_stuck());
        }
    }

    fn ask(&self, kind: &str, details: &str) -> Answer {
        self.0.state::<Arc<Desk>>().answer(kind, details)
    }

    fn open(&self, sealed: &[String]) -> Value {
        self.0.state::<Arc<Desk>>().vault.open_all(sealed)
    }
}

impl Desk {
    pub fn new(app: AppHandle, data: PathBuf) -> Self {
        let tools = base().join("build");
        let page = app.clone();
        let voice = Voice::new(tools.join("dictation"), move |said| {
            page.state::<Arc<Self>>().emit("voice", &said.to_string());
        });
        let page = Arc::new(Mutex::new(None::<Channel<InvokeResponseBody>>));
        let shown = Arc::clone(&page);
        let relay = Relay::start(PACE, move |batch| {
            if let Some(page) = lock(&shown).as_ref() {
                page.send(InvokeResponseBody::Json(batch.to_owned())).ok();
            }
        });
        Self {
            media: Media::new(tools.join("desk")),
            mac: Mac::new(tools.join("control")),
            updating: AtomicBool::new(false),
            vault: Vault::new(if app.config().identifier == LIVE {
                "Blackseal"
            } else {
                "Blackseal Preview"
            }),
            voice,
            app,
            data,
            client: OnceLock::new(),
            worker: Mutex::new(None),
            page,
            relay,
            quiet: AtomicBool::new(false),
            sounds: AtomicBool::new(true),
            #[cfg(target_os = "macos")]
            zoom: Mutex::new(0.0),
            #[cfg(target_os = "macos")]
            tray_status: Mutex::new(None),
            #[cfg(target_os = "macos")]
            working_agents: Mutex::new(std::collections::BTreeSet::new()),
        }
    }

    pub fn create(&self) -> tauri::Result<()> {
        let app = self.app.clone();
        #[cfg(target_os = "macos")]
        let builder = WebviewWindowBuilder::new(
            &self.app,
            "main",
            WebviewUrl::App("ui/index.html".into()),
        )
        .title("Blackseal")
        .inner_size(1440.0, 920.0)
        .min_inner_size(860.0, 580.0)
        .title_bar_style(TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(LogicalPosition::new(19.0, 28.0));
        #[cfg(not(target_os = "macos"))]
        let builder = WebviewWindowBuilder::new(
            &self.app,
            "main",
            WebviewUrl::App("ui/index.html".into()),
        )
        .title("Blackseal")
        .inner_size(1440.0, 920.0)
        .min_inner_size(860.0, 580.0)
        .decorations(false);
        let window = builder
            .disable_drag_drop_handler()
            .initialization_script(include_str!("desk.js"))
            .initialization_script(carried(&self.data))
            .on_navigation(|url| {
                url.scheme() == "tauri"
                    || (matches!(url.scheme(), "http" | "https")
                        && url.host_str() == Some("tauri.localhost"))
            })
            .on_new_window(move |url, _| {
                open_link(url.as_str()).ok();
                app.state::<Arc<Self>>().show();
                NewWindowResponse::Deny
            })
            .build()?;
        if let Ok(theme) = window.theme() {
            window.set_background_color(Some(solid_bg(theme))).ok();
        }
        window.show().ok();
        window.set_focus().ok();
        Ok(())
    }

    fn window(&self) -> Result<WebviewWindow, String> {
        self.app
            .get_webview_window("main")
            .ok_or_else(|| "The window is closed.".into())
    }

    pub fn show(&self) {
        #[cfg(target_os = "macos")]
        {
            self.app
                .set_activation_policy(ActivationPolicy::Regular)
                .ok();
            self.app.show().ok();
        }
        if let Ok(window) = self.window() {
            window.unminimize().ok();
            window.show().ok();
            window.set_focus().ok();
        }
    }

    #[cfg(target_os = "macos")]
    pub fn hide_to_tray(&self) {
        self.hush();
        if let Ok(window) = self.window() {
            window.hide().ok();
        }
        self.app
            .set_activation_policy(ActivationPolicy::Accessory)
            .ok();
    }

    #[cfg(target_os = "macos")]
    pub fn set_tray_status(&self, item: MenuItem<Wry>) {
        *lock(&self.tray_status) = Some(item);
    }

    #[cfg(target_os = "macos")]
    fn refresh_tray(&self, connected: Option<bool>) {
        let count = lock(&self.working_agents).len();
        let label = match connected {
            Some(false) => "Blackseal service offline".to_owned(),
            _ if count == 1 => "1 agent working".to_owned(),
            _ if count > 1 => format!("{count} agents working"),
            _ => "Blackseal service running".to_owned(),
        };
        if let Some(item) = lock(&self.tray_status).as_ref() {
            item.set_text(&label).ok();
        }
        if let Some(tray) = self.app.tray_by_id(crate::menu::TRAY_ID) {
            tray.set_tooltip(Some(&label)).ok();
        }
    }

    #[cfg(target_os = "macos")]
    fn sync_tray_event(&self, event: &str, value: &Value) {
        match event {
            "connection" => {
                let on = truthy(value, "connected");
                if !on {
                    lock(&self.working_agents).clear();
                } else if let Some(live) = value
                    .get("state")
                    .and_then(|state| state.get("live"))
                    .and_then(Value::as_object)
                {
                    let mut set = lock(&self.working_agents);
                    set.clear();
                    for (id, entry) in live {
                        if string(entry, "status") == "working" {
                            set.insert(id.clone());
                        }
                    }
                }
                self.refresh_tray(Some(on));
            }
            "state" => {
                if let Some(live) = value.get("live").and_then(Value::as_object) {
                    let mut set = lock(&self.working_agents);
                    set.clear();
                    for (id, entry) in live {
                        if string(entry, "status") == "working" {
                            set.insert(id.clone());
                        }
                    }
                    drop(set);
                    self.refresh_tray(Some(true));
                }
            }
            "live" => {
                let id = string(value, "agent");
                if !id.is_empty() {
                    let mut set = lock(&self.working_agents);
                    if string(value, "status") == "working" {
                        set.insert(id.to_owned());
                    } else {
                        set.remove(id);
                    }
                    drop(set);
                    self.refresh_tray(Some(true));
                }
            }
            _ => {}
        }
    }

    pub fn listen(&self, channel: Channel<InvokeResponseBody>) {
        *lock(&self.page) = Some(channel);
        self.sync_fullscreen();
    }

    pub fn seen(&self, on: bool) {
        self.relay.seen(on);
        if on {
            self.emit("seen", "true");
        }
    }

    pub fn hush(&self) {
        self.voice.cancel(None);
    }

    pub fn hush_if_minimized(&self) {
        if self
            .window()
            .is_ok_and(|window| window.is_minimized().unwrap_or_default())
        {
            self.hush();
        }
    }

    #[cfg(target_os = "macos")]
    pub fn crashed(&self) {
        self.hush();
        if self
            .client
            .get()
            .is_some_and(|client| client.connected().is_ok())
        {
            self.call("revoke", "{}").ok();
        }
    }

    pub fn emit(&self, kind: &str, value: &str) {
        self.relay.say(kind, value);
    }

    pub fn sync_fullscreen(&self) {
        if let Ok(window) = self.window() {
            if let Ok(on) = window.is_fullscreen() {
                self.emit("fullscreen", if on { "true" } else { "false" });
            }
            if let Ok(on) = window.is_maximized() {
                self.emit("maximized", if on { "true" } else { "false" });
            }
        }
    }

    #[cfg(target_os = "macos")]
    pub fn zoom(&self, step: f64) {
        let mut level = lock(&self.zoom);
        *level = if step == 0.0 {
            0.0
        } else {
            (*level + step).clamp(-4.0, 6.0)
        };
        if let Ok(window) = self.window() {
            window.set_zoom(1.2_f64.powf(*level)).ok();
        }
    }

    pub fn close(&self) {
        self.hush();
        self.mac.stop();
        if let Some(client) = self.client.get() {
            client.close();
        }
    }

    pub fn notify(&self, op: &str, args: &Value) {
        if let Some(client) = self.client.get() {
            client.notify(op, args);
        }
    }

    pub fn call(&self, op: &str, args: &str) -> Answer {
        self.client
            .get()
            .ok_or("Connect to Blackseal first.")?
            .call(op, args)
    }

    fn fetch(&self, op: &str, args: &Value) -> Result<Value, String> {
        serde_json::from_str(&self.call(op, &args.to_string())?).map_err(text)
    }

    fn remote_file(&self) -> PathBuf {
        self.data.join("remote.json")
    }

    fn load_remote(&self) -> Option<RemoteTarget> {
        let raw = fs::read_to_string(self.remote_file()).ok()?;
        let parsed: Value = serde_json::from_str(&raw).ok()?;
        let addr = string(&parsed, "addr").trim().to_owned();
        let token = string(&parsed, "token").trim().to_owned();
        if addr.is_empty() || token.is_empty() {
            return None;
        }
        Some(RemoteTarget { addr, token })
    }

    fn remote_status(&self) -> Value {
        match self.load_remote() {
            Some(target) => json!({ "connected": true, "addr": target.addr }),
            None => json!({ "connected": false, "addr": "" }),
        }
    }

    fn remote_connect(&self, args: &Value) -> Result<Value, String> {
        let raw_addr = string(args, "addr").trim().to_owned();
        let raw_secret = string(args, "token").trim().to_owned();
        if raw_addr.is_empty() || raw_secret.is_empty() {
            return Err("Enter both the host address and 6-digit code (or token).".into());
        }
        let addr = blackseal::service::worker::normalize_addr(&raw_addr)?;
        let token = if blackseal::service::worker::is_pair_code(&raw_secret) {
            blackseal::service::worker::redeem_pair_code(&addr, &raw_secret)?
        } else {
            raw_secret
        };
        let skip_test = args.get("skipTest") == Some(&Value::Bool(true))
            && token.starts_with("bsr_")
            && token.len() >= 20;
        if !skip_test {
            test_remote(&addr, &token)?;
        }
        let body = json!({ "addr": addr, "token": token }).to_string();
        write_atomic(&self.remote_file(), &body).map_err(text)?;
        Ok(json!({ "connected": true, "addr": addr, "restartRequired": true }))
    }

    fn start_worker(&self, remote: &RemoteTarget) {
        let mut slot = lock(&self.worker);
        if let Some(old) = slot.take() {
            old.stop();
        }
        let work_dir = self.data.join("RemoteWork");
        let id = blackseal::service::worker::worker_id(&self.data);
        let handle = blackseal::service::worker::start_worker(
            blackseal::service::worker::WorkerConfig {
                addr: remote.addr.clone(),
                token: remote.token.clone(),
                data_dir: self.data.clone(),
                work_dir,
                max_jobs: 2,
                id,
                name: String::new(),
                headless: false,
            },
        );
        *slot = Some(handle);
    }

    fn stop_worker(&self) {
        if let Some(handle) = lock(&self.worker).take() {
            handle.stop();
        }
    }

    fn remote_disconnect(&self) -> Value {
        self.stop_worker();
        fs::remove_file(self.remote_file()).ok();
        json!({ "connected": false, "addr": "", "restartRequired": true })
    }

    #[cfg(windows)]
    fn find_worker_script(&self) -> Option<PathBuf> {
        let rel = Path::new("scripts").join("setup-worker-account.ps1");
        if let Ok(exe) = std::env::current_exe() {
            for dir in exe.ancestors().take(5) {
                let candidate = dir.join(&rel);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        if let Ok(known) = self.fetch("updateFolder", &json!({}))
            && let Some(folder) = known.as_str()
        {
            let candidate = Path::new(folder).join(&rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            let candidate = cwd.join(&rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        if let Ok(res) = self.app.path().resource_dir() {
            let candidate = res.join(&rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }

    #[cfg(windows)]
    fn setup_isolated_worker(&self, args: &Value) -> Result<Value, String> {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let raw_addr = string(args, "addr").trim().to_owned();
        let raw_secret = string(args, "code").trim().to_owned();
        if raw_addr.is_empty() || raw_secret.is_empty() {
            return Err("Enter both the host address and 6-digit code.".into());
        }
        let addr = blackseal::service::worker::normalize_addr(&raw_addr)?;
        let is_code = blackseal::service::worker::is_pair_code(&raw_secret);
        let is_token = raw_secret.starts_with("bsr_")
            && raw_secret.len() >= 20
            && raw_secret
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == b'_');
        if !is_code && !is_token {
            return Err("Enter the 6-digit pairing code shown on the host computer.".into());
        }
        let script = self
            .find_worker_script()
            .ok_or_else(|| "Could not locate scripts/setup-worker-account.ps1.".to_owned())?;
        let script_esc = script.to_string_lossy().replace('\'', "''");
        let addr_esc = addr.replace('\'', "''");
        let secret_flag = if is_code { "-Code" } else { "-Token" };
        let secret_esc = raw_secret.replace('\'', "''");
        let bin = daemon_program();
        let bin_arg = if bin.is_file() {
            let bin_esc = bin.to_string_lossy().replace('\'', "''");
            format!(" -BinaryPath '{bin_esc}'")
        } else {
            String::new()
        };
        let wrapper = std::env::temp_dir().join(format!(
            "blackseal-worker-setup-{}.ps1",
            std::process::id()
        ));
        let wrapper_esc = wrapper.to_string_lossy().replace('\'', "''");
        let wrapper_body = format!(
            "$ErrorActionPreference = 'Stop'\r\n\
$logFile = Join-Path $env:TEMP 'blackseal-worker-setup.log'\r\n\
Start-Transcript -Path $logFile -Force | Out-Null\r\n\
try {{\r\n\
    & '{script_esc}' -HostAddr '{addr_esc}' {secret_flag} '{secret_esc}'{bin_arg}\r\n\
    Write-Host ''\r\n\
    Write-Host 'Isolated worker setup finished.' -ForegroundColor Green\r\n\
    Start-Sleep -Seconds 2\r\n\
}} catch {{\r\n\
    Write-Host ''\r\n\
    Write-Host ('Setup failed: ' + $_.Exception.Message) -ForegroundColor Red\r\n\
    Write-Host ('Details saved to ' + $logFile)\r\n\
    Read-Host 'Press Enter to close' | Out-Null\r\n\
}} finally {{\r\n\
    Stop-Transcript | Out-Null\r\n\
    Remove-Item -LiteralPath '{wrapper_esc}' -Force -ErrorAction SilentlyContinue\r\n\
}}\r\n"
        );
        write_atomic(&wrapper, &wrapper_body).map_err(text)?;
        let launch = format!(
            "Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','\"{wrapper_esc}\"')"
        );
        Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", &launch])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|error| format!("Could not launch Windows setup prompt: {error}"))?;
        Ok(json!({ "started": true, "addr": addr }))
    }

    #[cfg(not(windows))]
    fn setup_isolated_worker(&self, _args: &Value) -> Result<Value, String> {
        let _ = self;
        Err("Isolated Windows worker setup is only available on Windows.".into())
    }

    fn connect(&self) -> Result<(), String> {
        let remote = self.load_remote();
        if let Some(target) = &remote {
            self.start_worker(target);
        }
        let setup = Setup {
            program: daemon_program(),
            token: token(&self.data, self.installed().is_ok().then_some(&self.vault))?,
            data: self.data.clone(),
            remote,
        };
        self.client
            .get_or_init(|| Client::start(setup, Arc::new(Events(self.app.clone()))));
        Ok(())
    }

    #[cfg(target_os = "macos")]
    pub fn stop_everything(&self) {
        if self.client.get().is_none() {
            return self.app.exit(0);
        }
        let status = self.fetch("status", &json!({})).unwrap_or_default();
        let running: Vec<&str> = status
            .get("running")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        if !running.is_empty() {
            let verb = if running.len() == 1 { "is" } else { "are" };
            let detail = format!("{} {verb} working now.", running.join(", "));
            if !self.confirm(
                "Stop all running agents?",
                &detail,
                "Stop and quit",
                "Cancel",
            ) {
                return;
            }
        }
        self.call("shutdown", "{}").ok();
        self.app.exit(0);
    }

    fn restart_stuck(&self) {
        if !self.confirm(
            "Blackseal can't reach its running agents.",
            "The key that connects this window to them changed. Restarting stops what they are doing now; their chats are kept.",
            "Restart agents",
            "Cancel",
        ) {
            return;
        }
        let pid = fs::read(self.data.join("daemon.json"))
            .ok()
            .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
            .and_then(|daemon| daemon.get("pid").and_then(Value::as_u64))
            .filter(|pid| *pid > 1);
        if let Some(pid) = pid {
            #[cfg(unix)]
            Command::new("/bin/kill")
                .args(["-TERM", &pid.to_string()])
                .status()
                .ok();
            #[cfg(windows)]
            {
                let mut cmd = Command::new("taskkill");
                cmd.args(["/PID", &pid.to_string(), "/F"]);
                std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
                cmd.status().ok();
            }
        }
        if let Some(client) = self.client.get() {
            client.connected().ok();
        }
    }

    fn thumbnail(&self, args: &Value) -> Answer {
        let at = |name| args.get(name).cloned().unwrap_or_default();
        if self.load_remote().is_some() {
            let remote = if string(args, "mail").is_empty() {
                self.fetch(
                    "previewFileBytes",
                    &json!({ "id": at("agent"), "path": at("path") }),
                )?
            } else {
                self.fetch(
                    "mailFileBytes",
                    &json!({ "id": at("mail"), "n": at("n") }),
                )?
            };
            let mime = string(&remote, "mime");
            let data = string(&remote, "data");
            if data.is_empty() || !mime.starts_with("image/") {
                return Ok("null".into());
            }
            return Ok(json!({ "url": format!("data:{mime};base64,{data}") }).to_string());
        }
        let found = if string(args, "mail").is_empty() {
            self.fetch(
                "previewFile",
                &json!({ "id": at("agent"), "path": at("path") }),
            )?
        } else {
            self.fetch("mailFile", &json!({ "id": at("mail"), "n": at("n") }))?
        };
        if found.is_null() {
            return Ok("null".into());
        }
        let size = at("size").as_u64();
        Ok(self
            .media
            .thumbnail(string(&found, "path"), size)
            .to_string())
    }

    fn share_mail(&self, args: &Value) -> Result<(), String> {
        let count = args.get("count").and_then(Value::as_u64).unwrap_or(0);
        let mut files = Vec::new();
        for n in 0..count.min(50) {
            let file = self.fetch("mailFile", &json!({ "id": args.get("id"), "n": n }))?;
            if truthy(&file, "exists") {
                files.push(string(&file, "path").to_owned());
            }
        }
        self.media.share(&files)
    }

    fn share_note(&self, args: &Value) -> Result<(), String> {
        let file = self.fetch("noteFile", &json!({ "name": args.get("name") }))?;
        self.media
            .share(&[file.as_str().unwrap_or_default().to_owned()])
    }

    fn confirm(&self, message: &str, detail: &str, yes: &str, no: &str) -> bool {
        self.show();
        self.app
            .dialog()
            .message(detail)
            .title(message)
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(yes.into(), no.into()))
            .blocking_show()
    }

    fn installed(&self) -> Result<(), String> {
        if self.app.config().identifier == LIVE {
            return Ok(());
        }
        Err(PREVIEW.into())
    }

    pub fn guard(&self) {
        if self.installed().is_err() {
            return;
        }
        self.app
            .global_shortcut()
            .on_shortcut(EMERGENCY, |app, _, press| {
                if press.state() == ShortcutState::Pressed {
                    let desk = Arc::clone(&app.state::<Arc<Self>>());
                    thread::spawn(move || {
                        desk.mac.stop();
                        desk.call("revoke", "{}").ok();
                    });
                }
            })
            .ok();
    }

    fn control(&self) -> Value {
        let ready = self.installed().is_ok();
        json!({
            "trusted": ready && self.media.trusted(false),
            "shortcut": ready && self.app.global_shortcut().is_registered(EMERGENCY),
        })
    }

    fn allow_control(&self) -> Result<(), String> {
        self.installed()?;
        self.media.trusted(true);
        tauri_plugin_opener::open_url(ACCESSIBILITY, None::<&str>).map_err(text)
    }

    fn grant(&self, x: &Value) -> Answer {
        self.installed()?;
        let ready = self.control();
        if !truthy(&ready, "trusted") {
            return Err("macOS says Blackseal isn’t allowed in Accessibility. If it is already on there, select Blackseal, remove it with −, then add it again with +.".into());
        }
        if !truthy(&ready, "shortcut") {
            return Err(
                "⌘⇧Esc is taken by another app, so Mac control can't be stopped safely.".into(),
            );
        }
        let mut wanted = Map::new();
        for name in ["id", "all"] {
            if let Some(value) = x.get(name) {
                wanted.insert(name.into(), value.clone());
            }
        }
        self.call("grant", &Value::Object(wanted).to_string())
    }

    fn save_key(&self, x: &Value) -> Answer {
        let plain = string(x, "key").trim();
        if plain.encode_utf16().count() > 300 {
            return Err("Paste a valid API key.".into());
        }
        let args = if plain.is_empty() {
            json!({})
        } else {
            json!({ "sealed": self.vault.seal(plain)?, "plain": plain })
        };
        self.call("saveKey", &args.to_string())?;
        self.call("openrouter", r#"{"force":true}"#)
    }

    fn add_server(&self, x: &Value) -> Answer {
        let (name, source) = (string(x, "name"), string(x, "source"));
        if !source.is_empty() {
            let args = json!({ "name": name, "source": source });
            return self.call("addServer", &args.to_string());
        }
        let config = valid(x.get("config").unwrap_or(&Value::Null)).map_err(text)?;
        let args = json!({
            "name": name,
            "config": config,
            "sealed": self.vault.seal(&config.to_string())?,
        });
        self.call("addServer", &args.to_string())
    }

    fn notice(&self, message: &str, detail: &str) {
        self.show();
        self.app
            .dialog()
            .message(detail)
            .title(message)
            .kind(MessageDialogKind::Info)
            .blocking_show();
    }

    fn install_update(&self) -> Result<(), String> {
        self.installed()?;
        let pubkey = update::updater_pubkey(&self.app)
            .ok_or_else(|| "Automatic updates aren't enabled in this build yet. Use Download instead.".to_owned())?;
        if self.updating.swap(true, Ordering::Relaxed) {
            return Ok(());
        }
        let result = update::install_updater(
            &self.app,
            &pubkey,
            |kind, payload| self.emit(kind, payload),
            || self.close(),
        );
        self.updating.store(false, Ordering::Relaxed);
        match result {
            Ok(()) => {
                #[cfg(not(target_os = "windows"))]
                self.app.restart();
                #[cfg(target_os = "windows")]
                Ok(())
            }
            Err(problem) => {
                self.emit(
                    "updater",
                    &json!({ "phase": "error", "message": &problem }).to_string(),
                );
                Err(problem)
            }
        }
    }

    fn update(&self) -> Result<(), String> {
        self.installed()?;
        if self.updating.swap(true, Ordering::Relaxed) {
            return Ok(());
        }
        let ended = self.update_from_source();
        self.updating.store(false, Ordering::Relaxed);
        if let Err(problem) = ended {
            self.emit("update", "null");
            self.notice("Update failed. Blackseal wasn't changed.", &problem);
        }
        Ok(())
    }

    fn update_from_source(&self) -> Result<(), String> {
        let known = self.fetch("updateFolder", &json!({}))?;
        let source = if let Some(known) = known.as_str() {
            known.to_owned()
        } else {
            let ask = json!({ "title": "Choose the Blackseal source checkout" });
            let chosen: Value = serde_json::from_str(&self.choose_folder(&ask)?).map_err(text)?;
            let Some(chosen) = chosen.as_str() else {
                return Ok(());
            };
            chosen.to_owned()
        };
        let Some(script) = update::script(Path::new(&source)) else {
            self.notice(
                "That folder isn't a Blackseal checkout.",
                "Choose the folder cloned from GitHub. It contains package.json and .git.",
            );
            return Ok(());
        };
        if known.is_null() {
            self.call("updateSource", &json!({ "path": source }).to_string())?;
        }
        let program = std::env::current_exe().map_err(text)?;
        let target = program
            .ancestors()
            .nth(3)
            .ok_or("The app folder is missing.")?;
        let mut command =
            Command::new(update::node().ok_or("Install Node.js to update Blackseal.")?);
        command
            .arg(script)
            .arg(target)
            .arg(std::process::id().to_string());
        update::run(command, |said| match said {
            Said::Show(step) => {
                self.emit("update", &step.to_string());
                None
            }
            Said::Ask(ask) => {
                let (message, detail) = (string(&ask, "message"), string(&ask, "detail"));
                let button = |at: usize| {
                    let name = ask.get("buttons").and_then(|buttons| buttons.get(at));
                    name.and_then(Value::as_str)
                };
                let (Some(yes), Some(no)) = (button(0), button(1)) else {
                    self.notice(message, detail);
                    return Some(0);
                };
                Some(usize::from(!self.confirm(message, detail, yes, no)))
            }
            Said::Quit => {
                self.app.exit(0);
                None
            }
        })
    }

    #[cfg_attr(not(target_os = "macos"), expect(clippy::unused_self))]
    fn login(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            self.installed().is_ok()
                && AppService::new(ServiceType::MainApp).status() == ServiceStatus::Enabled
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }

    #[cfg_attr(
        not(target_os = "macos"),
        expect(clippy::unused_self, clippy::unnecessary_wraps)
    )]
    fn open_at_login(&self, on: bool) -> Result<bool, String> {
        #[cfg(target_os = "macos")]
        {
            self.installed()?;
            let service = AppService::new(ServiceType::MainApp);
            if on {
                service.register().ok();
            } else {
                service.unregister().ok();
            }
            Ok(self.login())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = on;
            Ok(false)
        }
    }

    fn answer(&self, kind: &str, details: &str) -> Answer {
        if kind == "control" {
            self.installed()?;
            return self.mac.ask(details);
        }
        if kind == "peerApprove" {
            let details: Value = serde_json::from_str(details).map_err(text)?;
            let from_peer = string(&details, "fromPeer");
            let agent = string(&details, "agent");
            let cwd = string(&details, "cwd");
            let command = string(&details, "command");
            let denied = self.confirm(
                &format!("Allow remote job from {from_peer}?"),
                &format!(
                    "Agent: {agent}\nFolder: {cwd}\n\n{command}\n\nSet Approval to Auto in Settings → General → Other Computers to skip future prompts."
                ),
                "Deny",
                "Allow",
            );
            return Ok((!denied).to_string());
        }
        if kind != "share" {
            return Err(format!("Unknown request: {kind}"));
        }
        let details: Value = serde_json::from_str(details).map_err(text)?;
        let name = string(&details, "name");
        let receiver = match string(&details, "provider") {
            "claude" => "Claude",
            "codex" => "Codex",
            "antigravity" => "Gemini",
            _ => name,
        };
        let private = self.confirm(
            &format!("Share this Mac data with {name}?"),
            &format!(
                "{receiver} receives this and may keep it in its history.\n\n{}",
                string(&details, "preview")
            ),
            "Keep private",
            "Share once",
        );
        Ok((!private).to_string())
    }

    fn heard(&self, event: &str, value: &str) {
        self.emit(event, value);
        if !matches!(event, "arrived" | "finished" | "state" | "connection" | "live") {
            return;
        }
        let Ok(value) = serde_json::from_str::<Value>(value) else {
            return;
        };
        #[cfg(target_os = "macos")]
        self.sync_tray_event(event, &value);
        if event == "live" {
            return;
        }
        let revoked = event == "state" && value.get("control") == Some(&Value::Null);
        if revoked || (event == "connection" && !truthy(&value, "connected")) {
            self.mac.stop();
        }
        let prefs = match event {
            "state" => value.get("prefs"),
            "connection" => value.get("state").and_then(|state| state.get("prefs")),
            _ => None,
        };
        if let Some(prefs) = prefs {
            let off = |name| prefs.get(name) == Some(&Value::Bool(false));
            self.quiet.store(off("notify"), Ordering::Relaxed);
            self.sounds.store(!off("sounds"), Ordering::Relaxed);
        }
        let from = string(&value, "from");
        let title = match (event, string(&value, "kind")) {
            ("arrived", "delivery") => format!("{from} delivered something"),
            ("arrived", "question") => format!("{from} has a question"),
            ("arrived", "permission") => format!("{from} needs permission"),
            ("finished", _) if !truthy(&value, "automatic") => {
                let name = string(&value, "name");
                match string(&value, "ended") {
                    "stopped" => return,
                    "error" => format!("{name} ran into a problem"),
                    _ => format!("{name} replied"),
                }
            }
            _ => return,
        };
        let body = match (event, string(&value, "text"), string(&value, "ended")) {
            ("arrived", ..) => string(&value, "title"),
            (_, "", "error") => "Open the chat to see what happened.",
            (_, body, _) => body,
        };
        self.alert(&title, body);
    }

    fn alert(&self, title: &str, body: &str) {
        let focused = self
            .window()
            .is_ok_and(|window| window.is_focused().unwrap_or_default());
        if focused || self.quiet.load(Ordering::Relaxed) {
            return;
        }
        let body: String = body.chars().take(200).collect();
        let mut notice = self.app.notification().builder().title(title).body(body);
        if self.sounds.load(Ordering::Relaxed) {
            notice = notice.sound("default");
        }
        notice.show().ok();
    }

    fn set_glass(&self) -> Result<bool, String> {
        let window = self.window()?;
        let color = solid_bg(window.theme().map_err(text)?);
        window.set_background_color(Some(color)).map_err(text)?;
        Ok(false)
    }

    fn open_file(&self, op: &str, args: &Value) -> Answer {
        use base64::{Engine, engine::general_purpose::STANDARD};
        if self.load_remote().is_some() {
            if truthy(args, "reveal") {
                return Err("That file lives on the host computer.".into());
            }
            let bytes_op = if op == "mailFile" {
                "mailFileBytes"
            } else {
                "previewFileBytes"
            };
            let remote = self.fetch(bytes_op, args)?;
            let mime = string(&remote, "mime");
            let data = string(&remote, "data");
            let name = string(&remote, "name");
            if data.is_empty() {
                return Err("That file is missing or over 25 MB. Open it on the host computer or via the mobile link.".into());
            }
            if mime.starts_with("image/")
                || mime.starts_with("video/")
                || mime.starts_with("audio/")
                || mime == "application/pdf"
            {
                return Ok(json!({
                    "url": format!("data:{mime};base64,{data}"),
                    "mime": mime,
                    "name": name,
                })
                .to_string());
            }
            let decoded = STANDARD.decode(data).map_err(text)?;
            let safe: String = name
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            let dir = std::env::temp_dir().join("blackseal-remote");
            fs::create_dir_all(&dir).map_err(text)?;
            let target = dir.join(if safe.is_empty() { "file" } else { &safe });
            fs::write(&target, decoded).map_err(text)?;
            tauri_plugin_opener::open_path(target, None::<&str>).map_err(text)?;
            return Ok("null".into());
        }
        let file = self.fetch(op, args)?;
        let path = string(&file, "path");
        if path.is_empty() || file.get("exists") == Some(&Value::Bool(false)) {
            return Err(GONE.into());
        }
        if truthy(args, "look") {
            preview(path)?;
            return Ok("null".into());
        }
        if truthy(args, "reveal") || !truthy(&file, "opens") {
            tauri_plugin_opener::reveal_item_in_dir(path).map_err(text)?;
            return Ok("null".into());
        }
        tauri_plugin_opener::open_path(path, None::<&str>).map_err(text)?;
        Ok("null".into())
    }

    fn choose_files(&self, args: &Value) -> Answer {
        self.show();
        let Some(files) = self
            .app
            .dialog()
            .file()
            .set_title("Attach files")
            .set_parent(&self.window()?)
            .blocking_pick_files()
        else {
            return Ok("[]".into());
        };
        if self.load_remote().is_some() {
            use base64::{Engine, engine::general_purpose::STANDARD};
            const MAX_BYTES: u64 = 50 * 1024 * 1024;
            let mut blobs = Vec::with_capacity(files.len());
            for file in files {
                let path = file.into_path().map_err(text)?;
                let meta = fs::metadata(&path).map_err(text)?;
                if !meta.is_file() {
                    return Err("Folders can't be attached. Choose files.".into());
                }
                if meta.len() > MAX_BYTES {
                    return Err("Files must be under 50 MB.".into());
                }
                let bytes = fs::read(&path).map_err(text)?;
                let name = path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned();
                blobs.push(json!({ "name": name, "data": STANDARD.encode(bytes) }));
            }
            return self.call(
                "attach",
                &json!({ "id": args.get("id"), "paths": [], "blobs": blobs }).to_string(),
            );
        }
        let mut paths = Vec::with_capacity(files.len());
        for file in files {
            paths.push(file.into_path().map_err(text)?.to_string_lossy().into_owned());
        }
        self.call(
            "attach",
            &json!({ "id": args.get("id"), "paths": paths }).to_string(),
        )
    }

    fn choose_folder(&self, args: &Value) -> Answer {
        self.show();
        let title = match string(args, "title") {
            "" => "Choose a folder",
            title => title,
        };
        let mut dialog = self
            .app
            .dialog()
            .file()
            .set_title(title)
            .set_can_create_directories(true)
            .set_parent(&self.window()?);
        if let start @ [_, ..] = string(args, "start").as_bytes() {
            dialog = dialog.set_directory(String::from_utf8_lossy(start).as_ref());
        }
        match dialog.blocking_pick_folder() {
            Some(folder) => {
                let folder = folder.into_path().map_err(text)?;
                let folder = fs::canonicalize(folder).map_err(text)?;
                Ok(quoted(&folder.to_string_lossy()))
            }
            None => Ok("null".into()),
        }
    }

    fn act(&self, args: &Value) -> Result<(), String> {
        let window = self.window()?;
        let act = string(args, "act");
        match act {
            "close" => window.close(),
            "minimize" => window.minimize(),
            "maximize" if window.is_maximized().unwrap_or_default() => window.unmaximize(),
            "maximize" => window.maximize(),
            _ => return Err("Unknown window action.".into()),
        }
        .map_err(text)?;
        if act == "maximize" {
            self.sync_fullscreen();
        }
        Ok(())
    }

    fn hello(&self) -> Answer {
        self.connect()?;
        let state = self.call("snapshot", "{}")?;
        let version = quoted(&self.app.package_info().version.to_string());
        let (packed, control, login) = (self.installed().is_ok(), self.control(), self.login());
        Ok(format!(
            r#"{{"state":{state},"version":{version},"packaged":{packed},"control":{control},"login":{login}}}"#
        ))
    }

    pub fn perform(&self, op: &str, args: &str) -> Answer {
        let x: Value = serde_json::from_str(args).unwrap_or_default();
        let done = |()| "null".to_owned();
        match op {
            "hello" => self.hello(),
            "theme" => {
                self.app.set_theme(match string(&x, "mode") {
                    "light" => Some(Theme::Light),
                    "dark" => Some(Theme::Dark),
                    _ => None,
                });
                if let Ok(window) = self.window()
                    && let Ok(theme) = window.theme()
                {
                    window.set_background_color(Some(solid_bg(theme))).ok();
                }
                Ok(done(()))
            }
            "glass" => self.set_glass().map(|on| on.to_string()),
            "window" => self.act(&x).map(done),
            "wallpaper" => Ok(done(())),
            "badge" => {
                let count = x.get("count").and_then(Value::as_i64);
                self.window()?
                    .set_badge_count(count.filter(|count| *count > 0))
                    .map(done)
                    .map_err(text)
            }
            "chooseFolder" => self.choose_folder(&x),
            "chooseFiles" => self.choose_files(&x),
            "dropFiles" => self.call("attach", args),
            "openMailFile" => self.open_file("mailFile", &x),
            "openPreviewFile" => self.open_file("previewFile", &x),
            "revealFolder" => {
                let dir = string(&x, "path");
                if !Path::new(dir).is_dir() {
                    return Err("That folder is gone.".into());
                }
                tauri_plugin_opener::reveal_item_in_dir(dir)
                    .map(done)
                    .map_err(text)
            }
            "openLink" => open_link(string(&x, "url")).map(done),
            "controlReady" => Ok(self.control().to_string()),
            "reconnect" => {
                self.connect()?;
                let client = self.client.get().ok_or("Connect to Blackseal first.")?;
                client.connected().map(done)
            }
            "thumb" => self.thumbnail(&x),
            "shareMailFiles" => self.share_mail(&x).map(done),
            "shareNote" => self.share_note(&x).map(done),
            "voiceStart" => self.voice.start(string(&x, "id")).map(done),
            "voiceStop" => {
                self.voice.stop(string(&x, "id"));
                Ok(done(()))
            }
            "voiceCancel" => {
                self.voice.cancel(x.get("id").and_then(Value::as_str));
                Ok(done(()))
            }
            "allowControl" => self.allow_control().map(done),
            "grant" => self.grant(&x),
            "saveKey" => self.save_key(&x),
            "addServer" => self.add_server(&x),
            "openAtLogin" => self
                .open_at_login(truthy(&x, "on"))
                .map(|on| on.to_string()),
            "checkForUpdates" => self.update().map(done),
            "latestRelease" => {
                let version = self.app.package_info().version.to_string();
                if update::updater_pubkey(&self.app).is_some() && self.installed().is_ok() {
                    return Ok(update::check_updater(&self.app, &version).to_string());
                }
                Ok(update::check_latest_release(&version).to_string())
            }
            "installUpdate" => self.install_update().map(done),
            "remoteStatus" => Ok(self.remote_status().to_string()),
            "remoteTest" => test_remote(string(&x, "addr"), string(&x, "token"))
                .map(|protocol| json!({ "ok": true, "protocol": protocol }).to_string()),
            "remoteConnect" => self.remote_connect(&x).map(|v| v.to_string()),
            "remoteDisconnect" => Ok(self.remote_disconnect().to_string()),
            "setupIsolatedWorker" => self.setup_isolated_worker(&x).map(|v| v.to_string()),
            "openDaemonLog" => {
                let log = self.data.join("daemon.log");
                if log.exists() {
                    tauri_plugin_opener::reveal_item_in_dir(log).map_err(text)?;
                } else {
                    std::fs::create_dir_all(&self.data).map_err(text)?;
                    tauri_plugin_opener::open_path(&self.data, None::<&str>).map_err(text)?;
                }
                Ok(done(()))
            }
            "restartApp" => {
                self.app.restart();
            }
            _ if PRIVATE.contains(&op) => Err(format!("Unknown operation: {op}")),
            _ => self.call(op, args),
        }
    }
}

fn solid_bg(theme: Theme) -> Color {
    match theme {
        Theme::Dark => Color(0x0e, 0x10, 0x15, 0xff),
        _ => Color(0xed, 0xf1, 0xf7, 0xff),
    }
}

fn preview(path: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        Command::new("/usr/bin/qlmanage")
            .args(["-p", path])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map(drop)
            .map_err(text)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        Err("Quick Look is only available on macOS.".into())
    }
}

fn open_link(url: &str) -> Result<(), String> {
    let url = Url::parse(url).map_err(text)?;
    if !matches!(url.scheme(), "https" | "http" | "mailto") {
        return Err("Blackseal only opens web links.".into());
    }
    tauri_plugin_opener::open_url(url.as_str(), None::<&str>).map_err(text)
}
