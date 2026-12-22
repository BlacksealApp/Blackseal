use std::{
    env, fs,
    fs::{DirBuilder, File, OpenOptions},
    io::{self, Read, Write},
    net::Shutdown,
    os::unix::{
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
        net::{UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    process::ExitCode,
    sync::{
        Arc,
        mpsc::{self, Receiver, Sender},
    },
    thread,
    time::{Duration, Instant, SystemTime},
};

use rustix::{
    fs::{FlockOperation, flock},
    process::getuid,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use signal_hook::{
    consts::{SIGHUP, SIGINT, SIGTERM},
    iterator::Signals,
};

use super::{
    Desk, Outcome, Start, Step, TOOLS, fail,
    hub::{Hub, Line, PROTOCOL},
    now, text,
};
use crate::{
    store::{create_dir, random, write_atomic},
    wire::{Frames, MAX_FRAME},
};

const LOOK_AGAIN: Duration = Duration::from_secs(5);
const HELLO: Duration = Duration::from_secs(5);
const TOOL_CALL: usize = 2 * 1024 * 1024;
const TEMP_KEPT: Duration = Duration::from_hours(7 * 24);
const TAKEOVER: Duration = Duration::from_secs(10);
const RETRY: Duration = Duration::from_millis(50);
const FAREWELL: Duration = Duration::from_millis(300);
const TEMP_ROOT: &str = "/tmp";
const REFUSED: &str = "This window isn't allowed to use Blackseal's background service.";
const TOKEN: usize = 32;

fn same(one: &str, other: &str) -> bool {
    Sha256::digest(one) == Sha256::digest(other)
}

pub fn fingerprint(program: &Path) -> io::Result<String> {
    let found = fs::metadata(program)?;
    let changed = i128::from(found.mtime()) * 1_000_000_000 + i128::from(found.mtime_nsec());
    let mut hash = Sha256::new();
    hash.update(format!("{}:{changed}", found.size()));
    let start = hash
        .finalize()
        .iter()
        .take(8)
        .fold(0, |whole: u64, byte| whole << 8 | u64::from(*byte));
    Ok(format!("{start:016x}"))
}

fn answers(file: &Path) -> bool {
    UnixStream::connect(file).is_ok()
}

fn listen(file: &Path) -> io::Result<UnixListener> {
    let listener = UnixListener::bind(file)?;
    fs::set_permissions(file, fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

fn claim(data: &Path, socket: &Path) -> io::Result<Option<(File, UnixListener)>> {
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(data.join("daemon.lock"))?;
    let until = Instant::now() + TAKEOVER;
    while flock(&lock, FlockOperation::NonBlockingLockExclusive).is_err() {
        if answers(socket) || Instant::now() > until {
            return Ok(None);
        }
        thread::sleep(RETRY);
    }
    if answers(socket) {
        return Ok(None);
    }
    fs::remove_file(socket).ok();
    listen(socket).map(|listener| Some((lock, listener)))
}

fn temporary() -> io::Result<PathBuf> {
    let folder = Path::new(TEMP_ROOT).join(format!("bs-{:016x}", random()));
    DirBuilder::new().mode(0o700).create(&folder)?;
    Ok(folder)
}

fn sweep() -> io::Result<()> {
    for entry in fs::read_dir(TEMP_ROOT)?.flatten() {
        if !entry.file_name().to_string_lossy().starts_with("bs-") {
            continue;
        }
        let folder = entry.path();
        let kept = fs::symlink_metadata(&folder).is_ok_and(|found| {
            found.is_dir()
                && found.uid() == getuid().as_raw()
                && found
                    .modified()
                    .ok()
                    .and_then(|at| SystemTime::now().duration_since(at).ok())
                    .is_some_and(|age| age > TEMP_KEPT)
        });
        if !kept {
            continue;
        }
        let Ok(files) = fs::read_dir(&folder) else {
            continue;
        };
        let alive = files
            .flatten()
            .map(|entry| entry.path())
            .any(|file| file.extension().is_some_and(|ending| ending == "sock") && answers(&file));
        if !alive {
            fs::remove_dir_all(&folder).ok();
        }
    }
    Ok(())
}

fn read_token() -> Outcome<String> {
    let mut text = String::new();
    io::stdin().read_to_string(&mut text)?;
    let token = text.trim();
    if token.len() < TOKEN {
        return fail("Blackseal's background service is started by the Blackseal app.");
    }
    Ok(token.to_owned())
}

fn accept(listener: &UnixListener, serve: impl Fn(UnixStream) + Clone + Send + 'static) {
    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                let serve = serve.clone();
                if thread::Builder::new().spawn(move || serve(stream)).is_err() {
                    thread::sleep(RETRY);
                }
            }
            Err(_) => thread::sleep(RETRY),
        }
    }
}

fn waited(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
    )
}

fn write_lines(mut stream: UnixStream, lines: &Receiver<Line>) {
    for line in lines {
        if stream
            .write_all(line.as_bytes())
            .and_then(|()| stream.write_all(b"\n"))
            .is_err()
        {
            break;
        }
    }
    stream.shutdown(Shutdown::Both).ok();
}

#[derive(Clone)]
struct Door {
    token: Arc<str>,
    inbox: Sender<Step>,
    writing: Sender<()>,
}

impl Door {
    fn join(&self, stream: &UnixStream) -> Option<u64> {
        let (out, lines) = mpsc::channel();
        let (joined, serial) = mpsc::channel();
        let writer = stream.try_clone().ok()?;
        let writing = self.writing.clone();
        thread::spawn(move || {
            write_lines(writer, &lines);
            writing.send(()).ok();
        });
        self.inbox
            .send(Box::new(move |desk| {
                joined.send(desk.join(out)).ok();
            }))
            .ok()?;
        serial.recv().ok()
    }

    fn admit(&self, stream: &UnixStream, message: &str) -> Option<u64> {
        let message: Value = serde_json::from_str(message).ok()?;
        let token = message.pointer("/hello/token").and_then(Value::as_str);
        if token.is_some_and(|token| same(token, &self.token)) {
            stream.set_read_timeout(Some(LOOK_AGAIN)).ok()?;
            return self.join(stream);
        }
        let mut out = stream;
        crate::wire::send(&mut out, &json!({ "refused": REFUSED }));
        None
    }

    fn converse(&self, mut stream: UnixStream) {
        let mut frames = Frames::new(MAX_FRAME);
        let mut known = None;
        let until = Instant::now() + HELLO;
        let mut chunk = vec![0; 64 * 1024];
        loop {
            if known.is_none() {
                let left = until.saturating_duration_since(Instant::now());
                if left.is_zero() || stream.set_read_timeout(Some(left)).is_err() {
                    break;
                }
            }
            let count = match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) if known.is_some() && waited(&error) => continue,
                Err(_) => break,
            };
            let open = frames.push(chunk.get(..count).unwrap_or_default(), |message| {
                let Some(client) = known else {
                    known = self.admit(&stream, message);
                    return known.is_some();
                };
                let Ok(message) = serde_json::from_str::<Value>(message) else {
                    return false;
                };
                self.inbox
                    .send(Box::new(move |desk| desk.receive(client, &message)))
                    .is_ok()
            });
            if !open {
                break;
            }
        }
        if let Some(client) = known {
            self.inbox
                .send(Box::new(move |desk| desk.part(client)))
                .ok();
        }
        stream.shutdown(Shutdown::Both).ok();
    }
}

fn ask_tool(inbox: &Sender<Step>, call: &str) -> Option<Value> {
    let call: Value = serde_json::from_str(call).ok()?;
    let (done, result) = mpsc::channel();
    inbox
        .send(Box::new(move |desk| {
            let blank = json!({});
            let args = call.get("args").unwrap_or(&blank);
            desk.tool(
                text(&call, "token"),
                text(&call, "name"),
                args,
                Box::new(move |desk, outcome| {
                    let outcome = outcome.and_then(|value| {
                        desk.store.settle()?;
                        Ok(value)
                    });
                    done.send(outcome).ok();
                }),
            );
        }))
        .ok()?;
    let (failed, text) = match result.recv().ok()? {
        Ok(Value::String(text)) => (false, text),
        Ok(value) => (false, value.to_string()),
        Err(error) => (true, error.to_string()),
    };
    let content = json!([{ "type": "text", "text": text }]);
    Some(if failed {
        json!({ "isError": true, "content": content })
    } else {
        json!({ "content": content })
    })
}

fn answer_tool(inbox: &Sender<Step>, mut stream: UnixStream) {
    let mut frames = Frames::new(TOOL_CALL);
    let mut chunk = vec![0; 16 * 1024];
    let mut call = None;
    while call.is_none() {
        let count = match stream.read(&mut chunk) {
            Ok(0) => return,
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return,
        };
        let open = frames.push(chunk.get(..count).unwrap_or_default(), |message| {
            call = Some(message.to_owned());
            false
        });
        if !open && call.is_none() {
            return;
        }
    }
    if let Some(reply) = call.and_then(|call| ask_tool(inbox, &call)) {
        stream.write_all(reply.to_string().as_bytes()).ok();
    }
}

struct Places {
    data: PathBuf,
    socket: PathBuf,
    info: PathBuf,
    temp: PathBuf,
}

impl Places {
    fn clear(&self) {
        fs::remove_file(&self.socket).ok();
        fs::remove_file(&self.info).ok();
        fs::remove_dir_all(&self.temp).ok();
    }
}

fn open(places: &Places, inbox: Sender<Step>) -> Outcome<(Desk, UnixListener)> {
    let program = env::current_exe()?;
    let base = program
        .parent()
        .and_then(Path::parent)
        .ok_or("The app folder is missing.")?;
    let home = env::home_dir().ok_or("The home folder is missing.")?;
    let build = fingerprint(&program)?;
    let desk = Desk::open(Start {
        data: &places.data,
        temp: &places.temp,
        base,
        home: &home,
        env: env::vars_os().collect(),
        program: program.clone(),
        hub: Hub::new(build, now()),
        inbox,
    })?;
    let tools = listen(&places.temp.join(TOOLS))?;
    let info = json!({
        "pid": std::process::id(),
        "build": desk.hub.build,
        "protocol": PROTOCOL,
        "at": now(),
    });
    write_atomic(&places.info, &info.to_string())?;
    Ok((desk, tools))
}

fn serve(data: &Path) -> Outcome<()> {
    let token = read_token()?;
    create_dir(data)?;
    let socket = data.join("daemon.sock");
    let Some((lock, windows)) = claim(data, &socket)? else {
        return Ok(());
    };
    let places = Places {
        data: data.to_owned(),
        socket,
        info: data.join("daemon.json"),
        temp: temporary()?,
    };
    let (inbox, steps) = mpsc::channel::<Step>();
    let (mut desk, tools) = open(&places, inbox.clone()).inspect_err(|_| places.clear())?;
    let mut signals = Signals::new([SIGTERM, SIGINT, SIGHUP])?;
    let stopping = inbox.clone();
    thread::spawn(move || {
        for _ in &mut signals {
            stopping.send(Box::new(Desk::close)).ok();
        }
    });
    thread::spawn(sweep);
    desk.begin();
    let (writing, written) = mpsc::channel();
    let door = Door {
        token: token.into(),
        inbox: inbox.clone(),
        writing,
    };
    thread::spawn(move || accept(&windows, move |stream| door.converse(stream)));
    thread::spawn(move || accept(&tools, move |stream| answer_tool(&inbox, stream)));
    desk.serve(&steps);
    places.clear();
    written.try_iter().for_each(drop);
    for _ in 0..desk.dismiss() {
        if written.recv_timeout(FAREWELL).is_err() {
            break;
        }
    }
    drop(lock);
    Ok(())
}

pub fn run(data: &Path) -> ExitCode {
    match serve(data) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{} {error}", jiff::Timestamp::now());
            ExitCode::FAILURE
        }
    }
}
