use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    net::{Shutdown, TcpStream, ToSocketAddrs},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc, Condvar, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, Sender},
    },
    thread,
    time::{Duration, Instant},
};

use blackseal::{
    ipc::LocalStream,
    store::fingerprint,
    wire::{Frames, MAX_FRAME},
};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};

const PROTOCOL: u64 = 1;
const START: Duration = Duration::from_secs(20);
const POLL: Duration = Duration::from_millis(3);
const RETRY: [u64; 5] = [200, 500, 1500, 4000, 10_000];
const REPLY: Duration = Duration::from_secs(600);
const LOG_BYTES: u64 = 2 * 1024 * 1024;
const CLOSING: &str = "Blackseal is closing.";
const RESTARTED: &str = "Blackseal's background service restarted. Try again.";

pub type Answer = Result<String, String>;

pub trait Hooks: Send + Sync {
    fn event(&self, name: &str, value: &str);
    fn ask(&self, kind: &str, details: &str) -> Answer;
    fn open(&self, sealed: &[String]) -> Value;
}

#[derive(Clone, Debug)]
pub struct RemoteTarget {
    pub addr: String,
    pub token: String,
}

pub struct Setup {
    pub data: PathBuf,
    pub program: PathBuf,
    pub token: String,
    pub remote: Option<RemoteTarget>,
}

enum LinkStream {
    Local(LocalStream),
    Tcp(TcpStream),
}

impl LinkStream {
    fn try_clone(&self) -> io::Result<Self> {
        match self {
            Self::Local(stream) => stream.try_clone().map(Self::Local),
            Self::Tcp(stream) => stream.try_clone().map(Self::Tcp),
        }
    }

    fn shutdown(&self, how: Shutdown) -> io::Result<()> {
        match self {
            Self::Local(stream) => stream.shutdown(how),
            Self::Tcp(stream) => stream.shutdown(how),
        }
    }
}

impl Read for LinkStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Local(stream) => stream.read(buf),
            Self::Tcp(stream) => stream.read(buf),
        }
    }
}

impl Write for LinkStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Self::Local(stream) => stream.write(buf),
            Self::Tcp(stream) => stream.write(buf),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Local(stream) => stream.flush(),
            Self::Tcp(stream) => stream.flush(),
        }
    }
}

pub fn test_remote(addr: &str, token: &str) -> Result<u64, String> {
    use io::BufRead;
    let trimmed = addr.trim();
    let sock = trimmed
        .to_socket_addrs()
        .map_err(|error| format!("Invalid address: {error}"))?
        .next()
        .ok_or_else(|| "Could not resolve that address.".to_owned())?;
    let mut stream = TcpStream::connect_timeout(&sock, Duration::from_secs(5))
        .map_err(|error| format!("Couldn't reach {trimmed}: {error}"))?;
    stream.set_read_timeout(Some(Duration::from_secs(15))).ok();
    stream.set_write_timeout(Some(Duration::from_secs(5))).ok();
    stream.set_nodelay(true).ok();
    let hello = format!("{}\n", json!({ "hello": { "token": token } }));
    stream
        .write_all(hello.as_bytes())
        .map_err(|error| format!("Send failed: {error}"))?;
    let mut line = String::new();
    let read = io::BufReader::new(stream)
        .take(u64::try_from(MAX_FRAME).unwrap_or(u64::MAX))
        .read_line(&mut line)
        .map_err(|error| {
            if matches!(error.kind(), io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock) {
                format!("Timed out waiting for {trimmed}. Check the port (48195 for computers).")
            } else {
                format!("Connection error from {trimmed}: {error}")
            }
        })?;
    if read == 0 {
        return Err("Remote daemon closed the connection.".to_owned());
    }
    let message: Message =
        serde_json::from_str(&line).map_err(|error| format!("Bad response: {error}"))?;
    if let Some(refused) = message.refused {
        return Err(refused);
    }
    let welcome: Welcome = serde_json::from_str(raw(message.welcome))
        .map_err(|_| "Unexpected response from remote daemon.".to_owned())?;
    let proto = welcome.protocol.unwrap_or_default();
    if proto != PROTOCOL {
        return Err(format!("Protocol mismatch (host {proto}, app {PROTOCOL}). Update both apps."));
    }
    Ok(proto)
}

#[derive(Deserialize)]
struct Message<'a> {
    refused: Option<String>,
    #[serde(borrow)]
    welcome: Option<&'a RawValue>,
    event: Option<String>,
    #[serde(borrow)]
    value: Option<&'a RawValue>,
    #[serde(borrow)]
    ask: Option<&'a RawValue>,
    kind: Option<String>,
    #[serde(borrow)]
    details: Option<&'a RawValue>,
    id: Option<u64>,
    error: Option<Value>,
    #[serde(borrow)]
    result: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Welcome<'a> {
    build: Option<String>,
    protocol: Option<u64>,
    #[serde(default)]
    sealed: Vec<String>,
    #[serde(borrow)]
    state: Option<&'a RawValue>,
}

enum Phase {
    Connecting,
    Up,
    Down(String),
}

struct Failure {
    message: String,
    refused: bool,
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self::new(error.to_string())
    }
}

impl Failure {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            refused: false,
        }
    }
}

struct Link {
    lines: Sender<String>,
    stream: LinkStream,
}

pub struct Client {
    setup: Setup,
    hooks: Arc<dyn Hooks>,
    phase: Mutex<Phase>,
    changed: Condvar,
    link: Mutex<Option<Link>>,
    waiting: Mutex<HashMap<u64, Sender<Answer>>>,
    next: AtomicU64,
    ended: AtomicBool,
}

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn raw(value: Option<&RawValue>) -> &str {
    value.map_or("null", RawValue::get)
}

pub fn quoted(text: &str) -> String {
    Value::from(text).to_string()
}

fn launch(setup: &Setup) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&setup.data)?;
    let file = setup.data.join("daemon.log");
    if fs::metadata(&file).is_ok_and(|log| log.len() > LOG_BYTES) {
        fs::rename(&file, setup.data.join("daemon.log.old"))?;
    }
    let mut options = OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let log = options.open(file)?;
    let mut command = Command::new(&setup.program);
    command
        .arg("daemon")
        .arg(&setup.data)
        .stdin(Stdio::piped())
        .stdout(log.try_clone()?)
        .stderr(log);
    #[cfg(unix)]
    {
        command.current_dir("/");
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
    }
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
    let mut child = command.spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(setup.token.as_bytes())?;
    }
    thread::spawn(move || child.wait());
    Ok(())
}

struct Reader {
    stream: LinkStream,
    frames: Frames,
    ready: std::collections::VecDeque<String>,
    chunk: Vec<u8>,
    open: bool,
}

impl Reader {
    fn new(stream: LinkStream) -> Self {
        Self {
            stream,
            frames: Frames::new(MAX_FRAME),
            ready: std::collections::VecDeque::new(),
            chunk: vec![0; 64 * 1024],
            open: true,
        }
    }

    fn next(&mut self) -> Option<String> {
        loop {
            if let Some(line) = self.ready.pop_front() {
                return Some(line);
            }
            if !self.open {
                return None;
            }
            let count = match self.stream.read(&mut self.chunk) {
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => 0,
            };
            let bytes = self.chunk.get(..count).unwrap_or_default();
            let ready = &mut self.ready;
            self.open = count > 0
                && self.frames.push(bytes, |line| {
                    ready.push_back(line.to_owned());
                    true
                });
        }
    }
}

impl Client {
    pub fn start(setup: Setup, hooks: Arc<dyn Hooks>) -> Arc<Self> {
        let client = Arc::new(Self {
            setup,
            hooks,
            phase: Mutex::new(Phase::Connecting),
            changed: Condvar::new(),
            link: Mutex::new(None),
            waiting: Mutex::default(),
            next: AtomicU64::new(1),
            ended: AtomicBool::new(false),
        });
        let runner = Arc::clone(&client);
        thread::spawn(move || runner.run());
        client
    }

    pub fn call(&self, op: &str, args: &str) -> Answer {
        self.connected()?;
        let (id, reply) = self.expect_reply();
        if self.ended.load(Ordering::Acquire) {
            return Err(CLOSING.into());
        }
        if !self.send(format!(
            r#"{{"id":{id},"op":{},"args":{args}}}"#,
            quoted(op)
        )) {
            lock(&self.waiting).remove(&id);
            return Err(RESTARTED.into());
        }
        reply.recv_timeout(REPLY).unwrap_or_else(|_| {
            lock(&self.waiting).remove(&id);
            Err("Blackseal's background service didn't answer.".into())
        })
    }

    pub fn notify(&self, op: &str, args: &Value) {
        self.send(json!({ "op": op, "args": args }).to_string());
    }

    pub fn connected(&self) -> Result<(), String> {
        let mut phase = lock(&self.phase);
        if matches!(*phase, Phase::Down(_)) && !self.ended.load(Ordering::Acquire) {
            *phase = Phase::Connecting;
            self.changed.notify_all();
        }
        let phase = self
            .changed
            .wait_while(phase, |phase| matches!(phase, Phase::Connecting))
            .unwrap_or_else(PoisonError::into_inner);
        match &*phase {
            Phase::Down(message) => Err(message.clone()),
            _ => Ok(()),
        }
    }

    pub fn close(&self) {
        self.ended.store(true, Ordering::Release);
        if let Some(link) = lock(&self.link).take() {
            link.stream.shutdown(Shutdown::Both).ok();
        }
        self.settle(Phase::Down(CLOSING.into()));
        self.fail_all(CLOSING);
    }

    fn settle(&self, next: Phase) {
        *lock(&self.phase) = next;
        self.changed.notify_all();
    }

    fn fail_all(&self, message: &str) {
        for (_, reply) in lock(&self.waiting).drain() {
            reply.send(Err(message.into())).ok();
        }
    }

    fn expect_reply(&self) -> (u64, mpsc::Receiver<Answer>) {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (send, reply) = mpsc::channel();
        lock(&self.waiting).insert(id, send);
        (id, reply)
    }

    fn send(&self, line: String) -> bool {
        lock(&self.link)
            .as_ref()
            .is_some_and(|link| link.lines.send(line).is_ok())
    }

    fn run(self: Arc<Self>) {
        while !self.ended.load(Ordering::Acquire) {
            let mut retries = RETRY.into_iter();
            let failure = loop {
                match self.session() {
                    Ok(()) => {
                        if self.ended.load(Ordering::Acquire) {
                            return;
                        }
                        retries = RETRY.into_iter();
                    }
                    Err(failure) => match retries.next().filter(|_| !failure.refused) {
                        Some(pause) => thread::sleep(Duration::from_millis(pause)),
                        None => break failure,
                    },
                }
                if self.ended.load(Ordering::Acquire) {
                    return;
                }
            };
            let report =
                json!({ "connected": false, "error": failure.message, "refused": failure.refused });
            self.settle(Phase::Down(failure.message));
            self.hooks.event("connection", &report.to_string());
            drop(
                self.changed
                    .wait_while(lock(&self.phase), |phase| matches!(phase, Phase::Down(_))),
            );
        }
    }

    fn reach(&self) -> Result<LinkStream, Failure> {
        if let Some(remote) = &self.setup.remote {
            let trimmed = remote.addr.trim();
            let sock = trimmed
                .to_socket_addrs()
                .map_err(|error| Failure::new(format!("Invalid remote address: {error}")))?
                .next()
                .ok_or_else(|| Failure::new("Could not resolve remote address."))?;
            let stream = TcpStream::connect_timeout(&sock, Duration::from_secs(5))
                .map_err(|error| Failure::new(format!("Couldn't reach {trimmed}: {error}")))?;
            stream.set_nodelay(true).ok();
            return Ok(LinkStream::Tcp(stream));
        }
        let file = self.setup.data.join("daemon.sock");
        let until = Instant::now() + START;
        let mut started = false;
        loop {
            if let Ok(stream) = LocalStream::connect(&file) {
                return Ok(LinkStream::Local(stream));
            }
            if !started {
                launch(&self.setup)?;
                started = true;
            }
            if self.ended.load(Ordering::Acquire) {
                return Err(Failure::new(CLOSING));
            }
            if Instant::now() > until {
                let detail = daemon_log_tail(&self.setup.data);
                let message = match detail {
                    Some(line) => format!("Blackseal's background service didn't start: {line}"),
                    None => {
                        "Blackseal's background service didn't start. Open daemon.log for details."
                            .into()
                    }
                };
                return Err(Failure::new(message));
            }
            thread::sleep(POLL);
        }
    }

    fn session(self: &Arc<Self>) -> Result<(), Failure> {
        let stream = self.reach()?;
        let (lines, queue) = mpsc::channel::<String>();
        let mut output = stream.try_clone()?;
        thread::spawn(move || {
            for mut line in queue {
                line.push('\n');
                if output.write_all(line.as_bytes()).is_err() {
                    output.shutdown(Shutdown::Both).ok();
                    break;
                }
            }
        });
        *lock(&self.link) = Some(Link {
            lines,
            stream: stream.try_clone()?,
        });
        let mut reader = Reader::new(stream);
        let outcome = self.converse(&mut reader);
        *lock(&self.link) = None;
        reader.stream.shutdown(Shutdown::Both).ok();
        let was_up = matches!(*lock(&self.phase), Phase::Up);
        if was_up {
            self.settle(Phase::Connecting);
        }
        self.fail_all(RESTARTED);
        if was_up {
            self.hooks.event("connection", r#"{"connected":false}"#);
        }
        outcome
    }

    fn converse(self: &Arc<Self>, reader: &mut Reader) -> Result<(), Failure> {
        let mut held = Vec::new();
        let active_token = self
            .setup
            .remote
            .as_ref()
            .map_or(self.setup.token.as_str(), |remote| remote.token.as_str());
        self.send(json!({ "hello": { "token": active_token } }).to_string());
        let line = self.until(reader, &mut held, |message| message.welcome.is_some())?;
        let message: Message = serde_json::from_str(&line).map_err(io::Error::from)?;
        let welcome: Welcome =
            serde_json::from_str(raw(message.welcome)).map_err(io::Error::from)?;
        if self.setup.remote.is_some() {
            if welcome.protocol != Some(PROTOCOL) {
                return Err(Failure {
                    message: "Remote daemon protocol mismatch. Update both apps.".into(),
                    refused: true,
                });
            }
        } else if welcome.build != Some(fingerprint(&self.setup.program)?) {
            let same = welcome.protocol == Some(PROTOCOL);
            let op = if same { "retire" } else { "shutdown" };
            let reply = self.exchange(reader, &mut held, op, "null")?;
            let now = serde_json::from_str::<Value>(&reply)
                .is_ok_and(|reply| reply.get("now") == Some(&Value::Bool(true)));
            if now || !same {
                while reader.next().is_some() {}
                return Ok(());
            }
        }
        if !welcome.sealed.is_empty() {
            let opened = self.hooks.open(&welcome.sealed);
            self.exchange(reader, &mut held, "secrets", &opened.to_string())?;
        }
        self.settle(Phase::Up);
        self.hooks.event(
            "connection",
            &format!(r#"{{"connected":true,"state":{}}}"#, raw(welcome.state)),
        );
        for line in held {
            self.handle(&line);
        }
        while let Some(line) = reader.next() {
            self.handle(&line);
        }
        Ok(())
    }

    fn until(
        self: &Arc<Self>,
        reader: &mut Reader,
        held: &mut Vec<String>,
        done: impl Fn(&Message) -> bool,
    ) -> Result<String, Failure> {
        while let Some(line) = reader.next() {
            let Ok(message) = serde_json::from_str::<Message>(&line) else {
                continue;
            };
            if let Some(message) = message.refused {
                return Err(Failure {
                    message,
                    refused: true,
                });
            }
            if done(&message) {
                return Ok(line);
            }
            if message.event.is_some() {
                held.push(line);
            } else {
                self.handle(&line);
            }
        }
        Err(Failure::new(
            "Blackseal's background service closed the connection.",
        ))
    }

    fn exchange(
        self: &Arc<Self>,
        reader: &mut Reader,
        held: &mut Vec<String>,
        op: &str,
        args: &str,
    ) -> Result<String, Failure> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.send(format!(
            r#"{{"id":{id},"op":{},"args":{args}}}"#,
            quoted(op)
        ));
        let line = self.until(reader, held, |message| message.id == Some(id))?;
        let message: Message = serde_json::from_str(&line).map_err(io::Error::from)?;
        match message.error {
            Some(error) => Err(Failure::new(plain(&error))),
            None => Ok(raw(message.result).to_owned()),
        }
    }

    fn handle(self: &Arc<Self>, line: &str) {
        let Ok(message) = serde_json::from_str::<Message>(line) else {
            return;
        };
        if let Some(event) = message.event {
            self.hooks.event(&event, raw(message.value));
        } else if let Some(ask) = message.ask {
            let client = Arc::clone(self);
            let ask = ask.get().to_owned();
            let kind = message.kind.unwrap_or_default();
            let details = raw(message.details).to_owned();
            thread::spawn(move || {
                let answer = match client.hooks.ask(&kind, &details) {
                    Ok(value) => format!(r#"{{"answer":{ask},"value":{value}}}"#),
                    Err(error) => {
                        format!(r#"{{"answer":{ask},"error":{}}}"#, quoted(&error))
                    }
                };
                client.send(answer);
            });
        } else if let Some(id) = message.id
            && let Some(reply) = lock(&self.waiting).remove(&id)
        {
            let answer = match message.error {
                Some(error) => Err(plain(&error)),
                None => Ok(raw(message.result).to_owned()),
            };
            reply.send(answer).ok();
        }
    }
}

fn daemon_log_tail(data: &Path) -> Option<String> {
    let mut file = fs::File::open(data.join("daemon.log")).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(8192);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let line = text
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty())?;
    let clean: String = line.chars().filter(|c| !c.is_control()).collect();
    if clean.is_empty() {
        return None;
    }
    if clean.chars().count() > 140 {
        let mut short: String = clean.chars().take(139).collect();
        short.push('…');
        Some(short)
    } else {
        Some(clean)
    }
}

fn plain(error: &Value) -> String {
    error
        .as_str()
        .map_or_else(|| error.to_string(), str::to_owned)
}

#[cfg(test)]
mod log_tests {
    use super::*;
    use blackseal::testing::Folder;

    #[test]
    fn reads_last_non_empty_line_from_daemon_log() {
        let folder = Folder::new().unwrap();
        assert_eq!(daemon_log_tail(&folder.0), None);
        let log = folder.file("daemon.log");
        fs::write(&log, "first line\n\n  error: port in use  \n   \n").unwrap();
        assert_eq!(
            daemon_log_tail(&folder.0),
            Some("error: port in use".into())
        );
        let huge = format!("{}\n{}", "a".repeat(200), "b".repeat(160));
        fs::write(&log, huge).unwrap();
        let tail = daemon_log_tail(&folder.0).unwrap();
        assert!(tail.ends_with('…'));
        assert_eq!(tail.chars().count(), 140);
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use blackseal::testing::{Folder, Outcome};
    use std::path::Path;

    #[derive(Default)]
    struct Heard(Mutex<Vec<(String, Value)>>);

    impl Hooks for Heard {
        fn event(&self, name: &str, value: &str) {
            let value = serde_json::from_str(value).unwrap_or_default();
            lock(&self.0).push((name.to_owned(), value));
        }
        fn ask(&self, _: &str, _: &str) -> Answer {
            Ok("true".into())
        }
        fn open(&self, _: &[String]) -> Value {
            json!({})
        }
    }

    impl Heard {
        fn wait(&self, connected: bool, count: usize) -> Option<Value> {
            let until = Instant::now() + START;
            while Instant::now() < until {
                let found: Vec<Value> = lock(&self.0)
                    .iter()
                    .filter(|(name, value)| {
                        name == "connection" && value.get("connected") == Some(&connected.into())
                    })
                    .map(|(_, value)| value.clone())
                    .collect();
                if found.len() >= count {
                    return found.last().cloned();
                }
                thread::sleep(POLL);
            }
            None
        }
    }

    struct Window {
        folder: Folder,
        heard: Arc<Heard>,
        client: Arc<Client>,
    }

    impl Window {
        fn open(folder: Folder, token: &str) -> Self {
            let heard = Arc::new(Heard::default());
            let setup = Setup {
                data: folder.file("data"),
                program: folder.file("blackseal"),
                token: token.repeat(64),
                remote: None,
            };
            let client = Client::start(setup, heard.clone());
            Self {
                folder,
                heard,
                client,
            }
        }

        fn new() -> Result<Self, Box<dyn std::error::Error>> {
            let built = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../build/blackseal");
            let folder = Folder::new()?;
            fs::copy(built, folder.file("blackseal"))?;
            Ok(Self::open(folder, "a"))
        }

        fn pid(&self) -> Result<String, Box<dyn std::error::Error>> {
            let note: Value =
                serde_json::from_str(&fs::read_to_string(self.folder.file("data/daemon.json"))?)?;
            Ok(note.get("pid").ok_or("pid")?.to_string())
        }

        fn agents(&self) -> Result<usize, Box<dyn std::error::Error>> {
            let state: Value = serde_json::from_str(&self.client.call("snapshot", "{}")?)?;
            Ok(state
                .get("agents")
                .and_then(Value::as_array)
                .map_or(0, Vec::len))
        }

        fn add(&self) -> Answer {
            self.client
                .call("addAgent", r#"{"name":"Vega","provider":"shell"}"#)
        }
    }

    impl Drop for Window {
        fn drop(&mut self) {
            if let Ok(pid) = self.pid() {
                Command::new("kill").arg(pid).status().ok();
            }
            self.client.close();
            let note = self.folder.file("data/daemon.json");
            let until = Instant::now() + START;
            while note.exists() && Instant::now() < until {
                thread::sleep(POLL);
            }
        }
    }

    #[test]
    fn a_window_starts_the_service_and_finds_it_again_after_it_dies() -> Outcome {
        let window = Window::new()?;
        assert!(window.heard.wait(true, 1).is_some());
        window.add()?;
        assert!(window.client.call("nonsense", "{}").is_err());
        let first = window.pid()?;
        Command::new("kill").args(["-9", &first]).status()?;
        assert!(window.heard.wait(false, 1).is_some());
        let again = window.heard.wait(true, 2).ok_or("no second connection")?;
        assert_ne!(window.pid()?, first);
        assert_eq!(
            again
                .pointer("/state/agents")
                .and_then(Value::as_array)
                .map(Vec::len),
            Some(1)
        );
        assert_eq!(window.agents()?, 1);
        Ok(())
    }

    #[test]
    fn an_idle_service_from_another_build_is_replaced_and_a_busy_one_is_kept() -> Outcome {
        let window = Window::new()?;
        let agent: Value = serde_json::from_str(&window.add()?)?;
        let first = window.pid()?;
        window.client.close();
        let program = window.folder.file("blackseal");
        let update = |seconds| {
            let next = window.folder.file("next");
            fs::copy(&program, &next)?;
            let later = std::time::SystemTime::now() + Duration::from_secs(seconds);
            let times = fs::FileTimes::new().set_modified(later);
            fs::File::open(&next)?.set_times(times)?;
            fs::rename(&next, &program)
        };
        let reopen = || {
            let heard = Arc::new(Heard::default());
            let setup = Setup {
                data: window.folder.file("data"),
                program: program.clone(),
                token: "a".repeat(64),
                remote: None,
            };
            Client::start(setup, heard)
        };
        update(60)?;
        let second = reopen();
        let from = Instant::now();
        second.connected()?;
        assert!(from.elapsed() < START / 4, "{:?}", from.elapsed());
        let replaced = window.pid()?;
        assert_ne!(replaced, first);
        let start = json!({ "id": agent.get("id"), "cols": 80, "rows": 24 });
        second.call("startTerminal", &start.to_string())?;
        second.close();
        update(120)?;
        let third = reopen();
        third.connected()?;
        assert_eq!(window.pid()?, replaced);
        third.close();
        Ok(())
    }

    #[test]
    fn a_window_with_the_wrong_token_is_refused_and_says_so() -> Outcome {
        let window = Window::new()?;
        window.client.connected()?;
        let heard = Arc::new(Heard::default());
        let setup = Setup {
            data: window.folder.file("data"),
            program: window.folder.file("blackseal"),
            token: "b".repeat(64),
            remote: None,
        };
        let stranger = Client::start(setup, heard.clone());
        assert!(stranger.connected().is_err());
        let told = heard.wait(false, 1).ok_or("no refusal")?;
        assert_eq!(told.get("refused"), Some(&json!(true)));
        assert!(stranger.call("snapshot", "{}").is_err());
        stranger.close();
        assert!(window.client.call("snapshot", "{}").is_ok());
        Ok(())
    }
}
