use std::{
    io::{self, Read, Write},
    net::{Shutdown, TcpListener, TcpStream},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender},
    },
    thread,
    time::{Duration, Instant},
};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{Desk, Step, bots, hub::Line};
use crate::{
    store::random,
    wire::{Frames, MAX_FRAME},
};

const TOKEN_PREFIX: &str = "bsr_";
const DEFAULT_HOST: &str = "0.0.0.0";
const DEFAULT_PORT: u16 = 48195;
const HELLO: Duration = Duration::from_secs(5);
const LOOK_AGAIN: Duration = Duration::from_secs(5);
const POLL_WAIT: Duration = Duration::from_millis(100);
const REFUSED: &str = "Invalid remote daemon token.";

pub(super) fn new_token() -> String {
    format!(
        "{TOKEN_PREFIX}{:016x}{:016x}{:016x}",
        random(),
        random(),
        random()
    )
}

pub(super) fn hash_token(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn same_digest(left: &str, right: &str) -> bool {
    !left.is_empty() && !right.is_empty() && Sha256::digest(left) == Sha256::digest(right)
}

#[derive(Default)]
pub(super) struct RemoteApi {
    stop: Option<Arc<AtomicBool>>,
    bound: Option<String>,
}

impl RemoteApi {
    pub(super) fn running(&self) -> Option<&str> {
        self.bound.as_deref()
    }

    pub(super) fn stop(&mut self) {
        if let Some(flag) = self.stop.take() {
            flag.store(true, Ordering::Relaxed);
        }
        self.bound = None;
    }

    pub(super) fn ensure(
        &mut self,
        enabled: bool,
        host: &str,
        port: u16,
        inbox: &Sender<Step>,
    ) -> io::Result<()> {
        if !enabled {
            self.stop();
            return Ok(());
        }
        let addr = format!("{host}:{port}");
        if self.bound.as_deref() == Some(addr.as_str()) {
            return Ok(());
        }
        self.stop();
        let listener = TcpListener::bind(&addr)?;
        listener.set_nonblocking(true)?;
        let actual = listener
            .local_addr()
            .map_or_else(|_| addr.clone(), |sock| sock.to_string());
        let flag = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&flag);
        let sender = inbox.clone();
        thread::spawn(move || accept_loop(&listener, &stop, &sender));
        self.stop = Some(flag);
        self.bound = Some(actual);
        Ok(())
    }
}

fn accept_loop(listener: &TcpListener, stop: &Arc<AtomicBool>, inbox: &Sender<Step>) {
    while !stop.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((stream, _)) => {
                let sender = inbox.clone();
                let flag = Arc::clone(stop);
                thread::spawn(move || converse(stream, &sender, &flag));
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(POLL_WAIT);
            }
            Err(_) => {
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                thread::sleep(POLL_WAIT);
            }
        }
    }
}

fn waited(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
    )
}

fn write_lines(mut stream: TcpStream, lines: &Receiver<Line>) {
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

pub(super) fn check_token(inbox: &Sender<Step>, token: &str) -> bool {
    if !token.starts_with(TOKEN_PREFIX) || token.len() < 20 {
        return false;
    }
    let hashed = hash_token(token);
    let (done, reply) = mpsc::channel();
    if inbox
        .send(Box::new(move |desk| {
            let stored = desk
                .store
                .state
                .get("remoteTokenHash")
                .and_then(Value::as_str)
                .unwrap_or_default();
            done.send(same_digest(stored, &hashed)).ok();
        }))
        .is_err()
    {
        return false;
    }
    reply.recv_timeout(HELLO).unwrap_or(false)
}

fn join(stream: &TcpStream, inbox: &Sender<Step>) -> Option<u64> {
    let (out, lines) = mpsc::channel();
    let (joined, serial) = mpsc::channel();
    let writer = stream.try_clone().ok()?;
    thread::spawn(move || write_lines(writer, &lines));
    inbox
        .send(Box::new(move |desk| {
            joined.send(desk.join(out)).ok();
        }))
        .ok()?;
    serial.recv().ok()
}

fn admit(stream: &mut TcpStream, inbox: &Sender<Step>, message: &str) -> Option<u64> {
    let message: Value = serde_json::from_str(message).ok()?;
    if let Some(peer) = message.get("peer") {
        super::peers::serve(stream, inbox, peer);
        return None;
    }
    let token = message.pointer("/hello/token").and_then(Value::as_str)?;
    if check_token(inbox, token) {
        stream.set_read_timeout(Some(LOOK_AGAIN)).ok()?;
        return join(stream, inbox);
    }
    crate::wire::send(stream, &json!({ "refused": REFUSED }));
    None
}

fn converse(mut stream: TcpStream, inbox: &Sender<Step>, stop: &AtomicBool) {
    stream.set_nonblocking(false).ok();
    stream.set_nodelay(true).ok();
    let mut frames = Frames::new(MAX_FRAME);
    let mut known = None;
    let until = Instant::now() + HELLO;
    let mut chunk = vec![0; 64 * 1024];
    while !stop.load(Ordering::Relaxed) {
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
                known = admit(&mut stream, inbox, message);
                return known.is_some();
            };
            let Ok(message) = serde_json::from_str::<Value>(message) else {
                return false;
            };
            inbox
                .send(Box::new(move |desk| desk.receive(client, &message)))
                .is_ok()
        });
        if !open {
            break;
        }
    }
    if let Some(client) = known {
        inbox.send(Box::new(move |desk| desk.part(client))).ok();
    }
    stream.shutdown(Shutdown::Both).ok();
}

fn is_wildcard(host: &str) -> bool {
    matches!(host, "0.0.0.0" | "::")
}

fn display_addr(bound: Option<&str>, host: &str, port: u16, lan_ip: Option<&str>) -> String {
    if is_wildcard(host)
        && let Some(ip) = lan_ip
    {
        return format!("{ip}:{port}");
    }
    bound.map_or_else(|| format!("{host}:{port}"), str::to_owned)
}

impl Desk {
    pub(super) fn remote_api_addr(&self) -> (bool, String, u16) {
        let enabled = self.on("remoteEnabled");
        let host = self
            .store
            .state
            .get("remoteHost")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|raw| !raw.is_empty())
            .and_then(bots::valid_host)
            .unwrap_or_else(|| DEFAULT_HOST.to_owned());
        let port = bots::valid_port(self.store.state.get("remotePort")).unwrap_or(DEFAULT_PORT);
        (enabled, host, port)
    }

    pub(super) fn sync_remote_api(&mut self) {
        let (enabled, host, port) = self.remote_api_addr();
        if let Err(error) = self.remote_api.ensure(enabled, &host, port, &self.inbox) {
            eprintln!("remote api: {error}");
        }
    }

    pub(super) fn rotate_remote_token(&mut self) -> Value {
        let token = new_token();
        let hash = hash_token(&token);
        self.store.state.insert("remoteTokenHash".into(), hash.into());
        self.save();
        let (enabled, host, port) = self.remote_api_addr();
        let lan = super::mobile::lan_ip();
        let addr = display_addr(self.remote_api.running(), &host, port, lan.as_deref());
        let wifi_addr = (is_wildcard(&host) || lan.as_deref() == Some(host.as_str()))
            .then(|| lan.as_deref().map(|ip| format!("{ip}:{port}")))
            .flatten();
        json!({
            "token": token,
            "addr": addr,
            "wifiAddr": wifi_addr,
            "host": host,
            "port": port,
            "enabled": enabled,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_token_round_trips_hash_only() {
        let token = new_token();
        assert!(token.starts_with(TOKEN_PREFIX));
        let hashed = hash_token(&token);
        assert_ne!(hashed, token);
        assert_eq!(hashed.len(), 64);
        assert!(same_digest(&hashed, &hash_token(&token)));
        assert!(!same_digest(&hashed, &hash_token(&new_token())));
    }

    #[test]
    fn valid_host_and_port_reuse_bot_guards() {
        assert_eq!(DEFAULT_HOST, "0.0.0.0");
        assert_eq!(bots::valid_host(""), Some("127.0.0.1".to_owned()));
        assert_eq!(bots::valid_host("100.64.0.2"), Some("100.64.0.2".to_owned()));
        assert_eq!(bots::valid_port(Some(&json!(48195))), Some(48195));
        assert_eq!(bots::valid_port(Some(&json!(80))), None);
    }

    #[test]
    fn display_addr_uses_lan_ip_for_wildcard_binds() {
        assert_eq!(
            display_addr(Some("0.0.0.0:48195"), "0.0.0.0", 48195, Some("192.168.1.60")),
            "192.168.1.60:48195"
        );
        assert_eq!(
            display_addr(Some("0.0.0.0:48195"), "0.0.0.0", 48195, None),
            "0.0.0.0:48195"
        );
        assert_eq!(
            display_addr(
                Some("100.126.6.53:48195"),
                "100.126.6.53",
                48195,
                Some("192.168.1.60")
            ),
            "100.126.6.53:48195"
        );
    }

    #[test]
    fn write_lines_delivers_large_welcome_on_accepted_stream() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let big = format!("{{\"welcome\":\"{}\"}}", "x".repeat(1_200_000));
        let expected = format!("{big}\n");
        let server = thread::spawn(move || {
            let stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("{error}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream.set_nodelay(true).ok();
            let (tx, rx) = mpsc::channel();
            tx.send(Line::from(big)).unwrap();
            drop(tx);
            write_lines(stream, &rx);
        });
        let mut client = TcpStream::connect(addr).unwrap();
        client.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut got = String::new();
        client.read_to_string(&mut got).unwrap();
        server.join().unwrap();
        assert_eq!(got.len(), expected.len());
        assert_eq!(got, expected);
    }
}
