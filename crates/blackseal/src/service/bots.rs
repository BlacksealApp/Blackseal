use std::{
    collections::BTreeMap,
    io::{self, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Sender},
    },
    thread,
    time::Duration,
};

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::{Answer, Desk, Outcome, Step, fail, text, tools::Caller, uuid};
use crate::{
    agents,
    store::{random, truthy},
    text::trim,
    workspace,
};

pub(super) const TOKEN_PREFIX: &str = "bsb_";
const DEFAULT_HOST: &str = "127.0.0.1";
const DEFAULT_PORT: u16 = 48190;
const MAX_HEADER: usize = 16 * 1024;
const MAX_BODY: usize = 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(10);
const POLL_WAIT: Duration = Duration::from_millis(100);
const MAX_NOTE: usize = 160;
const MAX_REPLY: usize = 12_000;

pub(super) fn new_token() -> String {
    format!("{TOKEN_PREFIX}{:016x}{:016x}{:016x}", random(), random(), random())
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

pub(super) fn valid_host(raw: &str) -> Option<String> {
    let host = trim(raw);
    if host.is_empty() {
        return Some(DEFAULT_HOST.to_owned());
    }
    if host.len() > 128
        || !host
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | ':' | '-'))
    {
        return None;
    }
    Some(host.to_owned())
}

pub(super) fn valid_port(raw: Option<&Value>) -> Option<u16> {
    let value = raw?.as_u64()?;
    let port = u16::try_from(value).ok()?;
    (port >= 1024).then_some(port)
}

fn find_bot_id(state: &Map<String, Value>, token: &str) -> Option<String> {
    if !token.starts_with(TOKEN_PREFIX) || token.len() < 20 {
        return None;
    }
    let hashed = hash_token(token);
    state
        .get("panes")
        .and_then(Value::as_array)?
        .iter()
        .find(|pane| {
            text(pane, "provider") == "bot" && same_digest(text(pane, "botTokenHash"), &hashed)
        })
        .map(|pane| text(pane, "id").to_owned())
        .filter(|id| !id.is_empty())
}

#[derive(Default)]
pub(super) struct BotApi {
    stop: Option<Arc<AtomicBool>>,
    bound: Option<String>,
}

impl BotApi {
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

fn accept_loop(listener: &TcpListener, stop: &AtomicBool, inbox: &Sender<Step>) {
    while !stop.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((stream, _)) => {
                let sender = inbox.clone();
                thread::spawn(move || handle_http(stream, &sender));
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

struct HttpRequest {
    method: String,
    path: String,
    query: String,
    token: String,
    body: Vec<u8>,
}

fn read_http(stream: &mut TcpStream) -> Result<HttpRequest, (u16, &'static str)> {
    stream.set_nonblocking(false).ok();
    stream.set_read_timeout(Some(IO_TIMEOUT)).ok();
    stream.set_write_timeout(Some(IO_TIMEOUT)).ok();
    let mut buf = Vec::new();
    let mut chunk = [0_u8; 4096];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() >= MAX_HEADER {
            return Err((431, "Headers too large"));
        }
        let read = stream.read(&mut chunk).map_err(|_| (400, "Read failed"))?;
        if read == 0 {
            return Err((400, "Empty request"));
        }
        buf.extend_from_slice(chunk.get(..read).unwrap_or_default());
    };
    let head = std::str::from_utf8(buf.get(..head_end).unwrap_or_default())
        .map_err(|_| (400, "Invalid headers"))?;
    let mut lines = head.split("\r\n");
    let first = lines.next().ok_or((400, "Missing request line"))?;
    let mut parts = first.split_whitespace();
    let method = parts.next().ok_or((400, "Missing method"))?.to_owned();
    let target = parts.next().ok_or((400, "Missing target"))?;
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_owned(), q.to_owned()),
        None => (target.to_owned(), String::new()),
    };
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((key, value)) = line.split_once(':') {
            headers.insert(key.trim().to_ascii_lowercase(), value.trim().to_owned());
        }
    }
    let content_len = headers
        .get("content-length")
        .map_or(Ok(0_usize), |val| val.parse::<usize>())
        .map_err(|_| (400, "Invalid Content-Length"))?;
    if content_len > MAX_BODY {
        return Err((413, "Body too large"));
    }
    let token = headers
        .get("authorization")
        .and_then(|val| {
            let (scheme, rest) = val.split_once(' ')?;
            scheme.eq_ignore_ascii_case("bearer").then_some(rest.trim())
        })
        .unwrap_or_default()
        .to_owned();
    let mut body = buf.get(head_end + 4..).unwrap_or_default().to_vec();
    while body.len() < content_len {
        let want = (content_len - body.len()).min(chunk.len());
        let read = stream
            .read(chunk.get_mut(..want).unwrap_or_default())
            .map_err(|_| (400, "Body read failed"))?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(chunk.get(..read).unwrap_or_default());
    }
    body.truncate(content_len);
    Ok(HttpRequest {
        method,
        path,
        query,
        token,
        body,
    })
}

fn write_http(stream: &mut TcpStream, code: u16, reason: &str, body: &Value) {
    let json = body.to_string();
    let response = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
        json.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn parse_body(body: &[u8]) -> Result<Value, (u16, &'static str)> {
    if body.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(body).map_err(|_| (400, "Invalid JSON body"))
}

fn route_to_command(req: &HttpRequest) -> Result<Value, (u16, &'static str)> {
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/v1/health") => Ok(json!({ "op": "health" })),
        ("GET", "/v1/me") => Ok(json!({ "op": "me" })),
        ("GET", "/v1/inbox") => {
            let all = req.query.split('&').any(|pair| pair == "all=1" || pair == "all=true");
            Ok(json!({ "op": "inbox", "all": all }))
        }
        ("POST", "/v1/reply") => {
            let mut body = parse_body(&req.body)?;
            if let Some(map) = body.as_object_mut() {
                map.insert("op".into(), "reply".into());
            }
            Ok(body)
        }
        ("POST", "/v1/status") => {
            let mut body = parse_body(&req.body)?;
            if let Some(map) = body.as_object_mut() {
                map.insert("op".into(), "status".into());
            }
            Ok(body)
        }
        ("POST", "/v1/tools") => {
            let mut body = parse_body(&req.body)?;
            if let Some(map) = body.as_object_mut() {
                map.insert("op".into(), "tool".into());
            }
            Ok(body)
        }
        ("POST", path)
            if path.starts_with("/v1/inbox/") && path.ends_with("/ack") =>
        {
            let id = path
                .trim_start_matches("/v1/inbox/")
                .trim_end_matches("/ack");
            if id.is_empty() || id.contains('/') {
                return Err((404, "Not found"));
            }
            Ok(json!({ "op": "ack", "id": id }))
        }
        _ => Err((404, "Not found")),
    }
}

fn handle_http(mut stream: TcpStream, inbox: &Sender<Step>) {
    let req = match read_http(&mut stream) {
        Ok(req) => req,
        Err((code, msg)) => {
            return write_http(&mut stream, code, msg, &json!({ "error": msg }));
        }
    };
    if req.token.is_empty() {
        return write_http(
            &mut stream,
            401,
            "Unauthorized",
            &json!({ "error": "Missing Bearer token." }),
        );
    }
    let command = match route_to_command(&req) {
        Ok(cmd) => cmd,
        Err((code, msg)) => {
            return write_http(&mut stream, code, msg, &json!({ "error": msg }));
        }
    };
    let (done, result) = mpsc::channel();
    let token = req.token;
    if inbox
        .send(Box::new(move |desk| {
            desk.bot_request(
                &token,
                &command,
                Box::new(move |desk, outcome| {
                    let outcome = outcome.and_then(|value| {
                        desk.store.settle()?;
                        Ok(value)
                    });
                    done.send(outcome).ok();
                }),
            );
        }))
        .is_err()
    {
        return write_http(
            &mut stream,
            503,
            "Service Unavailable",
            &json!({ "error": "Blackseal service stopped." }),
        );
    }
    match result.recv_timeout(IO_TIMEOUT) {
        Ok(Ok(value)) => write_http(&mut stream, 200, "OK", &value),
        Ok(Err(error)) => {
            let text = error.to_string();
            let code = if text == "Invalid bot token." {
                401
            } else {
                400
            };
            let reason = if code == 401 {
                "Unauthorized"
            } else {
                "Bad Request"
            };
            write_http(&mut stream, code, reason, &json!({ "error": text }));
        }
        Err(_) => write_http(
            &mut stream,
            504,
            "Gateway Timeout",
            &json!({ "error": "Request timed out." }),
        ),
    }
}

impl Desk {
    pub(super) fn bot_api_addr(&self) -> (bool, String, u16) {
        let enabled = self.on("botApiEnabled");
        let host = self
            .store
            .state
            .get("botApiHost")
            .and_then(Value::as_str)
            .and_then(valid_host)
            .unwrap_or_else(|| DEFAULT_HOST.to_owned());
        let port = valid_port(self.store.state.get("botApiPort")).unwrap_or(DEFAULT_PORT);
        (enabled, host, port)
    }

    pub(super) fn sync_bot_api(&mut self) {
        let (enabled, host, port) = self.bot_api_addr();
        if let Err(error) = self.bot_api.ensure(enabled, &host, port, &self.inbox) {
            eprintln!("Bot HTTP API could not start on {host}:{port}: {error}");
        }
    }

    pub(super) fn create_bot(&mut self, args: &Value) -> Outcome {
        let raw_name = match text(args, "name") {
            "" => agents::suggest(&self.store.state, None),
            name => name.to_owned(),
        };
        let id = agents::new_id();
        let name = agents::valid_name(&self.store.state, &raw_name, None)?;
        let token = new_token();
        let hash = hash_token(&token);
        let mut pane = Map::new();
        pane.insert("id".into(), id.clone().into());
        pane.insert("name".into(), name.clone().into());
        pane.insert("provider".into(), "bot".into());
        pane.insert("model".into(), "".into());
        pane.insert("roles".into(), self.known_roles(args)?);
        pane.insert("enabled".into(), json!([]));
        pane.insert("cwd".into(), "".into());
        pane.insert("botTokenHash".into(), hash.into());
        pane.insert("botStatus".into(), "offline".into());
        pane.insert("botNote".into(), "".into());
        self.edit_list("panes", |panes| panes.push(pane.into()));
        let (_, host, port) = self.bot_api_addr();
        Ok(json!({
            "id": id,
            "name": name,
            "token": token,
            "apiUrl": format!("http://{host}:{port}"),
            "apiEnabled": self.bot_api.running().is_some(),
        }))
    }

    pub(super) fn rotate_bot_token(&mut self, id: &str) -> Outcome {
        let pane = self.agent(id)?;
        if text(pane, "provider") != "bot" {
            return fail("Only external bot agents use connection tokens.");
        }
        let name = text(pane, "name").to_owned();
        let token = new_token();
        let hash = hash_token(&token);
        self.edit_pane(id, |pane| {
            pane.insert("botTokenHash".into(), hash.into());
        });
        let (_, host, port) = self.bot_api_addr();
        Ok(json!({
            "id": id,
            "name": name,
            "token": token,
            "apiUrl": format!("http://{host}:{port}"),
            "apiEnabled": self.bot_api.running().is_some(),
        }))
    }

    pub(super) fn bot_request(&mut self, token: &str, request: &Value, answer: Answer) {
        let Some(bot_id) = find_bot_id(&self.store.state, token) else {
            return answer(self, fail("Invalid bot token."));
        };
        let now = self.now;
        self.edit_pane(&bot_id, |pane| {
            pane.insert("botSeenAt".into(), json!(now));
            let current = pane
                .get("botStatus")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if current == "offline" || current.is_empty() {
                pane.insert("botStatus".into(), "idle".into());
            }
        });
        let op = text(request, "op");
        match op {
            "health" => {
                let version = self.version.clone();
                answer(self, Ok(json!({ "ok": true, "version": version })));
            }
            "me" => {
                let Some(pane) = self.found(&bot_id) else {
                    return answer(self, fail("Bot agent removed."));
                };
                let info = json!({
                    "id": bot_id,
                    "name": text(pane, "name"),
                    "roles": pane.get("roles").cloned().unwrap_or_else(|| json!([])),
                    "status": text(pane, "botStatus"),
                    "note": text(pane, "botNote"),
                });
                answer(self, Ok(info));
            }
            "inbox" => {
                let all = truthy(request.get("all"));
                let items: Vec<Value> = self
                    .store
                    .mail
                    .iter()
                    .filter(|letter| text(letter, "toId") == bot_id)
                    .filter(|letter| all || !truthy(letter.get("agentRead")))
                    .cloned()
                    .collect();
                answer(self, Ok(json!({ "messages": items })));
            }
            "ack" => {
                let result = self.bot_ack(&bot_id, text(request, "id"));
                answer(self, result);
            }
            "status" => {
                let result = self.bot_status(&bot_id, request, now);
                answer(self, Ok(result));
            }
            "reply" => {
                let result = self.bot_reply(&bot_id, request);
                answer(self, result);
            }
            "tool" => {
                let name = text(request, "name");
                let blank = json!({});
                let args = request.get("args").unwrap_or(&blank);
                let Some(pane) = self.found(&bot_id) else {
                    return answer(self, fail("Bot agent removed."));
                };
                let cwd = workspace::working_directory(&self.store.state, pane)
                    .unwrap_or_default();
                let caller = Caller {
                    agent: bot_id,
                    serial: None,
                    cwd,
                    search: super::tools::Searches::default(),
                };
                self.tool_for(&caller, name, args, answer);
            }
            _ => answer(self, fail("Unknown bot operation.")),
        }
    }

    fn bot_ack(&mut self, bot_id: &str, mail_id: &str) -> Outcome {
        let mut found = false;
        for letter in &mut self.store.mail {
            if text(letter, "id") == mail_id && text(letter, "toId") == bot_id {
                if let Some(map) = letter.as_object_mut() {
                    map.insert("read".into(), true.into());
                    map.insert("agentRead".into(), true.into());
                }
                found = true;
                break;
            }
        }
        if !found {
            return fail("Message not found.");
        }
        self.save();
        self.sync();
        Ok(json!({ "acked": true, "id": mail_id }))
    }

    fn bot_status(&mut self, bot_id: &str, request: &Value, now: i64) -> Value {
        let state = match text(request, "state") {
            "working" => "working",
            "offline" => "offline",
            _ => "idle",
        };
        let note: String = trim(text(request, "note"))
            .chars()
            .take(MAX_NOTE)
            .collect();
        self.edit_pane(bot_id, |pane| {
            pane.insert("botStatus".into(), state.into());
            pane.insert("botNote".into(), note.clone().into());
            pane.insert("botSeenAt".into(), json!(now));
        });
        self.save();
        self.pulse(bot_id);
        self.sync();
        json!({ "status": state, "note": note })
    }

    fn bot_reply(&mut self, bot_id: &str, request: &Value) -> Outcome {
        let body = trim(text(request, "body"));
        if body.is_empty() || body.chars().count() > MAX_REPLY {
            return fail("Reply must be between 1 and 12,000 characters.");
        }
        let reply_to = text(request, "replyTo");
        let target_override = text(request, "to");
        let original = if reply_to.is_empty() {
            None
        } else {
            self.store
                .mail
                .iter()
                .position(|letter| text(letter, "id") == reply_to && text(letter, "toId") == bot_id)
        };
        let (to_id, kind, title, reply_id) = match original.and_then(|pos| self.store.mail.get(pos))
        {
            Some(letter) => (
                text(letter, "fromId").to_owned(),
                if text(letter, "kind") == "task" {
                    "result"
                } else {
                    "message"
                },
                format!("Re: {}", text(letter, "title")),
                Some(text(letter, "id").to_owned()),
            ),
            None if !target_override.is_empty() => {
                let busy = |id: &str| self.job(id).is_some();
                let resolved =
                    agents::resolve(&self.store.state, busy, target_override, bot_id, false)?;
                let name = self
                    .found(&resolved)
                    .map_or("agent", |pane| text(pane, "name"));
                (resolved, "message", format!("Message for {name}"), None)
            }
            None => (String::new(), "message", "Update from bot".to_owned(), None),
        };
        let bot_name = self
            .found(bot_id)
            .map_or("Bot", |pane| text(pane, "name"))
            .to_owned();
        let to_name = if to_id.is_empty() {
            "You".to_owned()
        } else {
            self.found(&to_id)
                .map_or("agent", |pane| text(pane, "name"))
                .to_owned()
        };
        if let Some(pos) = original
            && let Some(letter) = self.store.mail.get_mut(pos)
            && let Some(map) = letter.as_object_mut()
        {
            map.insert("read".into(), true.into());
            map.insert("agentRead".into(), true.into());
            if kind == "result" {
                map.insert("answered".into(), true.into());
                map.insert("answeredAt".into(), json!(self.now));
            }
        }
        let id = uuid();
        let mut letter = json!({
            "id": id,
            "kind": kind,
            "from": bot_name,
            "fromId": bot_id,
            "toId": to_id,
            "toName": to_name,
            "title": title,
            "body": body,
            "at": self.now,
            "read": false,
            "agentRead": false,
            "wake": !to_id.is_empty(),
            "files": [],
        });
        if let Some(reply_id) = reply_id
            && let Some(map) = letter.as_object_mut()
        {
            map.insert("replyTo".into(), reply_id.into());
        }
        self.store.mail.insert(0, letter.clone());
        let woke = if to_id.is_empty() {
            None
        } else {
            self.wake(&letter)
        };
        self.save();
        self.sync();
        Ok(json!({ "id": id, "to": to_name, "woke": woke }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bot_tokens_hash_and_match_without_storing_plaintext() {
        let token = new_token();
        assert!(token.starts_with(TOKEN_PREFIX));
        assert!(token.len() > 40);
        let hashed = hash_token(&token);
        assert_ne!(hashed, token);
        let mut state = Map::new();
        state.insert(
            "panes".into(),
            json!([
                { "id": "b1", "provider": "bot", "botTokenHash": hashed },
                { "id": "a1", "provider": "claude", "botTokenHash": hashed }
            ]),
        );
        assert_eq!(find_bot_id(&state, &token).as_deref(), Some("b1"));
        assert_eq!(find_bot_id(&state, "bsb_wrong_token_0000000000000"), None);
        assert_eq!(find_bot_id(&state, "not_a_bot_token"), None);
    }

    #[test]
    fn route_mapping_and_validation_work() {
        let req = HttpRequest {
            method: "POST".into(),
            path: "/v1/inbox/m-123/ack".into(),
            query: String::new(),
            token: "bsb_test".into(),
            body: Vec::new(),
        };
        assert_eq!(
            route_to_command(&req).ok(),
            Some(json!({ "op": "ack", "id": "m-123" }))
        );
        let inbox = HttpRequest {
            method: "GET".into(),
            path: "/v1/inbox".into(),
            query: "all=1".into(),
            token: "bsb_test".into(),
            body: Vec::new(),
        };
        assert_eq!(
            route_to_command(&inbox).ok(),
            Some(json!({ "op": "inbox", "all": true }))
        );
        assert!(valid_host("127.0.0.1").is_some());
        assert!(valid_host("bad host!").is_none());
        assert_eq!(valid_port(Some(&json!(48190))), Some(48190));
        assert_eq!(valid_port(Some(&json!(80))), None);
    }
}
