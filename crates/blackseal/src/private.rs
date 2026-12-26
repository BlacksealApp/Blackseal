use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs,
    io::{self, Read, Write},
    net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{ChildStdout, Command, ExitCode, Stdio},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    thread,
};

#[cfg(unix)]
use rustix::process::{Pid, Signal, kill_process};
use serde_json::{Map, Value};
use ureq::{
    Agent, config::AutoHeaderValue, unversioned::resolver::DefaultResolver,
    unversioned::transport as wire,
};

use crate::{
    ipc::{LocalListener, LocalStream},
    process::{Env, hide_window},
};
use wire::{Buffers as _, Connector as _};

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const HEAD_LIMIT: usize = 64 * 1024;
const FORWARDED: [&str; 6] = [
    "accept",
    "content-type",
    "mcp-session-id",
    "mcp-protocol-version",
    "last-event-id",
    "authorization",
];
const RETURNED: [&str; 4] = [
    "content-type",
    "mcp-session-id",
    "mcp-protocol-version",
    "retry-after",
];

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(crate) fn entropy<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    #[cfg(unix)]
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    #[cfg(windows)]
    getrandom::fill(&mut bytes).map_err(|error| io::Error::other(error.to_string()))?;
    Ok(bytes)
}

fn secret() -> io::Result<String> {
    Ok(entropy::<24>()?
        .iter()
        .filter_map(|byte| ALPHABET.get(usize::from(byte & 63)))
        .map(|byte| char::from(*byte))
        .collect())
}

fn pump(from: &mut impl Read, to: &mut impl Write) -> io::Result<()> {
    let mut buffer = vec![0; 16 * 1024];
    loop {
        let read = match from.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        to.write_all(buffer.get(..read).unwrap_or_default())?;
        to.flush()?;
    }
}

#[derive(Default)]
struct Slot {
    closed: bool,
    stream: Option<TcpStream>,
}

type Upstream = Arc<Mutex<Slot>>;

fn hang_up(upstream: &Upstream) {
    let mut slot = lock(upstream);
    slot.closed = true;
    if let Some(stream) = slot.stream.take() {
        let _ = stream.shutdown(Shutdown::Both);
    }
}

#[cfg(unix)]
type ChildId = Pid;
#[cfg(windows)]
type ChildId = u32;

#[cfg(unix)]
fn child_id(child: &std::process::Child) -> ChildId {
    Pid::from_child(child)
}

#[cfg(windows)]
fn child_id(child: &std::process::Child) -> ChildId {
    child.id()
}

#[cfg(unix)]
fn stop_child(id: ChildId) {
    let _ = kill_process(id, Signal::TERM);
}

#[cfg(windows)]
fn stop_child(id: ChildId) {
    let _ = crate::process::terminate_pid(id);
}

enum Open {
    Child(LocalStream, ChildId),
    Request(TcpStream, Upstream),
}

impl Open {
    fn close(&self) {
        match self {
            Self::Child(socket, child) => {
                let _ = socket.shutdown(Shutdown::Both);
                stop_child(*child);
            }
            Self::Request(client, upstream) => {
                hang_up(upstream);
                let _ = client.shutdown(Shutdown::Both);
            }
        }
    }
}

#[derive(Default)]
struct Active {
    stopped: AtomicBool,
    open: Mutex<(u64, BTreeMap<u64, Open>)>,
}

impl Active {
    fn add(&self, open: Open) -> u64 {
        let mut all = lock(&self.open);
        if self.stopped.load(Ordering::SeqCst) {
            open.close();
        }
        all.0 += 1;
        let id = all.0;
        all.1.insert(id, open);
        id
    }

    fn remove(&self, id: u64) {
        lock(&self.open).1.remove(&id);
    }
}

enum Address {
    Socket(PathBuf),
    Port(u16),
}

pub struct Server {
    active: Arc<Active>,
    address: Address,
}

impl Drop for Server {
    fn drop(&mut self) {
        {
            let all = lock(&self.active.open);
            self.active.stopped.store(true, Ordering::SeqCst);
            all.1.values().for_each(Open::close);
        }
        match &self.address {
            Address::Socket(path) => {
                let _ = LocalStream::connect(path);
                let _ = fs::remove_file(path);
            }
            Address::Port(port) => {
                let _ = TcpStream::connect((Ipv4Addr::LOCALHOST, *port));
            }
        }
    }
}

fn text(value: &Value) -> String {
    value
        .as_str()
        .map_or_else(|| value.to_string(), str::to_owned)
}

#[derive(Clone)]
struct Program {
    command: String,
    args: Vec<String>,
    cwd: PathBuf,
    env: Env,
}

fn relay_child(program: &Program, socket: LocalStream, active: &Active) -> io::Result<()> {
    let mut command = Command::new(&program.command);
    command
        .args(&program.args)
        .current_dir(&program.cwd)
        .env_clear()
        .envs(&program.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    hide_window(&mut command);
    let mut child = command.spawn()?;
    let id = active.add(Open::Child(socket.try_clone()?, child_id(&child)));
    let mut input = child.stdin.take();
    let mut reading = socket.try_clone()?;
    thread::spawn(move || {
        if let Some(input) = &mut input {
            let _ = pump(&mut reading, input);
        }
    });
    let mut output: Option<ChildStdout> = child.stdout.take();
    let mut writing = socket;
    if let Some(output) = &mut output {
        let _ = pump(output, &mut writing);
    }
    let _ = writing.shutdown(Shutdown::Both);
    active.remove(id);
    stop_child(child_id(&child));
    child.wait()?;
    Ok(())
}

fn stdio(program: Program, path: &Path) -> io::Result<Server> {
    let listener = LocalListener::bind(path)?;
    let active = Arc::new(Active::default());
    let shared = Arc::clone(&active);
    thread::spawn(move || {
        loop {
            let socket = listener.accept();
            if shared.stopped.load(Ordering::SeqCst) {
                break;
            }
            let Ok(socket) = socket else { continue };
            let (program, shared) = (program.clone(), Arc::clone(&shared));
            thread::spawn(move || relay_child(&program, socket, &shared));
        }
    });
    Ok(Server {
        active,
        address: Address::Socket(path.to_owned()),
    })
}

pub fn relay(path: &Path) -> ExitCode {
    let Ok(mut socket) = LocalStream::connect(path) else {
        return ExitCode::FAILURE;
    };
    let Ok(mut sending) = socket.try_clone() else {
        return ExitCode::FAILURE;
    };
    thread::spawn(move || {
        let _ = pump(&mut io::stdin().lock(), &mut sending);
        let _ = sending.shutdown(Shutdown::Write);
    });
    match pump(&mut socket, &mut io::stdout().lock()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}

#[derive(Debug)]
struct Dial(Arc<Mutex<Slot>>);

impl std::fmt::Debug for Slot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Slot")
            .field("closed", &self.closed)
            .finish_non_exhaustive()
    }
}

struct Plain {
    stream: TcpStream,
    buffers: wire::LazyBuffers,
}

impl std::fmt::Debug for Plain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Plain").finish_non_exhaustive()
    }
}

impl wire::Connector for Dial {
    type Out = Plain;

    fn connect(
        &self,
        details: &wire::ConnectionDetails,
        _: Option<()>,
    ) -> Result<Option<Plain>, ureq::Error> {
        let addresses: Vec<SocketAddr> = details.addrs.iter().copied().collect();
        let stream = TcpStream::connect(addresses.as_slice())?;
        stream.set_nodelay(true)?;
        let mut slot = lock(&self.0);
        if slot.closed {
            return Err(io::Error::from(io::ErrorKind::ConnectionAborted).into());
        }
        slot.stream = Some(stream.try_clone()?);
        let buffers = wire::LazyBuffers::new(
            details.config.input_buffer_size(),
            details.config.output_buffer_size(),
        );
        Ok(Some(Plain { stream, buffers }))
    }
}

impl wire::Transport for Plain {
    fn buffers(&mut self) -> &mut dyn wire::Buffers {
        &mut self.buffers
    }

    fn transmit_output(&mut self, amount: usize, _: wire::NextTimeout) -> Result<(), ureq::Error> {
        let output = self.buffers.output().get(..amount).unwrap_or_default();
        Ok(self.stream.write_all(output)?)
    }

    fn await_input(&mut self, _: wire::NextTimeout) -> Result<bool, ureq::Error> {
        let read = self.stream.read(self.buffers.input_append_buf())?;
        self.buffers.input_appended(read);
        Ok(read > 0)
    }

    fn is_open(&mut self) -> bool {
        true
    }
}

fn agent(upstream: &Upstream) -> Agent {
    let config = Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .max_redirects_will_error(false)
        .max_idle_connections(0)
        .proxy(None)
        .user_agent(AutoHeaderValue::None)
        .accept(AutoHeaderValue::None)
        .accept_encoding(AutoHeaderValue::None)
        .build();
    let connector = Dial(Arc::clone(upstream)).chain(wire::RustlsConnector::default());
    Agent::with_parts(config, connector, DefaultResolver::default())
}

struct Request {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Request {
    fn values(&self, name: &str) -> impl Iterator<Item = &str> {
        self.headers
            .iter()
            .filter(move |(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    fn header(&self, name: &str) -> Option<String> {
        let value = if matches!(name, "content-type" | "authorization") {
            self.values(name).next().unwrap_or_default().to_owned()
        } else {
            self.values(name).collect::<Vec<_>>().join(", ")
        };
        (!value.is_empty()).then_some(value)
    }
}

fn invalid() -> io::Error {
    io::Error::from(io::ErrorKind::InvalidData)
}

fn fill(from: &mut impl Read, into: &mut Vec<u8>) -> io::Result<()> {
    let mut buffer = [0; 8192];
    let read = from.read(&mut buffer)?;
    if read == 0 {
        return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
    }
    into.extend_from_slice(buffer.get(..read).unwrap_or_default());
    Ok(())
}

fn head(pending: &[u8]) -> io::Result<Option<(usize, Request)>> {
    let mut headers = [httparse::EMPTY_HEADER; 100];
    let mut parsed = httparse::Request::new(&mut headers);
    let httparse::Status::Complete(used) = parsed.parse(pending).map_err(|_| invalid())? else {
        return Ok(None);
    };
    let request = Request {
        method: parsed.method.unwrap_or_default().to_owned(),
        path: parsed.path.unwrap_or_default().to_owned(),
        headers: parsed
            .headers
            .iter()
            .map(|header| {
                let value = header.value.iter().map(|byte| char::from(*byte)).collect();
                (header.name.to_ascii_lowercase(), value)
            })
            .collect(),
        body: Vec::new(),
    };
    Ok(Some((used, request)))
}

fn chunked(client: &mut impl Read, mut pending: Vec<u8>) -> io::Result<Vec<u8>> {
    let mut body = Vec::new();
    loop {
        match httparse::parse_chunk_size(&pending).map_err(|_| invalid())? {
            httparse::Status::Complete((_, 0)) => return Ok(body),
            httparse::Status::Complete((start, size)) => {
                let size = usize::try_from(size).map_err(|_| invalid())?;
                let end = start.checked_add(size).and_then(|end| end.checked_add(2));
                let end = end.ok_or_else(invalid)?;
                while pending.len() < end {
                    fill(client, &mut pending)?;
                }
                body.extend_from_slice(pending.get(start..end - 2).unwrap_or_default());
                pending.drain(..end);
            }
            httparse::Status::Partial => fill(client, &mut pending)?,
        }
    }
}

fn receive(client: &mut TcpStream) -> io::Result<Request> {
    let mut pending = Vec::new();
    let (used, mut request) = loop {
        fill(client, &mut pending)?;
        if let Some(found) = head(&pending)? {
            break found;
        }
        if pending.len() > HEAD_LIMIT {
            return Err(invalid());
        }
    };
    pending.drain(..used);
    if request
        .header("expect")
        .is_some_and(|value| value.eq_ignore_ascii_case("100-continue"))
    {
        client.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
    }
    let encoding = request.header("transfer-encoding").unwrap_or_default();
    if encoding.to_ascii_lowercase().contains("chunked") {
        request.body = chunked(client, pending)?;
    } else if let Some(length) = request.header("content-length") {
        let length: usize = length.trim().parse().map_err(|_| invalid())?;
        while pending.len() < length {
            fill(client, &mut pending)?;
        }
        pending.truncate(length);
        request.body = pending;
    }
    Ok(request)
}

#[derive(Clone)]
struct Target {
    url: String,
    path: String,
    headers: Vec<(String, String)>,
}

impl Target {
    fn headers(&self, request: &Request) -> Vec<(String, String)> {
        let mut headers: Vec<(String, String)> = FORWARDED
            .iter()
            .filter_map(|name| Some(((*name).to_owned(), request.header(name)?)))
            .collect();
        for (name, value) in &self.headers {
            headers.retain(|(known, _)| !known.eq_ignore_ascii_case(name));
            headers.push((name.clone(), value.clone()));
        }
        headers
    }

    fn send(
        &self,
        request: &Request,
        agent: &Agent,
    ) -> Result<ureq::http::Response<ureq::Body>, ureq::Error> {
        let headers = self.headers(request);
        if request.method == "POST" {
            let call = headers
                .iter()
                .fold(agent.post(&self.url), |call, (name, value)| {
                    call.header(name, value)
                });
            return call.send(request.body.as_slice());
        }
        let call = if request.method == "GET" {
            agent.get(&self.url)
        } else {
            agent.delete(&self.url)
        };
        let call = headers
            .iter()
            .fold(call, |call, (name, value)| call.header(name, value));
        if request.body.is_empty() {
            call.call()
        } else {
            call.force_send_body().send(request.body.as_slice())
        }
    }
}

fn refuse(client: &mut TcpStream, status: &str) -> io::Result<()> {
    write!(
        client,
        "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
}

fn answer(client: &mut TcpStream, response: ureq::http::Response<ureq::Body>) -> io::Result<()> {
    let status = response.status();
    let bodyless = matches!(status.as_u16(), 204 | 304);
    let mut head = format!(
        "HTTP/1.1 {} {}\r\n",
        status.as_u16(),
        status.canonical_reason().unwrap_or("")
    )
    .into_bytes();
    for name in RETURNED {
        let mut values = response
            .headers()
            .get_all(name)
            .iter()
            .map(ureq::http::HeaderValue::as_bytes);
        let Some(mut value) = values.next().map(<[u8]>::to_vec) else {
            continue;
        };
        if name != "content-type" && name != "retry-after" {
            for more in values {
                value.extend_from_slice(b", ");
                value.extend_from_slice(more);
            }
        }
        head.extend_from_slice(name.as_bytes());
        head.extend_from_slice(b": ");
        head.extend_from_slice(&value);
        head.extend_from_slice(b"\r\n");
    }
    if !bodyless {
        head.extend_from_slice(b"Transfer-Encoding: chunked\r\n");
    }
    head.extend_from_slice(b"Connection: close\r\n\r\n");
    client.write_all(&head)?;
    if bodyless {
        return Ok(());
    }
    let mut body = response.into_body().into_reader();
    let mut buffer = vec![0; 16 * 1024];
    loop {
        let read = body.read(&mut buffer)?;
        if read == 0 {
            return client.write_all(b"0\r\n\r\n");
        }
        let mut chunk = format!("{read:x}\r\n").into_bytes();
        chunk.extend_from_slice(buffer.get(..read).unwrap_or_default());
        chunk.extend_from_slice(b"\r\n");
        client.write_all(&chunk)?;
    }
}

fn forward(client: &mut TcpStream, target: &Target, upstream: &Upstream) -> io::Result<()> {
    let request = receive(client)?;
    if request.path != target.path
        || request.header("origin").is_some()
        || !matches!(request.method.as_str(), "GET" | "POST" | "DELETE")
    {
        return refuse(client, "403 Forbidden");
    }
    let mut watched = client.try_clone()?;
    let gone = Arc::clone(upstream);
    thread::spawn(move || {
        let _ = io::copy(&mut watched, &mut io::sink());
        hang_up(&gone);
    });
    match target.send(&request, &agent(upstream)) {
        Ok(response) => answer(client, response),
        Err(ureq::Error::Http(_) | ureq::Error::BadUri(_)) => refuse(client, "502 Bad Gateway"),
        Err(_) => Ok(()),
    }
}

fn serve(mut client: TcpStream, target: &Target, active: &Active) -> io::Result<()> {
    client.set_nodelay(true)?;
    let upstream = Upstream::default();
    let id = active.add(Open::Request(client.try_clone()?, Arc::clone(&upstream)));
    let result = forward(&mut client, target, &upstream);
    let _ = client.shutdown(Shutdown::Both);
    hang_up(&upstream);
    active.remove(id);
    result
}

fn http(mut target: Target, id: &str) -> io::Result<Server> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let port = listener.local_addr()?.port();
    target.path = format!("/{id}");
    let active = Arc::new(Active::default());
    let shared = Arc::clone(&active);
    thread::spawn(move || {
        for client in listener.incoming() {
            if shared.stopped.load(Ordering::SeqCst) {
                break;
            }
            let Ok(client) = client else { continue };
            let (target, shared) = (target.clone(), Arc::clone(&shared));
            thread::spawn(move || serve(client, &target, &shared));
        }
    });
    Ok(Server {
        active,
        address: Address::Port(port),
    })
}

pub fn protect(
    config: &Value,
    temp: &Path,
    cwd: &Path,
    env: &Env,
    program: &Path,
) -> io::Result<(Value, Server)> {
    let id = secret()?;
    let url = config
        .get("url")
        .and_then(Value::as_str)
        .filter(|url| !url.is_empty());
    let Some(url) = url else {
        let socket = temp.join(&id);
        let mut env = env.clone();
        if let Some(own) = config.get("env").and_then(Value::as_object) {
            env.extend(
                own.iter()
                    .map(|(k, v)| (OsString::from(k), OsString::from(text(v)))),
            );
        }
        let child = Program {
            command: config.get("command").map_or_default(text),
            args: config
                .get("args")
                .and_then(Value::as_array)
                .map_or_default(|args| args.iter().map(text).collect()),
            cwd: cwd.to_owned(),
            env,
        };
        let server = stdio(child, &socket)?;
        let relay = serde_json::json!({
            "command": program.to_string_lossy(),
            "args": ["relay", socket.to_string_lossy()],
            "env": {},
        });
        return Ok((relay, server));
    };
    let headers = ["headers", "http_headers"]
        .iter()
        .find_map(|key| config.get(*key).and_then(Value::as_object));
    let target = Target {
        url: url.to_owned(),
        path: String::new(),
        headers: headers
            .into_iter()
            .flatten()
            .map(|(name, value)| (name.clone(), text(value)))
            .collect(),
    };
    let server = http(target, &id)?;
    let port = match server.address {
        Address::Port(port) => port,
        Address::Socket(_) => 0,
    };
    let mut local = Map::new();
    let address = Value::from(format!("http://127.0.0.1:{port}/{id}"));
    for (key, value) in [
        ("type", config.get("type").cloned()),
        ("url", Some(address)),
        (
            "bearer_token_env_var",
            config.get("bearer_token_env_var").cloned(),
        ),
    ] {
        if let Some(value) = value {
            local.insert(key.to_owned(), value);
        }
    }
    Ok((Value::Object(local), server))
}
