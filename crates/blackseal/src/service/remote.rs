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
        workers: &super::peers::WorkerHub,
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
        let hub = workers.clone();
        thread::spawn(move || accept_loop(&listener, &stop, &sender, &hub));
        self.stop = Some(flag);
        self.bound = Some(actual);
        Ok(())
    }
}

fn accept_loop(
    listener: &TcpListener,
    stop: &Arc<AtomicBool>,
    inbox: &Sender<Step>,
    workers: &super::peers::WorkerHub,
) {
    while !stop.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((stream, _)) => {
                let sender = inbox.clone();
                let flag = Arc::clone(stop);
                let hub = workers.clone();
                thread::spawn(move || converse(stream, &sender, &flag, &hub));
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

enum Admitted {
    Client(u64),
    HandedOff,
    Refused,
}

fn admit(
    stream: &mut TcpStream,
    inbox: &Sender<Step>,
    workers: &super::peers::WorkerHub,
    message: &str,
) -> Admitted {
    let Ok(message) = serde_json::from_str::<Value>(message) else {
        return Admitted::Refused;
    };
    if let Some(peer) = message.get("peer") {
        super::peers::serve(stream, inbox, peer);
        return Admitted::Refused;
    }
    if let Some(worker) = message.get("worker") {
        let peer_addr = stream
            .peer_addr()
            .map_or_default(|sock| sock.ip().to_canonical().to_string());
        super::peers::serve_worker_control(stream, inbox, workers, &peer_addr, worker);
        return Admitted::Refused;
    }
    if let Some(accept) = message.get("workerAccept") {
        return if super::peers::serve_worker_accept(stream, inbox, workers, accept) {
            Admitted::HandedOff
        } else {
            Admitted::Refused
        };
    }
    let Some(token) = message.pointer("/hello/token").and_then(Value::as_str) else {
        return Admitted::Refused;
    };
    if check_token(inbox, token) {
        if stream.set_read_timeout(Some(LOOK_AGAIN)).is_err() {
            return Admitted::Refused;
        }
        return join(stream, inbox).map_or(Admitted::Refused, Admitted::Client);
    }
    crate::wire::send(stream, &json!({ "refused": REFUSED }));
    Admitted::Refused
}

fn converse(
    mut stream: TcpStream,
    inbox: &Sender<Step>,
    stop: &AtomicBool,
    workers: &super::peers::WorkerHub,
) {
    stream.set_nonblocking(false).ok();
    stream.set_nodelay(true).ok();
    let mut frames = Frames::new(MAX_FRAME);
    let mut known = None;
    let mut handed_off = false;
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
                match admit(&mut stream, inbox, workers, message) {
                    Admitted::Client(id) => {
                        known = Some(id);
                        return true;
                    }
                    Admitted::HandedOff => {
                        handed_off = true;
                        return false;
                    }
                    Admitted::Refused => return false,
                }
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
    if !handed_off {
        stream.shutdown(Shutdown::Both).ok();
    }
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
        let prev_bound = self.remote_api.running().map(str::to_owned);
        if !enabled {
            self.workers.disconnect_all();
        }
        if let Err(error) =
            self.remote_api
                .ensure(enabled, &host, port, &self.inbox, &self.workers)
        {
            eprintln!("remote api: {error}");
        }
        if enabled && prev_bound.is_some() && prev_bound.as_deref() != self.remote_api.running() {
            self.workers.disconnect_all();
        }
    }

    pub(super) fn rotate_remote_token(&mut self) -> Value {
        let token = new_token();
        let hash = hash_token(&token);
        self.store.state.insert("remoteTokenHash".into(), hash.into());
        self.workers.disconnect_all();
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

    #[test]
    fn real_desk_remote_converse_runs_reverse_worker_and_revokes_on_rotate() {
        use std::path::PathBuf;
        use crate::store::create_dir;
        use super::super::{Start, hub::Hub, peers, text};

        let stamp = format!("bs-real-rev-{}", super::super::uuid());
        let base = std::env::temp_dir().join(&stamp);
        let data = base.join("data");
        let temp = base.join("temp");
        let home = base.join("home");
        let work = base.join("work");
        let local = base.join("local");
        for dir in [&data, &temp, &home, &work, &local] {
            create_dir(dir).unwrap();
        }

        let (inbox, rx) = mpsc::channel::<Step>();
        let mut desk = Desk::open(Start {
            data: &data,
            temp: &temp,
            base: &base,
            home: &home,
            env: std::env::vars_os().collect(),
            program: PathBuf::from("blackseal"),
            hub: Hub::new("test".into(), 0),
            inbox: inbox.clone(),
        })
        .unwrap();

        let rotated = desk.rotate_remote_token();
        let token = text(&rotated, "token").to_owned();
        let workers = desk.workers.clone();
        desk.store.state.insert("remoteEnabled".into(), true.into());
        desk.store.state.insert("remoteHost".into(), "127.0.0.1".into());
        desk.store.state.insert("remotePort".into(), 0.into());
        let mut remote_api = RemoteApi::default();
        remote_api
            .ensure(true, "127.0.0.1", 0, &inbox, &workers)
            .unwrap();
        let addr = remote_api.running().unwrap().to_owned();

        let stop = Arc::new(AtomicBool::new(false));
        let pump_stop = Arc::clone(&stop);
        let pump = thread::spawn(move || {
            while !pump_stop.load(Ordering::Relaxed) {
                match rx.recv_timeout(Duration::from_millis(20)) {
                    Ok(step) => step(&mut desk),
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            desk
        });

        let mut bad_sock = TcpStream::connect(&addr).unwrap();
        bad_sock.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let bad_req = json!({
            "worker": {
                "token": new_token(),
                "id": "bad",
                "name": "Bad",
                "info": {},
            }
        });
        assert!(crate::wire::send(&mut bad_sock, &bad_req));
        let mut bad_reply = String::new();
        bad_sock.read_to_string(&mut bad_reply).unwrap();
        assert!(bad_reply.contains("\"ok\":false"));

        let handle = peers::start_worker(peers::WorkerConfig {
            addr: addr.clone(),
            token: token.clone(),
            data_dir: data.clone(),
            work_dir: work.clone(),
            max_jobs: 2,
            id: "real-win-1".into(),
            name: "REAL-WIN".into(),
        });

        let mut target = None;
        for _ in 0..100 {
            if let Ok(found) = peers::find_target(&data, &workers, "REAL-WIN") {
                target = Some(found);
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let target = target.expect("worker must register via real remote::converse");
        assert!(target.is_worker());

        let info = peers::peer_rpc(&target, "info", json!({}), peers::CONNECT_TIMEOUT).unwrap();
        assert_eq!(info.get("execEnabled"), Some(&Value::Bool(true)));
        assert_eq!(info.get("approval").and_then(Value::as_str), Some("auto"));

        let payload: Vec<u8> = (0..300_000usize).map(|i| (i % 251) as u8).collect();
        let src = local.join("frame.png");
        std::fs::write(&src, &payload).unwrap();
        let up = peers::peer_put_file(&target, &src, "shot/frame.png", &home.to_string_lossy(), &[]).unwrap();
        assert_eq!(up.get("bytes").and_then(Value::as_u64), Some(payload.len() as u64));

        let dst = local.join("frame_back.png");
        let down = peers::peer_get_file(&target, "shot/frame.png", &dst, &home.to_string_lossy(), &[]).unwrap();
        assert_eq!(down.get("bytes").and_then(Value::as_u64), Some(payload.len() as u64));
        assert_eq!(std::fs::read(&dst).unwrap(), payload);

        let started = peers::peer_rpc(
            &target,
            "run",
            json!({ "command": "echo real-converse-ok", "cwd": "shot", "label": "real" }),
            peers::RPC_TIMEOUT,
        )
        .unwrap();
        let job_id = text(&started, "id").to_owned();
        let mut state = String::new();
        for _ in 0..60 {
            let status = peers::peer_rpc(&target, "status", json!({ "jobId": job_id }), peers::RPC_TIMEOUT).unwrap();
            state = text(&status, "state").to_owned();
            if state != "running" {
                assert!(text(&status, "stdout").contains("real-converse-ok"));
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(state, "succeeded");

        let (done_tx, done_rx) = mpsc::channel();
        inbox
            .send(Box::new(move |desk| {
                desk.rotate_remote_token();
                done_tx.send(()).ok();
            }))
            .unwrap();
        done_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        assert!(peers::find_target(&data, &workers, "REAL-WIN").is_err());

        handle.stop();
        remote_api.stop();
        stop.store(true, Ordering::Relaxed);
        let _ = pump.join().unwrap();
        std::fs::remove_dir_all(&base).ok();
    }
}
