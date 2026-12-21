use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    net::Shutdown,
    os::unix::{
        fs::{DirBuilderExt, OpenOptionsExt},
        net::UnixStream,
        process::CommandExt,
    },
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

use blackseal::wire::{Frames, MAX_FRAME};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use sha1::{Digest, Sha1};

const PROTOCOL: u64 = 1;
const START: Duration = Duration::from_secs(20);
const POLL: Duration = Duration::from_millis(60);
const RETRY: [u64; 5] = [200, 500, 1500, 4000, 10_000];
const REPLY: Duration = Duration::from_secs(600);
const LOG_BYTES: u64 = 2 * 1024 * 1024;
const CLOSING: &str = "Blackseal is closing.";
const RESTARTED: &str = "Blackseal's background service restarted. Try again.";

pub type Answer = Result<String, String>;

pub trait Hooks: Send + Sync {
    fn event(&self, name: &str, value: &str);
    fn ask(&self, kind: &str, details: &str) -> Answer;
}

pub struct Setup {
    pub data: PathBuf,
    pub base: PathBuf,
    pub runtime: PathBuf,
    pub token: String,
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
    stream: UnixStream,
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

fn fingerprint(base: &Path) -> io::Result<String> {
    let mut names: Vec<PathBuf> = fs::read_dir(base.join("core"))?
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<io::Result<_>>()?;
    names.retain(|name| {
        name.extension()
            .is_some_and(|kind| kind == "cjs" || kind == "json")
    });
    names.sort();
    names.push(base.join("ui/js/transcript.js"));
    let mut hash = Sha1::new();
    for name in names {
        hash.update(fs::read(name)?);
    }
    let mut text = format!("{:x}", hash.finalize());
    text.truncate(16);
    Ok(text)
}

fn launch(setup: &Setup) -> io::Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&setup.data)?;
    let file = setup.data.join("daemon.log");
    if fs::metadata(&file).is_ok_and(|log| log.len() > LOG_BYTES) {
        fs::rename(&file, setup.data.join("daemon.log.old"))?;
    }
    let log = OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(file)?;
    let mut child = Command::new(&setup.runtime)
        .arg(setup.base.join("core/daemon.cjs"))
        .arg(&setup.data)
        .current_dir("/")
        .env("ELECTRON_RUN_AS_NODE", "1")
        .stdin(Stdio::piped())
        .stdout(log.try_clone()?)
        .stderr(log)
        .process_group(0)
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(setup.token.as_bytes())?;
    }
    thread::spawn(move || child.wait());
    Ok(())
}

struct Reader {
    stream: UnixStream,
    frames: Frames,
    ready: std::collections::VecDeque<String>,
    chunk: Vec<u8>,
    open: bool,
}

impl Reader {
    fn new(stream: UnixStream) -> Self {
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

    fn reach(&self) -> Result<UnixStream, Failure> {
        let file = self.setup.data.join("daemon.sock");
        let until = Instant::now() + START;
        let mut started = false;
        loop {
            if let Ok(stream) = UnixStream::connect(&file) {
                return Ok(stream);
            }
            if !started {
                launch(&self.setup)?;
                started = true;
            }
            if self.ended.load(Ordering::Acquire) {
                return Err(Failure::new(CLOSING));
            }
            if Instant::now() > until {
                return Err(Failure::new(
                    "Blackseal's background service didn't start. See daemon.log.",
                ));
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
        self.send(json!({ "hello": { "token": self.setup.token } }).to_string());
        let line = self.until(reader, &mut held, |message| message.welcome.is_some())?;
        let message: Message = serde_json::from_str(&line).map_err(io::Error::from)?;
        let welcome: Welcome =
            serde_json::from_str(raw(message.welcome)).map_err(io::Error::from)?;
        if welcome.build != Some(fingerprint(&self.setup.base)?) {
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
            self.exchange(reader, &mut held, "secrets", "{}")?;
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

fn plain(error: &Value) -> String {
    error
        .as_str()
        .map_or_else(|| error.to_string(), str::to_owned)
}
