use std::{
    collections::{BTreeMap, VecDeque},
    fs::{self, File},
    io::{self, Read, Write},
    net::{Shutdown, TcpStream, ToSocketAddrs},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc, Mutex, OnceLock, PoisonError,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Sender},
    },
    thread,
    time::{Duration, Instant},
};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::{Answer, Desk, Fault, Outcome, Step, access, fail, remote, text, uuid};
use crate::{
    files,
    process::{Env, Environment},
    store::{create_dir, read_json, write_atomic},
    text::{cut, trim},
    wire::{Frames, MAX_FRAME, send},
};
#[cfg(windows)]
use crate::process::hide_window;

const DEFAULT_PORT: u16 = 48195;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const APPROVE_TIMEOUT: Duration = Duration::from_secs(60);
const RUN_RPC_TIMEOUT: Duration = Duration::from_secs(70);
const TOTAL_WAIT_BUDGET: Duration = Duration::from_secs(75);
const MAX_LS_ENTRIES: usize = 500;
const CHUNK_BYTES: usize = 512 * 1024;
const MAX_TRANSFER_BYTES: u64 = 512 * 1024 * 1024;
const MAX_DIR_FILES: usize = 2_000;
const MAX_TAIL_BYTES: usize = 128 * 1024;
const DEFAULT_JOB_TIMEOUT: u64 = 600;
const MAX_JOB_TIMEOUT: u64 = 3_600;
const DEFAULT_WAIT_SECS: u64 = 30;
const MAX_WAIT_SECS: u64 = 60;
const DEFAULT_MAX_JOBS: usize = 2;
const MAX_JOBS_CAP: usize = 4;
const KEPT_JOBS: usize = 40;
const MAX_NAME_LEN: usize = 80;
const MAX_CMD_LEN: usize = 32_000;
const MAX_ARGS: usize = 128;
const MAX_WATCH_RETRIES: u32 = 8;
const WATCH_MIN_POLL: Duration = Duration::from_secs(1);
const WATCH_MAX_POLL: Duration = Duration::from_secs(5);
const PEERS_FILE: &str = "peers.json";
const DEFAULT_WORK_FOLDER: &str = "RemoteWork";
const SCRUBBED_ENV: [&str; 9] = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDECODE",
    "ELECTRON_RUN_AS_NODE",
    "ELECTRON_NO_ATTACH_CONSOLE",
    "CODEX_THREAD_ID",
    "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
    "BLACKSEAL_DATA",
];

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn hex_digest(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn sha256_file(path: &Path) -> io::Result<(u64, String)> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let count = file.read(&mut buf)?;
        if count == 0 {
            break;
        }
        hasher.update(buf.get(..count).unwrap_or_default());
        total = total.saturating_add(u64::try_from(count).unwrap_or(u64::MAX));
    }
    Ok((total, hex_digest(&hasher.finalize())))
}

fn unix_ms() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

fn tail_append(buf: &mut Vec<u8>, truncated: &mut bool, incoming: &[u8]) {
    if incoming.is_empty() {
        return;
    }
    if incoming.len() >= MAX_TAIL_BYTES {
        buf.clear();
        let keep = incoming.get(incoming.len() - MAX_TAIL_BYTES..).unwrap_or_default();
        buf.extend_from_slice(keep);
        *truncated = true;
        return;
    }
    let overflow = (buf.len() + incoming.len()).saturating_sub(MAX_TAIL_BYTES);
    if overflow > 0 {
        buf.drain(..overflow);
        *truncated = true;
    }
    buf.extend_from_slice(incoming);
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SavedPeer {
    id: String,
    name: String,
    addr: String,
    token: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct SavedPeers {
    #[serde(default)]
    peers: Vec<SavedPeer>,
}

impl SavedPeer {
    fn public(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "addr": self.addr,
            "encryptedHint": looks_tailscale(&self.addr) || looks_loopback(&self.addr),
        })
    }
}

fn peers_path(data: &Path) -> PathBuf {
    data.join(PEERS_FILE)
}

fn peers_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn load_peers(data: &Path) -> Vec<SavedPeer> {
    let _guard = lock(peers_lock());
    load_peers_unlocked(data)
}

fn load_peers_unlocked(data: &Path) -> Vec<SavedPeer> {
    let Ok(Some(value)) = read_json(&peers_path(data)) else {
        return Vec::new();
    };
    serde_json::from_value::<SavedPeers>(value).map_or_default(|saved| saved.peers)
}

fn save_peers_unlocked(data: &Path, peers: &[SavedPeer]) -> io::Result<()> {
    let body = serde_json::to_string_pretty(&SavedPeers {
        peers: peers.to_vec(),
    })
    .map_err(io::Error::other)?;
    write_atomic(&peers_path(data), &body)
}

fn update_peers<T>(data: &Path, mutate: impl FnOnce(&mut Vec<SavedPeer>) -> Result<T, String>) -> Result<T, String> {
    let _guard = lock(peers_lock());
    let mut peers = load_peers_unlocked(data);
    let out = mutate(&mut peers)?;
    save_peers_unlocked(data, &peers).map_err(|error| format!("Could not save peers: {error}"))?;
    Ok(out)
}

pub(super) fn normalize_addr(raw: &str) -> Result<String, String> {
    let addr = trim(raw);
    if addr.is_empty()
        || addr.contains("://")
        || addr.contains('/')
        || addr.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err("Enter host:port only (for example 100.64.0.2:48195).".into());
    }
    if addr.starts_with('[') {
        let (host, port) = if let Some((h, port_str)) = addr.split_once("]:") {
            let port = port_str
                .parse::<u16>()
                .ok()
                .filter(|&port| port >= 1024)
                .ok_or_else(|| "Enter a valid port number (1024–65535).".to_owned())?;
            (h.strip_prefix('[').unwrap_or_default(), port)
        } else {
            let h = addr
                .strip_prefix('[')
                .and_then(|rest| rest.strip_suffix(']'))
                .ok_or_else(|| "Enter a valid IPv6 address such as [::1]:48195.".to_owned())?;
            (h, DEFAULT_PORT)
        };
        if host.parse::<std::net::Ipv6Addr>().is_err() {
            return Err("Enter a valid IPv6 address such as [::1]:48195.".into());
        }
        return Ok(format!("[{host}]:{port}"));
    }
    let colons = addr.chars().filter(|&ch| ch == ':').count();
    if colons == 0 {
        return Ok(format!("{addr}:{DEFAULT_PORT}"));
    }
    if colons == 1 {
        let port = addr
            .rsplit(':')
            .next()
            .and_then(|part| part.parse::<u16>().ok())
            .ok_or_else(|| "Enter a valid port number (1024–65535).".to_owned())?;
        if port < 1024 {
            return Err("Enter a valid port number (1024–65535).".into());
        }
        return Ok(addr.to_owned());
    }
    if addr.parse::<std::net::Ipv6Addr>().is_err() {
        return Err("Enter host:port only (for example 100.64.0.2:48195).".into());
    }
    Ok(format!("[{addr}]:{DEFAULT_PORT}"))
}

fn host_part(addr: &str) -> &str {
    if let Some(rest) = addr.strip_prefix('[') {
        return rest.split(']').next().unwrap_or(addr);
    }
    addr.rsplit_once(':').map_or(addr, |(host, _)| host)
}

fn looks_loopback(addr: &str) -> bool {
    let host = host_part(addr);
    host.eq_ignore_ascii_case("localhost")
        || host == "::1"
        || host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.is_loopback())
}

fn looks_tailscale(addr: &str) -> bool {
    let host = host_part(addr).trim_end_matches('.');
    if host.to_ascii_lowercase().ends_with(".ts.net") {
        return true;
    }
    host.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| {
        let octets = ip.octets();
        octets[0] == 100 && (64..=127).contains(&octets[1])
    })
}

fn valid_rel_path(raw: &str) -> Result<PathBuf, String> {
    if raw.contains('\0') {
        return Err("Path contains invalid characters.".into());
    }
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(PathBuf::new());
    }
    if trimmed.starts_with('/') {
        return Err("Path must be relative to the peer workspace folder.".into());
    }
    let bytes = trimmed.as_bytes();
    if bytes.first().is_some_and(u8::is_ascii_alphabetic) && bytes.get(1) == Some(&b':') {
        return Err("Drive paths are not allowed; use a relative path.".into());
    }
    let mut clean = PathBuf::new();
    for part in trimmed.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err("Path cannot escape the peer workspace folder (.. is blocked).".into());
        }
        clean.push(part);
    }
    Ok(clean)
}

fn ensure_root(root: &Path) -> Result<PathBuf, String> {
    create_dir(root).map_err(|error| format!("Could not prepare workspace folder: {error}"))?;
    fs::canonicalize(root).map_err(|error| format!("Could not resolve workspace folder: {error}"))
}

pub(super) fn resolve_sandboxed(root: &Path, rel: &str) -> Result<(PathBuf, PathBuf), String> {
    let canon_root = ensure_root(root)?;
    let clean_rel = valid_rel_path(rel)?;
    if clean_rel.as_os_str().is_empty() {
        return Ok((canon_root.clone(), canon_root));
    }
    let candidate = canon_root.join(&clean_rel);
    let mut probe = candidate.as_path();
    let mut missing = Vec::new();
    while !probe.exists() {
        if let Some(name) = probe.file_name() {
            missing.push(name.to_owned());
        }
        let Some(parent) = probe.parent() else {
            return Err("Path escaped the peer workspace folder.".into());
        };
        probe = parent;
    }
    let mut resolved =
        fs::canonicalize(probe).map_err(|error| format!("Could not resolve path: {error}"))?;
    if !resolved.starts_with(&canon_root) {
        return Err("Path escapes the peer workspace folder.".into());
    }
    for component in missing.into_iter().rev() {
        resolved.push(component);
    }
    if !resolved.starts_with(&canon_root) {
        return Err("Path escapes the peer workspace folder.".into());
    }
    Ok((canon_root, resolved))
}

fn has_traversal(path: &Path) -> bool {
    path.components()
        .any(|component| matches!(component, Component::ParentDir))
}

fn resolve_local_path(raw: &str, cwd: &str) -> Result<PathBuf, String> {
    let trimmed = trim(raw);
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Provide a valid local path.".into());
    }
    let path = PathBuf::from(trimmed);
    if path.is_absolute() {
        Ok(path)
    } else if !cwd.is_empty() {
        Ok(Path::new(cwd).join(path))
    } else {
        std::env::current_dir()
            .map(|dir| dir.join(path))
            .map_err(|error| error.to_string())
    }
}

fn rel_display(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn computer_name() -> String {
    static CACHED: OnceLock<String> = OnceLock::new();
    CACHED
        .get_or_init(|| {
            for key in ["BLACKSEAL_COMPUTER_NAME", "COMPUTERNAME", "HOSTNAME"] {
                if let Ok(value) = std::env::var(key) {
                    let clean = trim(&value);
                    if !clean.is_empty() {
                        return clean.to_owned();
                    }
                }
            }
            #[cfg(target_os = "macos")]
            {
                if let Ok(out) = Command::new("/usr/sbin/scutil")
                    .args(["--get", "ComputerName"])
                    .output()
                    && out.status.success()
                {
                    let clean = trim(&String::from_utf8_lossy(&out.stdout)).to_owned();
                    if !clean.is_empty() {
                        return clean;
                    }
                }
            }
            if let Ok(out) = Command::new("hostname").output()
                && out.status.success()
            {
                let clean = trim(&String::from_utf8_lossy(&out.stdout)).to_owned();
                if !clean.is_empty() {
                    return clean;
                }
            }
            "Computer".to_owned()
        })
        .clone()
}

fn find_unreal_binary() -> Option<String> {
    #[cfg(windows)]
    {
        let epic = Path::new(r"C:\Program Files\Epic Games");
        if let Ok(entries) = fs::read_dir(epic) {
            let mut dirs: Vec<PathBuf> = entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| name.starts_with("UE_"))
                })
                .collect();
            dirs.sort();
            dirs.reverse();
            for dir in dirs {
                for rel in [
                    r"Engine\Binaries\Win64\UnrealEditor-Cmd.exe",
                    r"Engine\Binaries\Win64\UnrealEditor.exe",
                ] {
                    let bin = dir.join(rel);
                    if bin.is_file() {
                        return Some(bin.to_string_lossy().into_owned());
                    }
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let epic = Path::new("/Users/Shared/Epic Games");
        if let Ok(entries) = fs::read_dir(epic) {
            let mut dirs: Vec<PathBuf> = entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| name.starts_with("UE_"))
                })
                .collect();
            dirs.sort();
            dirs.reverse();
            for dir in dirs {
                let bin = dir.join("Engine/Binaries/Mac/UnrealEditor-Cmd");
                if bin.is_file() {
                    return Some(bin.to_string_lossy().into_owned());
                }
            }
        }
    }
    None
}

fn find_blender_binary(env: &Environment) -> Option<String> {
    if let Some(found) = env.binary("blender") {
        return Some(found.to_string_lossy().into_owned());
    }
    #[cfg(target_os = "macos")]
    {
        let mac = Path::new("/Applications/Blender.app/Contents/MacOS/Blender");
        if mac.is_file() {
            return Some(mac.to_string_lossy().into_owned());
        }
    }
    #[cfg(windows)]
    {
        let base = Path::new(r"C:\Program Files\Blender Foundation");
        if let Ok(entries) = fs::read_dir(base) {
            let mut dirs: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
            dirs.sort();
            dirs.reverse();
            for dir in dirs {
                let bin = dir.join("blender.exe");
                if bin.is_file() {
                    return Some(bin.to_string_lossy().into_owned());
                }
            }
        }
    }
    None
}

fn detect_tools(env: &Environment) -> Value {
    static CACHED: OnceLock<Value> = OnceLock::new();
    CACHED
        .get_or_init(|| {
            let mut map = Map::new();
            if let Some(blender) = find_blender_binary(env) {
                map.insert("blender".into(), blender.into());
            }
            if let Some(unreal) = find_unreal_binary() {
                map.insert("unreal".into(), unreal.into());
            }
            for tool in ["ffmpeg", "python3", "python", "node", "cargo", "git"] {
                if let Some(found) = env.binary(tool) {
                    map.insert(tool.into(), found.to_string_lossy().into_owned().into());
                }
            }
            Value::Object(map)
        })
        .clone()
}

fn detect_gpu() -> String {
    static CACHED: OnceLock<String> = OnceLock::new();
    CACHED
        .get_or_init(|| {
            #[cfg(target_os = "macos")]
            {
                if std::env::consts::ARCH == "aarch64" {
                    return "Apple Silicon GPU".to_owned();
                }
                String::new()
            }
            #[cfg(windows)]
            {
                let mut cmd = Command::new("powershell");
                cmd.args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join ', '",
                ]);
                hide_window(&mut cmd);
                cmd.output()
                    .ok()
                    .filter(|out| out.status.success())
                    .map_or_default(|out| trim(&String::from_utf8_lossy(&out.stdout)).to_owned())
            }
            #[cfg(not(any(target_os = "macos", windows)))]
            {
                String::new()
            }
        })
        .clone()
}

struct JobRecord {
    id: String,
    label: String,
    from_peer: String,
    agent: String,
    cwd: String,
    display: String,
    state: String,
    exit_code: Option<i32>,
    started_at: i64,
    ended_at: Option<i64>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    stdout_truncated: bool,
    stderr_truncated: bool,
    cancel: Arc<AtomicBool>,
}

impl JobRecord {
    fn summary(&self, include_output: bool) -> Value {
        let ended = self.ended_at;
        let duration_ms = ended
            .unwrap_or_else(unix_ms)
            .saturating_sub(self.started_at);
        let mut obj = Map::new();
        obj.insert("id".into(), self.id.clone().into());
        obj.insert("label".into(), self.label.clone().into());
        obj.insert("fromPeer".into(), self.from_peer.clone().into());
        obj.insert("agent".into(), self.agent.clone().into());
        obj.insert("cwd".into(), self.cwd.clone().into());
        obj.insert("command".into(), self.display.clone().into());
        obj.insert("state".into(), self.state.clone().into());
        obj.insert("exitCode".into(), self.exit_code.into());
        obj.insert("startedAt".into(), self.started_at.into());
        obj.insert("endedAt".into(), ended.into());
        obj.insert("durationMs".into(), duration_ms.into());
        if include_output {
            obj.insert(
                "stdout".into(),
                String::from_utf8_lossy(&self.stdout).into_owned().into(),
            );
            obj.insert(
                "stderr".into(),
                String::from_utf8_lossy(&self.stderr).into_owned().into(),
            );
            obj.insert("stdoutTruncated".into(), self.stdout_truncated.into());
            obj.insert("stderrTruncated".into(), self.stderr_truncated.into());
        }
        Value::Object(obj)
    }
}

#[derive(Default)]
struct RunnerState {
    jobs: BTreeMap<String, Arc<Mutex<JobRecord>>>,
    order: VecDeque<String>,
    reserved: usize,
}

#[derive(Clone, Default)]
pub(super) struct PeerJobs {
    state: Arc<Mutex<RunnerState>>,
}

struct JobSlot {
    jobs: PeerJobs,
    held: bool,
}

impl Drop for JobSlot {
    fn drop(&mut self) {
        if self.held {
            let mut state = lock(&self.jobs.state);
            state.reserved = state.reserved.saturating_sub(1);
        }
    }
}

impl PeerJobs {
    fn reserve(&self, max_jobs: usize) -> Result<JobSlot, String> {
        let mut state = lock(&self.state);
        let running = state
            .jobs
            .values()
            .filter(|job| lock(job).state == "running")
            .count();
        if running + state.reserved >= max_jobs {
            return Err(format!(
                "This computer is already running {running} remote job{} (limit {max_jobs}). Wait or cancel one first.",
                if running == 1 { "" } else { "s" }
            ));
        }
        state.reserved += 1;
        Ok(JobSlot {
            jobs: self.clone(),
            held: true,
        })
    }

    fn commit(&self, mut slot: JobSlot, record: Arc<Mutex<JobRecord>>, id: String) {
        let mut state = lock(&self.state);
        if slot.held {
            state.reserved = state.reserved.saturating_sub(1);
            slot.held = false;
        }
        state.order.push_back(id.clone());
        state.jobs.insert(id, record);
        while state.order.len() > KEPT_JOBS {
            let victim = state
                .order
                .iter()
                .position(|candidate| {
                    state
                        .jobs
                        .get(candidate)
                        .is_some_and(|job| lock(job).state != "running")
                })
                .and_then(|idx| state.order.remove(idx));
            if let Some(victim) = victim {
                state.jobs.remove(&victim);
            } else {
                break;
            }
        }
    }

    pub(super) fn active_count(&self) -> usize {
        let state = lock(&self.state);
        state
            .jobs
            .values()
            .filter(|job| lock(job).state == "running")
            .count()
    }

    pub(super) fn list(&self) -> Vec<Value> {
        let state = lock(&self.state);
        state
            .order
            .iter()
            .rev()
            .filter_map(|id| state.jobs.get(id))
            .map(|job| lock(job).summary(false))
            .collect()
    }

    pub(super) fn get(&self, id: &str) -> Option<Value> {
        let state = lock(&self.state);
        let job = state.jobs.get(id)?;
        Some(lock(job).summary(true))
    }

    pub(super) fn cancel(&self, id: &str) -> Result<Value, String> {
        let job = {
            let state = lock(&self.state);
            state
                .jobs
                .get(id)
                .cloned()
                .ok_or_else(|| format!("No job found with id {id}."))?
        };
        let record = lock(&job);
        if record.state != "running" {
            return Ok(record.summary(true));
        }
        record.cancel.store(true, Ordering::Release);
        Ok(record.summary(false))
    }

    pub(super) fn stop_all(&self) -> usize {
        let running: Vec<Arc<Mutex<JobRecord>>> = {
            let state = lock(&self.state);
            state
                .jobs
                .values()
                .filter(|job| lock(job).state == "running")
                .cloned()
                .collect()
        };
        let mut stopped = 0;
        for job in running {
            let record = lock(&job);
            if record.state != "running" {
                continue;
            }
            record.cancel.store(true, Ordering::Release);
            stopped += 1;
        }
        stopped
    }
}

fn kill_tree(pid: u32) {
    #[cfg(unix)]
    {
        if let Ok(raw) = i32::try_from(pid)
            && let Some(group) = rustix::process::Pid::from_raw(raw)
        {
            let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
            let _ = rustix::process::kill_process(group, rustix::process::Signal::KILL);
        }
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/T", "/F", "/PID", &pid.to_string()]);
        hide_window(&mut cmd);
        let _ = cmd.output();
    }
}

#[derive(Clone)]
struct HostSnapshot {
    enabled: bool,
    approval: String,
    work_dir: PathBuf,
    max_jobs: usize,
    env: Arc<Environment>,
    jobs: PeerJobs,
}

fn host_snapshot(inbox: &Sender<Step>) -> Result<HostSnapshot, String> {
    let (tx, rx) = mpsc::channel();
    inbox
        .send(Box::new(move |desk| {
            let snap = HostSnapshot {
                enabled: desk.on("peerExecEnabled"),
                approval: desk.peer_approval().to_owned(),
                work_dir: desk.peer_work_dir(),
                max_jobs: desk.peer_max_jobs(),
                env: Arc::clone(&desk.env),
                jobs: desk.peers.clone(),
            };
            tx.send(snap).ok();
        }))
        .map_err(|_| "Service unavailable.".to_owned())?;
    rx.recv_timeout(Duration::from_secs(5))
        .map_err(|_| "Service timed out.".to_owned())
}

fn host_info_json(snap: &HostSnapshot) -> Value {
    json!({
        "name": computer_name(),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "cpus": thread::available_parallelism().map_or(1, std::num::NonZeroUsize::get),
        "gpu": detect_gpu(),
        "tools": detect_tools(&snap.env),
        "execEnabled": snap.enabled,
        "approval": snap.approval,
        "workDir": snap.work_dir.to_string_lossy(),
        "activeJobs": snap.jobs.active_count(),
        "maxJobs": snap.max_jobs,
    })
}

fn ensure_exec_allowed(snap: &HostSnapshot) -> Result<(), String> {
    if !snap.enabled {
        return Err(
            "Remote jobs are off on this computer. Turn on Allow Remote Jobs in Settings → General → Other Computers."
                .into(),
        );
    }
    Ok(())
}

fn approve_run(
    inbox: &Sender<Step>,
    snap: &HostSnapshot,
    from_peer: &str,
    agent: &str,
    cwd: &str,
    display: &str,
) -> Result<(), String> {
    if snap.approval == "auto" {
        return Ok(());
    }
    let (tx, rx) = mpsc::channel();
    let details = json!({
        "fromPeer": from_peer,
        "agent": agent,
        "cwd": if cwd.is_empty() { "." } else { cwd },
        "command": cut(display, 400),
    });
    inbox
        .send(Box::new(move |desk| {
            desk.ask(
                "peerApprove",
                &details,
                Box::new(move |_desk, outcome| {
                    let allowed = outcome.is_ok_and(|value| {
                        value == Value::Bool(true)
                            || value.as_str().is_some_and(|raw| raw == "true")
                    });
                    tx.send(if allowed {
                        Ok(())
                    } else {
                        Err("Job was denied on the remote computer. Open Blackseal there to approve, or set Approval to Auto.".to_owned())
                    })
                    .ok();
                }),
            );
        }))
        .map_err(|_| "Service unavailable.".to_owned())?;
    rx.recv_timeout(APPROVE_TIMEOUT)
        .map_err(|_| "Approval timed out on the remote computer.".to_owned())?
}

fn build_command(
    program: &str,
    args: &[String],
    command_str: &str,
    cwd: &Path,
    env: &Env,
    job_id: &str,
    work_root: &Path,
) -> Result<(Command, String), String> {
    let mut cmd = if !program.is_empty() {
        if program.contains('\0') {
            return Err("Program name contains invalid characters.".into());
        }
        if args.len() > MAX_ARGS {
            return Err(format!("Too many arguments (max {MAX_ARGS})."));
        }
        if args.iter().any(|arg| arg.contains('\0')) {
            return Err("Argument contains invalid characters.".into());
        }
        let mut command = Command::new(program);
        command.args(args);
        command
    } else if !trim(command_str).is_empty() {
        if command_str.contains('\0') {
            return Err("Command contains invalid characters.".into());
        }
        if command_str.len() > MAX_CMD_LEN {
            return Err(format!("Command is too long (max {MAX_CMD_LEN} bytes)."));
        }
        #[cfg(windows)]
        {
            let mut command = Command::new("powershell");
            command.args(["-NoProfile", "-NonInteractive", "-Command", command_str]);
            command
        }
        #[cfg(not(windows))]
        {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", command_str]);
            command
        }
    } else {
        return Err("Specify either program (+ args) or command.".into());
    };
    let mut cleaned = env.clone();
    for secret in SCRUBBED_ENV {
        cleaned.retain(|key, _| key.to_str().is_none_or(|k| !k.eq_ignore_ascii_case(secret)));
    }
    cmd.env_clear()
        .envs(cleaned)
        .env("BLACKSEAL_REMOTE_JOB", "1")
        .env("BLACKSEAL_JOB_ID", job_id)
        .env("BLACKSEAL_WORK_DIR", work_root)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    }
    #[cfg(windows)]
    {
        hide_window(&mut cmd);
    }
    let display = if program.is_empty() {
        command_str.to_owned()
    } else if args.is_empty() {
        program.to_owned()
    } else {
        format!("{program} {}", args.join(" "))
    };
    Ok((cmd, display))
}

fn pipe_reader(
    mut reader: impl Read + Send + 'static,
    job: Arc<Mutex<JobRecord>>,
    stderr: bool,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    let chunk = buf.get(..count).unwrap_or_default();
                    let mut guard = lock(&job);
                    let record = &mut *guard;
                    if stderr {
                        tail_append(&mut record.stderr, &mut record.stderr_truncated, chunk);
                    } else {
                        tail_append(&mut record.stdout, &mut record.stdout_truncated, chunk);
                    }
                }
            }
        }
    })
}

fn spawn_job_monitor(
    mut child: std::process::Child,
    pid: u32,
    cancel: Arc<AtomicBool>,
    waiter: Arc<Mutex<JobRecord>>,
    notify: Sender<Step>,
    timeout_secs: u64,
    readers: Vec<thread::JoinHandle<()>>,
) {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    thread::spawn(move || {
        let mut timed_out = false;
        let exit_status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) => {
                    if cancel.load(Ordering::Acquire) {
                        kill_tree(pid);
                        break child.wait().ok();
                    }
                    if Instant::now() >= deadline {
                        timed_out = true;
                        kill_tree(pid);
                        break child.wait().ok();
                    }
                    thread::sleep(Duration::from_millis(50));
                }
                Err(_) => break None,
            }
        };
        for handle in readers {
            let _ = handle.join();
        }
        let mut state = lock(&waiter);
        state.ended_at = Some(unix_ms());
        state.exit_code = exit_status.and_then(|status| status.code());
        state.state = if cancel.load(Ordering::Relaxed) {
            "canceled".into()
        } else if timed_out {
            "timed_out".into()
        } else if exit_status.is_some_and(|status| status.success()) {
            "succeeded".into()
        } else {
            "failed".into()
        };
        drop(state);
        notify.send(Box::new(Desk::sync)).ok();
    });
}

fn fallback_text<'a>(raw: &'a str, default: &'a str) -> String {
    let cleaned = trim(raw);
    if cleaned.is_empty() { default } else { cleaned }.to_owned()
}

fn start_job(
    snap: &HostSnapshot,
    inbox: &Sender<Step>,
    req: &Value,
) -> Result<Value, String> {
    ensure_exec_allowed(snap)?;
    let slot = snap.jobs.reserve(snap.max_jobs)?;
    let rel_cwd = text(req, "cwd");
    let (canon_root, work_cwd) = resolve_sandboxed(&snap.work_dir, rel_cwd)?;
    if !work_cwd.is_dir() {
        create_dir(&work_cwd).map_err(|error| format!("Could not create cwd: {error}"))?;
    }
    let program = trim(text(req, "program")).to_owned();
    let args: Vec<String> = match req.get("args") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| "Every item in args must be a string.".to_owned())
            })
            .collect::<Result<Vec<_>, _>>()?,
        Some(_) => return Err("args must be an array of strings.".into()),
    };
    let timeout_secs = req
        .get("timeout")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_JOB_TIMEOUT)
        .clamp(1, MAX_JOB_TIMEOUT);
    let from_peer = fallback_text(text(req, "fromPeer"), "Paired computer");
    let agent = fallback_text(text(req, "agent"), "Agent");
    let label = fallback_text(text(req, "label"), "Remote job");
    let id = format!("job-{}", &uuid()[..8]);
    let (mut cmd, display) = build_command(
        &program,
        &args,
        text(req, "command"),
        &work_cwd,
        &snap.env.cli(),
        &id,
        &canon_root,
    )?;
    approve_run(inbox, snap, &from_peer, &agent, rel_cwd, &display)?;
    if snap.approval != "auto" {
        let fresh = host_snapshot(inbox)?;
        ensure_exec_allowed(&fresh)?;
    }
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("Could not start command: {error}"))?;
    let pid = child.id();
    let cancel = Arc::new(AtomicBool::new(false));
    let record = Arc::new(Mutex::new(JobRecord {
        id: id.clone(),
        label,
        from_peer,
        agent,
        cwd: rel_display(&canon_root, &work_cwd),
        display: cut(&display, 240).to_owned(),
        state: "running".into(),
        exit_code: None,
        started_at: unix_ms(),
        ended_at: None,
        stdout: Vec::new(),
        stderr: Vec::new(),
        stdout_truncated: false,
        stderr_truncated: false,
        cancel: Arc::clone(&cancel),
    }));
    let mut readers = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        readers.push(pipe_reader(stdout, Arc::clone(&record), false));
    }
    if let Some(stderr) = child.stderr.take() {
        readers.push(pipe_reader(stderr, Arc::clone(&record), true));
    }
    snap.jobs.commit(slot, Arc::clone(&record), id);
    let summary = lock(&record).summary(false);
    spawn_job_monitor(child, pid, cancel, record, inbox.clone(), timeout_secs, readers);
    inbox.send(Box::new(Desk::sync)).ok();
    Ok(summary)
}

fn handle_ls(snap: &HostSnapshot, req: &Value) -> Result<Value, String> {
    ensure_exec_allowed(snap)?;
    let (root, target) = resolve_sandboxed(&snap.work_dir, text(req, "path"))?;
    if !target.exists() {
        return Err("Folder does not exist in the peer workspace.".into());
    }
    if target.is_file() {
        let meta = fs::metadata(&target).map_err(|error| error.to_string())?;
        return Ok(json!({
            "path": rel_display(&root, &target),
            "entries": [{
                "name": target.file_name().and_then(|n| n.to_str()).unwrap_or_default(),
                "kind": "file",
                "size": meta.len(),
            }]
        }));
    }
    let mut entries = Vec::new();
    let dir = fs::read_dir(&target).map_err(|error| error.to_string())?;
    for item in dir.flatten() {
        let meta = item.metadata().ok();
        let kind = if meta.as_ref().is_some_and(fs::Metadata::is_dir) {
            "dir"
        } else {
            "file"
        };
        entries.push(json!({
            "name": item.file_name().to_string_lossy(),
            "kind": kind,
            "size": meta.map_or(0, |m| m.len()),
        }));
    }
    entries.sort_by(|a, b| {
        let da = text(a, "kind") == "dir";
        let db = text(b, "kind") == "dir";
        db.cmp(&da)
            .then_with(|| text(a, "name").to_ascii_lowercase().cmp(&text(b, "name").to_ascii_lowercase()))
    });
    let truncated = entries.len() > MAX_LS_ENTRIES;
    if truncated {
        entries.truncate(MAX_LS_ENTRIES);
    }
    Ok(json!({
        "path": rel_display(&root, &target),
        "entries": entries,
        "truncated": truncated,
    }))
}

fn handle_mkdir(snap: &HostSnapshot, req: &Value) -> Result<Value, String> {
    ensure_exec_allowed(snap)?;
    let (root, target) = resolve_sandboxed(&snap.work_dir, text(req, "path"))?;
    create_dir(&target).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true, "path": rel_display(&root, &target) }))
}

fn handle_rm(snap: &HostSnapshot, req: &Value) -> Result<Value, String> {
    ensure_exec_allowed(snap)?;
    let canon_root = ensure_root(&snap.work_dir)?;
    let clean_rel = valid_rel_path(text(req, "path"))?;
    if clean_rel.as_os_str().is_empty() {
        return Err("Cannot delete the workspace root folder itself.".into());
    }
    let Some(leaf) = clean_rel.file_name() else {
        return Err("Cannot delete the workspace root folder itself.".into());
    };
    let parent_rel = clean_rel
        .parent()
        .map_or_else(String::new, |p| p.to_string_lossy().replace('\\', "/"));
    let (_, canon_parent) = resolve_sandboxed(&canon_root, &parent_rel)?;
    let target = canon_parent.join(leaf);
    if target == canon_root {
        return Err("Cannot delete the workspace root folder itself.".into());
    }
    let Ok(meta) = fs::symlink_metadata(&target) else {
        return Ok(json!({ "ok": true, "removed": false }));
    };
    if meta.file_type().is_symlink() {
        if fs::remove_file(&target).is_err() {
            fs::remove_dir(&target).map_err(|error| error.to_string())?;
        }
    } else if meta.is_dir() {
        fs::remove_dir_all(&target).map_err(|error| error.to_string())?;
    } else {
        fs::remove_file(&target).map_err(|error| error.to_string())?;
    }
    Ok(json!({ "ok": true, "removed": true, "path": rel_display(&canon_root, &target) }))
}

struct FrameReader {
    frames: Frames,
    chunk: Vec<u8>,
    queued: VecDeque<Value>,
}

impl FrameReader {
    fn new() -> Self {
        Self {
            frames: Frames::new(MAX_FRAME),
            chunk: vec![0u8; 64 * 1024],
            queued: VecDeque::new(),
        }
    }

    fn next(&mut self, stream: &mut TcpStream) -> Result<Value, String> {
        loop {
            if let Some(value) = self.queued.pop_front() {
                return Ok(value);
            }
            let count = stream.read(&mut self.chunk).map_err(|error| error.to_string())?;
            if count == 0 {
                return Err("Connection closed unexpectedly.".into());
            }
            let queued = &mut self.queued;
            let open = self.frames.push(self.chunk.get(..count).unwrap_or_default(), |line| {
                if let Ok(value) = serde_json::from_str::<Value>(line) {
                    queued.push_back(value);
                    true
                } else {
                    false
                }
            });
            if !open {
                return Err("Invalid frame received.".into());
            }
        }
    }
}

fn handle_put(
    stream: &mut TcpStream,
    snap: &HostSnapshot,
    req: &Value,
) -> Result<(), String> {
    ensure_exec_allowed(snap)?;
    let raw_path = text(req, "path");
    if raw_path.is_empty() {
        return Err("Missing destination path.".into());
    }
    let size = req
        .get("size")
        .and_then(Value::as_u64)
        .ok_or_else(|| "Missing file size.".to_owned())?;
    if size > MAX_TRANSFER_BYTES {
        return Err(format!(
            "File exceeds the {} MB peer transfer limit.",
            MAX_TRANSFER_BYTES / (1024 * 1024)
        ));
    }
    let expected_sha = text(req, "sha256").to_ascii_lowercase();
    let (root, target) = resolve_sandboxed(&snap.work_dir, raw_path)?;
    if target == root {
        return Err("Destination must be a file path inside the workspace.".into());
    }
    if target.is_dir() {
        return Err("Destination is a directory; provide a file path.".into());
    }
    let Some(parent) = target.parent() else {
        return Err("Invalid destination path.".into());
    };
    create_dir(parent).map_err(|error| error.to_string())?;
    let temp = parent.join(format!(".bs-tmp-{}-{}", std::process::id(), &uuid()[..8]));
    let mut out = File::create(&temp).map_err(|error| error.to_string())?;
    if !send(stream, &json!({ "ok": true, "ready": true })) {
        drop(out);
        fs::remove_file(&temp).ok();
        return Err("Client disconnected.".into());
    }
    let mut reader = FrameReader::new();
    let mut hasher = Sha256::new();
    let mut written = 0u64;
    let transfer = (|| -> Result<String, String> {
        while written < size {
            let msg = reader.next(stream)?;
            if msg.get("cancel").is_some() {
                return Err("Upload canceled.".into());
            }
            let encoded = text(&msg, "chunk");
            if encoded.is_empty() {
                return Err("Empty upload chunk.".into());
            }
            let bytes = STANDARD
                .decode(encoded)
                .map_err(|error| format!("Invalid base64 chunk: {error}"))?;
            written = written.saturating_add(u64::try_from(bytes.len()).unwrap_or(u64::MAX));
            if written > size {
                return Err("Uploaded bytes exceeded declared size.".into());
            }
            hasher.update(&bytes);
            out.write_all(&bytes).map_err(|error| error.to_string())?;
        }
        out.flush().map_err(|error| error.to_string())?;
        drop(out);
        let actual_sha = hex_digest(&hasher.finalize());
        if !expected_sha.is_empty() && actual_sha != expected_sha {
            return Err("File integrity check failed (SHA-256 mismatch).".into());
        }
        fs::rename(&temp, &target).map_err(|error| error.to_string())?;
        Ok(actual_sha)
    })();
    match transfer {
        Ok(sha) => {
            send(
                stream,
                &json!({
                    "ok": true,
                    "done": true,
                    "path": rel_display(&root, &target),
                    "bytes": written,
                    "sha256": sha,
                }),
            );
            Ok(())
        }
        Err(error) => {
            fs::remove_file(&temp).ok();
            Err(error)
        }
    }
}

fn handle_get(
    stream: &mut TcpStream,
    snap: &HostSnapshot,
    req: &Value,
) -> Result<(), String> {
    ensure_exec_allowed(snap)?;
    let (root, target) = resolve_sandboxed(&snap.work_dir, text(req, "path"))?;
    if !target.is_file() {
        return Err("File not found in peer workspace.".into());
    }
    let meta_size = fs::metadata(&target).map_err(|error| error.to_string())?.len();
    if meta_size > MAX_TRANSFER_BYTES {
        return Err(format!(
            "File exceeds the {} MB peer transfer limit.",
            MAX_TRANSFER_BYTES / (1024 * 1024)
        ));
    }
    let (size, sha) = sha256_file(&target).map_err(|error| error.to_string())?;
    if size > MAX_TRANSFER_BYTES {
        return Err(format!(
            "File exceeds the {} MB peer transfer limit.",
            MAX_TRANSFER_BYTES / (1024 * 1024)
        ));
    }
    if !send(
        stream,
        &json!({
            "ok": true,
            "path": rel_display(&root, &target),
            "size": size,
            "sha256": sha,
        }),
    ) {
        return Err("Client disconnected.".into());
    }
    let mut file = File::open(&target).map_err(|error| error.to_string())?;
    let mut buf = vec![0u8; CHUNK_BYTES];
    loop {
        let count = file.read(&mut buf).map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        let encoded = STANDARD.encode(buf.get(..count).unwrap_or_default());
        if !send(stream, &json!({ "chunk": encoded })) {
            return Err("Client disconnected.".into());
        }
    }
    send(
        stream,
        &json!({ "ok": true, "done": true, "bytes": size, "sha256": sha }),
    );
    Ok(())
}

pub(super) fn serve(stream: &mut TcpStream, inbox: &Sender<Step>, req: &Value) {
    stream.set_read_timeout(Some(RPC_TIMEOUT)).ok();
    stream.set_write_timeout(Some(RPC_TIMEOUT)).ok();
    let token = text(req, "token");
    if !remote::check_token(inbox, token) {
        send(stream, &json!({ "ok": false, "error": "Invalid remote daemon token." }));
        return;
    }
    let snap = match host_snapshot(inbox) {
        Ok(snap) => snap,
        Err(error) => {
            send(stream, &json!({ "ok": false, "error": error }));
            return;
        }
    };
    let op = text(req, "op");
    match op {
        "put" => {
            if let Err(error) = handle_put(stream, &snap, req) {
                send(stream, &json!({ "ok": false, "error": error }));
            }
        }
        "get" => {
            if let Err(error) = handle_get(stream, &snap, req) {
                send(stream, &json!({ "ok": false, "error": error }));
            }
        }
        _ => {
            let result = match op {
                "info" => Ok(host_info_json(&snap)),
                "ls" => handle_ls(&snap, req),
                "mkdir" => handle_mkdir(&snap, req),
                "rm" => handle_rm(&snap, req),
                "run" => start_job(&snap, inbox, req),
                "status" => {
                    ensure_exec_allowed(&snap).and_then(|()| {
                        let id = text(req, "jobId");
                        snap.jobs
                            .get(id)
                            .ok_or_else(|| format!("No job found with id {id}."))
                    })
                }
                "jobs" => ensure_exec_allowed(&snap).map(|()| json!({ "jobs": snap.jobs.list() })),
                "cancel" => ensure_exec_allowed(&snap).and_then(|()| {
                    snap.jobs.cancel(text(req, "jobId"))
                }),
                other => Err(format!("Unknown peer operation: {other}")),
            };
            match result {
                Ok(value) => {
                    send(stream, &json!({ "ok": true, "result": value }));
                }
                Err(error) => {
                    send(stream, &json!({ "ok": false, "error": error }));
                }
            }
        }
    }
}

fn connect_peer(addr: &str) -> Result<TcpStream, String> {
    let normalized = normalize_addr(addr)?;
    let addrs: Vec<_> = normalized
        .to_socket_addrs()
        .map_err(|error| format!("Could not resolve {normalized}: {error}"))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("No address found for {normalized}."));
    }
    let mut last_error = String::new();
    for sock in addrs {
        match TcpStream::connect_timeout(&sock, CONNECT_TIMEOUT) {
            Ok(stream) => {
                stream.set_nonblocking(false).ok();
                stream.set_nodelay(true).ok();
                stream.set_read_timeout(Some(RPC_TIMEOUT)).ok();
                stream.set_write_timeout(Some(RPC_TIMEOUT)).ok();
                return Ok(stream);
            }
            Err(error) => {
                last_error = error.to_string();
            }
        }
    }
    Err(format!("Could not reach {normalized}: {last_error}"))
}

fn peer_rpc(peer: &SavedPeer, op: &str, mut body: Value, timeout: Duration) -> Result<Value, String> {
    let mut stream = connect_peer(&peer.addr)?;
    stream.set_read_timeout(Some(timeout)).ok();
    stream.set_write_timeout(Some(timeout)).ok();
    if let Some(map) = body.as_object_mut() {
        map.insert("token".into(), peer.token.clone().into());
        map.insert("op".into(), op.into());
    }
    if !send(&mut stream, &json!({ "peer": body })) {
        return Err("Connection closed while sending request.".into());
    }
    let mut reader = FrameReader::new();
    let reply = reader.next(&mut stream)?;
    stream.shutdown(Shutdown::Both).ok();
    if reply.get("ok") == Some(&Value::Bool(true)) {
        Ok(reply.get("result").cloned().unwrap_or(Value::Null))
    } else {
        Err(text(&reply, "error").to_owned())
    }
}

fn peer_put_file(
    peer: &SavedPeer,
    local: &Path,
    remote_rel: &str,
    home: &str,
    secret_folders: &[&str],
) -> Result<Value, String> {
    let canon = fs::canonicalize(local).map_err(|error| format!("Local file error: {error}"))?;
    if files::is_secret(&canon.to_string_lossy(), home, secret_folders) {
        return Err(format!("Refused to send secret file: {}", canon.display()));
    }
    let meta_size = fs::metadata(&canon).map_err(|error| error.to_string())?.len();
    if meta_size > MAX_TRANSFER_BYTES {
        return Err(format!(
            "File exceeds the {} MB peer transfer limit.",
            MAX_TRANSFER_BYTES / (1024 * 1024)
        ));
    }
    let (size, sha) = sha256_file(&canon).map_err(|error| error.to_string())?;
    if size > MAX_TRANSFER_BYTES {
        return Err(format!(
            "File exceeds the {} MB peer transfer limit.",
            MAX_TRANSFER_BYTES / (1024 * 1024)
        ));
    }
    let mut stream = connect_peer(&peer.addr)?;
    if !send(
        &mut stream,
        &json!({
            "peer": {
                "token": peer.token,
                "op": "put",
                "path": remote_rel,
                "size": size,
                "sha256": sha,
            }
        }),
    ) {
        return Err("Connection closed while starting upload.".into());
    }
    let mut reader = FrameReader::new();
    let ready = reader.next(&mut stream)?;
    if ready.get("ok") != Some(&Value::Bool(true)) {
        return Err(text(&ready, "error").to_owned());
    }
    let mut file = File::open(&canon).map_err(|error| error.to_string())?;
    let mut buf = vec![0u8; CHUNK_BYTES];
    loop {
        let count = file.read(&mut buf).map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        let encoded = STANDARD.encode(buf.get(..count).unwrap_or_default());
        if !send(&mut stream, &json!({ "chunk": encoded })) {
            return Err("Connection closed during upload.".into());
        }
    }
    let done = reader.next(&mut stream)?;
    stream.shutdown(Shutdown::Both).ok();
    if done.get("ok") == Some(&Value::Bool(true)) {
        Ok(done)
    } else {
        Err(text(&done, "error").to_owned())
    }
}

fn push_dir(
    peer: &SavedPeer,
    local_dir: &Path,
    remote_base: &str,
    home: &str,
    secret_folders: &[&str],
) -> Result<Value, String> {
    let root = fs::canonicalize(local_dir).map_err(|error| error.to_string())?;
    let mut stack = vec![root.clone()];
    let mut count = 0usize;
    let mut total_bytes = 0u64;
    let mut skipped_secrets = Vec::new();
    let base_clean = valid_rel_path(remote_base)?;
    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir).map_err(|error| error.to_string())?;
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == ".git"
                || name == "node_modules"
                || name == ".DS_Store"
                || name.starts_with(".bs-tmp-")
                || name.starts_with(".bs-get-")
            {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            if count >= MAX_DIR_FILES {
                return Err(format!("Directory exceeds {MAX_DIR_FILES} files; send a zip archive instead."));
            }
            let rel = path
                .strip_prefix(&root)
                .map_err(|error| error.to_string())?;
            if files::is_secret(&path.to_string_lossy(), home, secret_folders) {
                skipped_secrets.push(rel.to_string_lossy().replace('\\', "/"));
                continue;
            }
            let remote_path = base_clean
                .join(rel)
                .to_string_lossy()
                .replace('\\', "/");
            let uploaded = peer_put_file(peer, &path, &remote_path, home, secret_folders)?;
            count += 1;
            total_bytes = total_bytes.saturating_add(uploaded.get("bytes").and_then(Value::as_u64).unwrap_or(0));
        }
    }
    Ok(json!({
        "ok": true,
        "files": count,
        "bytes": total_bytes,
        "skippedSecrets": skipped_secrets,
        "path": base_clean.to_string_lossy().replace('\\', "/"),
    }))
}

fn peer_get_file(
    peer: &SavedPeer,
    remote_rel: &str,
    local_dest: &Path,
    home: &str,
    secret_folders: &[&str],
) -> Result<Value, String> {
    if local_dest.is_dir() {
        return Err("Destination is a directory; provide a file path.".into());
    }
    if let Some(parent) = local_dest.parent()
        && !parent.as_os_str().is_empty()
    {
        create_dir(parent).map_err(|error| error.to_string())?;
    }
    let parent = local_dest.parent().unwrap_or_else(|| Path::new("."));
    let canon_parent = fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
    let file_name = local_dest
        .file_name()
        .ok_or_else(|| "Destination must be a file path.".to_owned())?;
    let checked_dest = canon_parent.join(file_name);
    if files::is_secret(&checked_dest.to_string_lossy(), home, secret_folders) {
        return Err(format!("Refused to overwrite secret path: {}", checked_dest.display()));
    }
    let mut stream = connect_peer(&peer.addr)?;
    send(
        &mut stream,
        &json!({
            "peer": {
                "token": peer.token,
                "op": "get",
                "path": remote_rel,
            }
        }),
    );
    let mut reader = FrameReader::new();
    let head = reader.next(&mut stream)?;
    if head.get("ok") != Some(&Value::Bool(true)) {
        return Err(text(&head, "error").to_owned());
    }
    let size = head.get("size").and_then(Value::as_u64).unwrap_or(0);
    let expected_sha = text(&head, "sha256").to_ascii_lowercase();
    let temp = canon_parent.join(format!(".bs-get-{}-{}", std::process::id(), &uuid()[..8]));
    let mut out = File::create(&temp).map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    let mut got = 0u64;
    let res = (|| -> Result<String, String> {
        while got < size {
            let msg = reader.next(&mut stream)?;
            let encoded = text(&msg, "chunk");
            if encoded.is_empty() {
                return Err(text(&msg, "error").to_owned());
            }
            let bytes = STANDARD
                .decode(encoded)
                .map_err(|error| format!("Invalid base64 chunk: {error}"))?;
            got = got.saturating_add(u64::try_from(bytes.len()).unwrap_or(u64::MAX));
            if got > size {
                return Err("Received more bytes than declared.".into());
            }
            hasher.update(&bytes);
            out.write_all(&bytes).map_err(|error| error.to_string())?;
        }
        out.flush().map_err(|error| error.to_string())?;
        drop(out);
        let done = reader.next(&mut stream)?;
        if done.get("ok") != Some(&Value::Bool(true)) {
            return Err("Transfer did not complete cleanly.".into());
        }
        let actual_sha = hex_digest(&hasher.finalize());
        if !expected_sha.is_empty() && actual_sha != expected_sha {
            return Err("Downloaded file failed SHA-256 integrity check.".into());
        }
        fs::rename(&temp, local_dest).map_err(|error| error.to_string())?;
        Ok(actual_sha)
    })();
    stream.shutdown(Shutdown::Both).ok();
    match res {
        Ok(sha) => Ok(json!({
            "ok": true,
            "localPath": local_dest.to_string_lossy(),
            "remotePath": remote_rel,
            "bytes": got,
            "sha256": sha,
        })),
        Err(error) => {
            fs::remove_file(&temp).ok();
            Err(error)
        }
    }
}

fn format_job_result(peer_name: &str, result: &Value) -> String {
    let id = text(result, "id");
    let state = text(result, "state");
    let code = result.get("exitCode").and_then(Value::as_i64);
    let duration_ms = result.get("durationMs").and_then(Value::as_u64).unwrap_or(0);
    let stdout = trim(text(result, "stdout"));
    let stderr = trim(text(result, "stderr"));
    let mut lines = vec![format!(
        "Remote job {id} on {peer_name} finished: {state}{} ({}.{}s).",
        code.map_or_else(String::new, |c| format!(" (exit {c})")),
        duration_ms / 1000,
        (duration_ms % 1000) / 100
    )];
    let cmd = text(result, "command");
    if !cmd.is_empty() {
        lines.push(format!("Command: {cmd}"));
    }
    if !stdout.is_empty() {
        lines.push(format!("stdout:\n{}", cut(stdout, 4_000)));
    }
    if !stderr.is_empty() {
        lines.push(format!("stderr:\n{}", cut(stderr, 2_000)));
    }
    lines.join("\n\n")
}

fn spawn_job_watcher(
    inbox: Sender<Step>,
    peer: SavedPeer,
    job_id: String,
    agent_id: String,
    origin_chat: Option<String>,
    label: String,
) {
    thread::spawn(move || {
        let mut delay = WATCH_MIN_POLL;
        let mut failures = 0u32;
        let final_body = loop {
            thread::sleep(delay);
            delay = (delay + Duration::from_secs(1)).min(WATCH_MAX_POLL);
            match peer_rpc(&peer, "status", json!({ "jobId": job_id }), RPC_TIMEOUT) {
                Ok(result) => {
                    failures = 0;
                    if text(&result, "state") != "running" {
                        break format_job_result(&peer.name, &result);
                    }
                }
                Err(error) => {
                    failures += 1;
                    if failures >= MAX_WATCH_RETRIES {
                        break format!(
                            "Lost contact with {} while watching job {job_id}: {error}. Check status with computer action=\"status\".",
                            peer.name
                        );
                    }
                }
            }
        };
        inbox
            .send(Box::new(move |desk| {
                let Some(pane) = desk.found(&agent_id) else {
                    return;
                };
                let to_name = text(pane, "name").to_owned();
                let mut letter = json!({
                    "id": uuid(),
                    "kind": "result",
                    "from": format!("Computer ({})", peer.name),
                    "fromId": "",
                    "to": to_name,
                    "toName": to_name,
                    "toId": agent_id,
                    "auto": true,
                    "title": format!("{}: {label}", peer.name),
                    "body": final_body,
                    "at": desk.now,
                    "read": false,
                    "files": [],
                });
                if let Some(chat) = origin_chat
                    && let Some(map) = letter.as_object_mut()
                {
                    map.insert("chat".into(), chat.into());
                }
                desk.store.mail.insert(0, letter.clone());
                let _ = desk.wake(&letter);
                desk.save();
                desk.sync();
            }))
            .ok();
    });
}

fn find_peer(data: &Path, wanted: &str) -> Result<SavedPeer, String> {
    let peers = load_peers(data);
    if peers.is_empty() {
        return Err(
            "No paired computers yet. Add one in Settings → General → Other Computers.".into(),
        );
    }
    let query = trim(wanted);
    if query.is_empty() {
        if let Some(only) = peers.first().filter(|_| peers.len() == 1) {
            return Ok(only.clone());
        }
        let names: Vec<&str> = peers.iter().map(|peer| peer.name.as_str()).collect();
        return Err(format!(
            "Specify which computer to use (peer): {}.",
            names.join(", ")
        ));
    }
    peers
        .into_iter()
        .find(|peer| peer.id == query || peer.name.eq_ignore_ascii_case(query))
        .ok_or_else(|| format!("No paired computer named \"{query}\". Call computer list first."))
}

fn run_remote_job(
    peer: &SavedPeer,
    inbox: Sender<Step>,
    my_name: &str,
    agent_id: String,
    origin_chat: Option<String>,
    agent_name: &str,
    args: &Value,
) -> Outcome {
    let background = args.get("background") == Some(&Value::Bool(true));
    let wait_secs = if background {
        0
    } else {
        args.get("wait_seconds")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_WAIT_SECS)
            .min(MAX_WAIT_SECS)
    };
    let raw_label = trim(text(args, "label"));
    let prog = trim(text(args, "program"));
    let label = if !raw_label.is_empty() {
        raw_label.to_owned()
    } else if prog.is_empty() {
        cut(trim(text(args, "command")), 48).to_owned()
    } else {
        prog.to_owned()
    };
    let payload = json!({
        "program": text(args, "program"),
        "args": args.get("args").cloned().unwrap_or_else(|| json!([])),
        "command": text(args, "command"),
        "cwd": text(args, "cwd"),
        "timeout": args.get("timeout").cloned().unwrap_or_else(|| json!(DEFAULT_JOB_TIMEOUT)),
        "label": label,
        "fromPeer": my_name,
        "agent": agent_name,
    });
    let call_started = Instant::now();
    let started = peer_rpc(peer, "run", payload, RUN_RPC_TIMEOUT)?;
    let job_id = text(&started, "id").to_owned();
    let total_deadline = call_started + TOTAL_WAIT_BUDGET;
    let wait_deadline = (Instant::now() + Duration::from_secs(wait_secs)).min(total_deadline);
    if wait_secs > 0 {
        let mut poll = Duration::from_millis(500);
        while Instant::now() < wait_deadline {
            thread::sleep(poll);
            poll = (poll + Duration::from_millis(500)).min(Duration::from_secs(2));
            let poll_timeout = total_deadline
                .saturating_duration_since(Instant::now())
                .clamp(Duration::from_secs(1), RPC_TIMEOUT);
            if let Ok(status) = peer_rpc(peer, "status", json!({ "jobId": job_id }), poll_timeout)
                && text(&status, "state") != "running"
            {
                return Ok(status);
            }
        }
    }
    spawn_job_watcher(inbox, peer.clone(), job_id.clone(), agent_id, origin_chat, label);
    Ok(json!({
        "id": job_id,
        "peer": peer.name,
        "state": "running",
        "autoWake": true,
        "message": format!(
            "Running on {}. You will be woken automatically with the result when it finishes — end your turn if you have nothing else to do.",
            peer.name
        ),
    }))
}

struct DispatchContext<'a> {
    home: &'a str,
    data_dir: &'a str,
    cwd: &'a str,
    my_name: &'a str,
    agent_name: &'a str,
    origin_chat: Option<String>,
    inbox: Sender<Step>,
}

fn dispatch_computer_action(
    peer: &SavedPeer,
    action: &str,
    args: &Value,
    agent_id: String,
    ctx: DispatchContext<'_>,
) -> Outcome {
    let secret_folders = [ctx.data_dir];
    match action {
        "info" => peer_rpc(peer, "info", json!({}), CONNECT_TIMEOUT).map_err(Fault::from),
        "ls" => peer_rpc(peer, "ls", json!({ "path": text(args, "path") }), RPC_TIMEOUT).map_err(Fault::from),
        "mkdir" => peer_rpc(peer, "mkdir", json!({ "path": text(args, "path") }), RPC_TIMEOUT).map_err(Fault::from),
        "rm" => peer_rpc(peer, "rm", json!({ "path": text(args, "path") }), RPC_TIMEOUT).map_err(Fault::from),
        "jobs" => peer_rpc(peer, "jobs", json!({}), RPC_TIMEOUT).map_err(Fault::from),
        "status" => peer_rpc(peer, "status", json!({ "jobId": text(args, "job_id") }), RPC_TIMEOUT).map_err(Fault::from),
        "cancel" => peer_rpc(peer, "cancel", json!({ "jobId": text(args, "job_id") }), RPC_TIMEOUT).map_err(Fault::from),
        "push" => {
            let from = text(args, "from");
            let to = text(args, "to");
            if from.is_empty() || to.is_empty() {
                return fail("Provide both 'from' (local path) and 'to' (remote relative path).");
            }
            let local = resolve_local_path(from, ctx.cwd)?;
            if !local.exists() {
                return fail(format!("Local path does not exist: {}", local.display()));
            }
            if local.is_dir() {
                push_dir(peer, &local, to, ctx.home, &secret_folders).map_err(Fault::from)
            } else {
                peer_put_file(peer, &local, to, ctx.home, &secret_folders).map_err(Fault::from)
            }
        }
        "pull" => {
            let from = text(args, "from");
            let to = text(args, "to");
            if from.is_empty() || to.is_empty() {
                return fail("Provide both 'from' (remote relative path) and 'to' (local path).");
            }
            let local = resolve_local_path(to, ctx.cwd)?;
            peer_get_file(peer, from, &local, ctx.home, &secret_folders).map_err(Fault::from)
        }
        "run" => run_remote_job(
            peer,
            ctx.inbox,
            ctx.my_name,
            agent_id,
            ctx.origin_chat,
            ctx.agent_name,
            args,
        ),
        other => fail(format!("Unknown computer action: {other}")),
    }
}

impl Desk {
    pub(super) fn peer_work_dir(&self) -> PathBuf {
        let saved = self.setting("peerWorkDir");
        if !saved.is_empty() {
            return PathBuf::from(saved);
        }
        self.data.join(DEFAULT_WORK_FOLDER)
    }

    pub(super) fn peer_approval(&self) -> &'static str {
        if self.setting("peerApproval") == "auto" {
            "auto"
        } else {
            "ask"
        }
    }

    pub(super) fn peer_max_jobs(&self) -> usize {
        self.store
            .state
            .get("peerMaxJobs")
            .and_then(Value::as_u64)
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(DEFAULT_MAX_JOBS)
            .clamp(1, MAX_JOBS_CAP)
    }

    pub(super) fn peer_settings_json(&self) -> Value {
        let peers: Vec<Value> = load_peers(&self.data).iter().map(SavedPeer::public).collect();
        json!({
            "execEnabled": self.on("peerExecEnabled"),
            "approval": self.peer_approval(),
            "workDir": self.peer_work_dir().to_string_lossy(),
            "maxJobs": self.peer_max_jobs(),
            "activeJobs": self.peers.active_count(),
            "computerName": computer_name(),
            "peers": peers,
        })
    }

    pub(super) fn set_peer_work_dir(&mut self, raw: &str) -> Outcome<()> {
        let trimmed = trim(raw);
        if trimmed.is_empty() {
            self.store.state.shift_remove("peerWorkDir");
            return Ok(());
        }
        if access::is_broad_path(trimmed) {
            return fail("Choose a dedicated subfolder instead of your home, drive, or system folder.");
        }
        let path = Path::new(trimmed);
        if !path.is_absolute() || has_traversal(path) {
            return fail("Choose an absolute folder path.");
        }
        let canon = ensure_root(path)?;
        self.store
            .state
            .insert("peerWorkDir".into(), canon.to_string_lossy().into_owned().into());
        Ok(())
    }

    pub(super) fn add_peer(&mut self, args: &Value, answer: Answer) {
        let name = trim(text(args, "name")).to_owned();
        let raw_addr = text(args, "addr").to_owned();
        let token = trim(text(args, "token")).to_owned();
        if name.len() > MAX_NAME_LEN {
            return answer(self, fail("Computer name must be 80 characters or fewer."));
        }
        if !token.starts_with("bsr_") || token.len() < 20 {
            return answer(self, fail("Enter a valid bsr_ connection token from that computer."));
        }
        let addr = match normalize_addr(&raw_addr) {
            Ok(addr) => addr,
            Err(error) => return answer(self, fail(error)),
        };
        let candidate = SavedPeer {
            id: uuid()[..8].to_owned(),
            name,
            addr,
            token,
        };
        let data = self.data.clone();
        self.work(
            move || {
                let info = peer_rpc(&candidate, "info", json!({}), CONNECT_TIMEOUT)?;
                let mut saved = candidate;
                if saved.name.is_empty() {
                    let remote_name = trim(text(&info, "name"));
                    cut(
                        if remote_name.is_empty() { "Computer" } else { remote_name },
                        MAX_NAME_LEN,
                    )
                    .clone_into(&mut saved.name);
                }
                Ok::<(SavedPeer, Value), Fault>((saved, info))
            },
            move |desk, outcome| match outcome {
                Ok((saved, info)) => {
                    let public = saved.public();
                    let saved_res = update_peers(&data, |peers| {
                        peers.retain(|peer| !peer.name.eq_ignore_ascii_case(&saved.name));
                        peers.push(saved);
                        Ok(())
                    });
                    if let Err(error) = saved_res {
                        return answer(desk, fail(error));
                    }
                    desk.sync();
                    answer(desk, Ok(json!({ "peer": public, "info": info })));
                }
                Err(error) => answer(desk, Err(error)),
            },
        );
    }

    pub(super) fn remove_peer(&mut self, id: &str) -> Outcome {
        update_peers(&self.data, |peers| {
            let before = peers.len();
            peers.retain(|peer| peer.id != id && !peer.name.eq_ignore_ascii_case(id));
            if peers.len() == before {
                return Err("Paired computer not found.".into());
            }
            Ok(())
        })?;
        Ok(json!({ "removed": true }))
    }

    pub(super) fn test_peer(&mut self, id: &str, answer: Answer) {
        let peer = match find_peer(&self.data, id) {
            Ok(peer) => peer,
            Err(error) => return answer(self, fail(error)),
        };
        self.work(
            move || peer_rpc(&peer, "info", json!({}), CONNECT_TIMEOUT).map_err(Fault::from),
            move |desk, outcome| answer(desk, outcome),
        );
    }

    pub(super) fn computer_tool(
        &mut self,
        agent_id: &str,
        agent_cwd: &str,
        args: &Value,
        answer: Answer,
    ) {
        let action = text(args, "action").to_owned();
        if action == "list" {
            let peers = load_peers(&self.data);
            self.work(
                move || {
                    let out: Vec<Value> = thread::scope(|scope| {
                        let handles: Vec<_> = peers
                            .iter()
                            .map(|peer| {
                                scope.spawn(move || {
                                    let mut row = peer.public();
                                    match peer_rpc(peer, "info", json!({}), Duration::from_secs(4)) {
                                        Ok(info) => {
                                            if let Some(map) = row.as_object_mut() {
                                                map.insert("online".into(), Value::Bool(true));
                                                map.insert("info".into(), info);
                                            }
                                        }
                                        Err(error) => {
                                            if let Some(map) = row.as_object_mut() {
                                                map.insert("online".into(), Value::Bool(false));
                                                map.insert("error".into(), error.into());
                                            }
                                        }
                                    }
                                    row
                                })
                            })
                            .collect();
                        handles
                            .into_iter()
                            .filter_map(|handle| handle.join().ok())
                            .collect()
                    });
                    Ok::<Value, Fault>(json!({ "computers": out }))
                },
                answer,
            );
            return;
        }
        let peer = match find_peer(&self.data, text(args, "peer")) {
            Ok(peer) => peer,
            Err(error) => return answer(self, fail(error)),
        };
        let agent_name = self
            .found(agent_id)
            .map_or("Agent", |pane| text(pane, "name"))
            .to_owned();
        let origin_chat = self.chat_of(agent_id);
        let home = self.home();
        let data_dir = self.data.to_string_lossy().into_owned();
        let agent_id = agent_id.to_owned();
        let cwd = agent_cwd.to_owned();
        let args = args.clone();
        let inbox = self.inbox.clone();
        let my_name = computer_name();
        self.work(
            move || {
                dispatch_computer_action(
                    &peer,
                    &action,
                    &args,
                    agent_id,
                    DispatchContext {
                        home: &home,
                        data_dir: &data_dir,
                        cwd: &cwd,
                        my_name: &my_name,
                        agent_name: &agent_name,
                        origin_chat,
                        inbox,
                    },
                )
            },
            answer,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("blackseal-peer-test-{name}-{}", &uuid()[..8]));
        create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn sandbox_blocks_traversal_and_absolute_paths() {
        let root = temp_dir("sandbox");
        assert!(resolve_sandboxed(&root, "../etc/passwd").is_err());
        assert!(resolve_sandboxed(&root, "foo/../../bar").is_err());
        assert!(resolve_sandboxed(&root, "/etc/passwd").is_err());
        assert!(resolve_sandboxed(&root, r"C:\Windows\System32").is_err());
        assert!(resolve_sandboxed(&root, "a\0b").is_err());
        let (canon, ok) = resolve_sandboxed(&root, "wolf/test/scene.blend").unwrap();
        assert!(ok.starts_with(&canon));
        let (canon2, ok2) = resolve_sandboxed(&root, "").unwrap();
        assert_eq!(canon2, ok2);
        #[cfg(unix)]
        {
            let outside = temp_dir("outside");
            let link = root.join("escape");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(resolve_sandboxed(&root, "escape/secret.txt").is_err());
            fs::remove_dir_all(&outside).ok();
        }
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn normalize_addr_handles_ports_and_tailscale_detection() {
        assert_eq!(normalize_addr("100.126.6.53").unwrap(), "100.126.6.53:48195");
        assert_eq!(normalize_addr("dashpc.tail598f9b.ts.net").unwrap(), "dashpc.tail598f9b.ts.net:48195");
        assert_eq!(normalize_addr("192.168.1.50:49000").unwrap(), "192.168.1.50:49000");
        assert!(normalize_addr("127.0.0.1:80").is_err());
        assert!(normalize_addr("[::1]:80").is_err());
        assert_eq!(normalize_addr("[::1]:49000").unwrap(), "[::1]:49000");
        assert!(normalize_addr("http://100.126.6.53:48195").is_err());
        assert!(normalize_addr("[not-ipv6]:48195").is_err());
        assert!(looks_tailscale("100.126.6.53:48195"));
        assert!(looks_tailscale("dashpc.tail598f9b.ts.net:48195"));
        assert!(!looks_tailscale("192.168.1.50:48195"));
        assert!(looks_loopback("127.0.0.1:48195"));
    }

    #[test]
    fn end_to_end_peer_transfer_and_job_lifecycle() {
        let root = temp_dir("e2e-host");
        let local = temp_dir("e2e-local");
        let data = temp_dir("e2e-data");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let token = remote::new_token();
        let token_hash = remote::hash_token(&token);
        let jobs = PeerJobs::default();
        let env = Arc::new(Environment::new(&data, &local, BTreeMap::new()));
        let (inbox, rx) = mpsc::channel::<Step>();
        let work_dir = root.clone();
        let host_jobs = jobs.clone();
        let host_env = Arc::clone(&env);
        let enabled = Arc::new(AtomicBool::new(true));
        let host_enabled = Arc::clone(&enabled);
        let stop = Arc::new(AtomicBool::new(false));
        let server_stop = Arc::clone(&stop);

        let srv_inbox = inbox.clone();
        let server = thread::spawn(move || {
            listener.set_nonblocking(true).unwrap();
            while !server_stop.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).ok();
                        let mut reader = FrameReader::new();
                        if let Ok(msg) = reader.next(&mut stream)
                            && let Some(req) = msg.get("peer")
                        {
                            let tok = text(req, "token");
                            let ok = remote::hash_token(tok) == token_hash;
                            if !ok {
                                send(&mut stream, &json!({ "ok": false, "error": "Invalid remote daemon token." }));
                                continue;
                            }
                            let snap = HostSnapshot {
                                enabled: host_enabled.load(Ordering::Relaxed),
                                approval: "auto".into(),
                                work_dir: work_dir.clone(),
                                max_jobs: 2,
                                env: Arc::clone(&host_env),
                                jobs: host_jobs.clone(),
                            };
                            match text(req, "op") {
                                "info" => {
                                    send(&mut stream, &json!({ "ok": true, "result": host_info_json(&snap) }));
                                }
                                "put" => {
                                    if let Err(err) = handle_put(&mut stream, &snap, req) {
                                        send(&mut stream, &json!({ "ok": false, "error": err }));
                                    }
                                }
                                "get" => {
                                    if let Err(err) = handle_get(&mut stream, &snap, req) {
                                        send(&mut stream, &json!({ "ok": false, "error": err }));
                                    }
                                }
                                "ls" => match handle_ls(&snap, req) {
                                    Ok(v) => { send(&mut stream, &json!({ "ok": true, "result": v })); }
                                    Err(e) => { send(&mut stream, &json!({ "ok": false, "error": e })); }
                                },
                                "mkdir" => match handle_mkdir(&snap, req) {
                                    Ok(v) => { send(&mut stream, &json!({ "ok": true, "result": v })); }
                                    Err(e) => { send(&mut stream, &json!({ "ok": false, "error": e })); }
                                },
                                "rm" => match handle_rm(&snap, req) {
                                    Ok(v) => { send(&mut stream, &json!({ "ok": true, "result": v })); }
                                    Err(e) => { send(&mut stream, &json!({ "ok": false, "error": e })); }
                                },
                                "run" => match start_job(&snap, &srv_inbox, req) {
                                    Ok(v) => { send(&mut stream, &json!({ "ok": true, "result": v })); }
                                    Err(e) => { send(&mut stream, &json!({ "ok": false, "error": e })); }
                                },
                                "status" => match snap.jobs.get(text(req, "jobId")) {
                                    Some(v) => { send(&mut stream, &json!({ "ok": true, "result": v })); }
                                    None => { send(&mut stream, &json!({ "ok": false, "error": "not found" })); }
                                },
                                "cancel" => match snap.jobs.cancel(text(req, "jobId")) {
                                    Ok(v) => { send(&mut stream, &json!({ "ok": true, "result": v })); }
                                    Err(e) => { send(&mut stream, &json!({ "ok": false, "error": e })); }
                                },
                                _ => { send(&mut stream, &json!({ "ok": false, "error": "unknown" })); }
                            }
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let peer = SavedPeer {
            id: "test".into(),
            name: "LocalTest".into(),
            addr: addr.clone(),
            token,
        };
        let bad_peer = SavedPeer {
            token: remote::new_token(),
            ..peer.clone()
        };
        assert!(peer_rpc(&bad_peer, "info", json!({}), CONNECT_TIMEOUT).is_err());

        let info = peer_rpc(&peer, "info", json!({}), CONNECT_TIMEOUT).unwrap();
        assert_eq!(info.get("execEnabled"), Some(&Value::Bool(true)));

        let src = local.join("big.bin");
        let payload: Vec<u8> = (0..(1_300_000usize)).map(|i| (i % 251) as u8).collect();
        fs::write(&src, &payload).unwrap();
        let up = peer_put_file(&peer, &src, "nested/big.bin", &local.to_string_lossy(), &[]).unwrap();
        assert_eq!(up.get("bytes").and_then(Value::as_u64), Some(payload.len() as u64));

        let secret = local.join(".env");
        fs::write(&secret, "SECRET=123").unwrap();
        assert!(peer_put_file(&peer, &secret, "env.txt", &local.to_string_lossy(), &[]).is_err());

        let listed = peer_rpc(&peer, "ls", json!({ "path": "nested" }), RPC_TIMEOUT).unwrap();
        assert_eq!(listed.pointer("/entries/0/name").and_then(Value::as_str), Some("big.bin"));

        let dst = local.join("pulled.bin");
        let down = peer_get_file(&peer, "nested/big.bin", &dst, &local.to_string_lossy(), &[]).unwrap();
        assert_eq!(down.get("bytes").and_then(Value::as_u64), Some(payload.len() as u64));
        assert_eq!(fs::read(&dst).unwrap(), payload);
        assert!(peer_get_file(&peer, "nested/big.bin", &local.join(".env"), &local.to_string_lossy(), &[]).is_err());
        assert!(peer_get_file(&peer, "nested/big.bin", &local, &local.to_string_lossy(), &[]).is_err());

        let started = peer_rpc(
            &peer,
            "run",
            json!({
                "command": "echo peer-ok",
                "cwd": "nested",
                "label": "echo test",
            }),
            RPC_TIMEOUT,
        )
        .unwrap();
        let job_id = text(&started, "id").to_owned();
        let mut finished = Value::Null;
        for _ in 0..50 {
            let status = peer_rpc(&peer, "status", json!({ "jobId": job_id }), RPC_TIMEOUT).unwrap();
            if text(&status, "state") != "running" {
                finished = status;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(text(&finished, "state"), "succeeded");
        assert!(text(&finished, "stdout").contains("peer-ok"));

        let slow = peer_rpc(
            &peer,
            "run",
            json!({
                "command": if cfg!(windows) { "Start-Sleep -Seconds 30" } else { "sleep 30" },
                "label": "sleep test",
            }),
            RPC_TIMEOUT,
        )
        .unwrap();
        let slow_id = text(&slow, "id").to_owned();
        let _ = peer_rpc(&peer, "cancel", json!({ "jobId": slow_id }), RPC_TIMEOUT).unwrap();
        let mut canceled = Value::Null;
        for _ in 0..50 {
            let status = peer_rpc(&peer, "status", json!({ "jobId": slow_id }), RPC_TIMEOUT).unwrap();
            if text(&status, "state") != "running" {
                canceled = status;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(text(&canceled, "state"), "canceled");

        let dir_to_push = local.join("proj");
        create_dir(&dir_to_push).unwrap();
        fs::write(dir_to_push.join("ok.txt"), "hello").unwrap();
        fs::write(dir_to_push.join(".env"), "NO=1").unwrap();
        let dir_up = push_dir(&peer, &dir_to_push, "proj", &local.to_string_lossy(), &[]).unwrap();
        assert_eq!(dir_up.get("files").and_then(Value::as_u64), Some(1));
        assert_eq!(dir_up.pointer("/skippedSecrets/0").and_then(Value::as_str), Some(".env"));

        #[cfg(unix)]
        {
            let target_dir = root.join("real_keep");
            create_dir(&target_dir).unwrap();
            fs::write(target_dir.join("keep.txt"), "safe").unwrap();
            let link = root.join("link_to_keep");
            std::os::unix::fs::symlink(&target_dir, &link).unwrap();
            let rm_res = peer_rpc(&peer, "rm", json!({ "path": "link_to_keep" }), RPC_TIMEOUT).unwrap();
            assert_eq!(rm_res.get("removed"), Some(&Value::Bool(true)));
            assert!(!link.exists());
            assert!(target_dir.join("keep.txt").is_file());
        }

        assert!(
            peer_rpc(
                &peer,
                "run",
                json!({ "program": "echo", "args": [123] }),
                RPC_TIMEOUT
            )
            .is_err()
        );

        enabled.store(false, Ordering::Relaxed);
        assert!(peer_rpc(&peer, "ls", json!({ "path": "" }), RPC_TIMEOUT).is_err());

        stop.store(true, Ordering::Relaxed);
        server.join().unwrap();
        drop(rx);
        fs::remove_dir_all(&root).ok();
        fs::remove_dir_all(&local).ok();
        fs::remove_dir_all(&data).ok();
    }
}
