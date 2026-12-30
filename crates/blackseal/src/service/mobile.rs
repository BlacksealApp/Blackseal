use std::{
    collections::BTreeMap,
    env,
    io::{self, Read, Write},
    net::{IpAddr, TcpListener, TcpStream, UdpSocket},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Sender},
    },
    thread,
    time::Duration,
};

use qrcode::{QrCode, render::svg};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{Desk, Outcome, Step, bots, fail, text};
use crate::{
    store::{random, truthy},
    text::trim,
};

const TOKEN_PREFIX: &str = "bsm_";
const DEFAULT_BIND: &str = "127.0.0.1";
const DEFAULT_PORT: u16 = 48196;
const MAX_HEADER: usize = 16 * 1024;
const MAX_BODY: usize = 256 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(10);
const POLL_WAIT: Duration = Duration::from_millis(100);
const MAX_ITEMS: usize = 40;

const MOBILE_HTML: &str = r##"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0b0c10">
<title>Blackseal Mobile</title>
<style>
:root{color-scheme:dark;--bg:#0b0c10;--card:#16181f;--card2:#1e212a;--line:rgba(255,255,255,.09);--text:#f5f5f7;--muted:#98989f;--accent:#0a84ff;--ok:#30d158;--warn:#ff9f0a;--bad:#ff453a}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,sans-serif;font-size:15px;line-height:1.45}
body{min-height:100dvh;padding:env(safe-area-inset-top) env(safe-area-inset-right) calc(24px + env(safe-area-inset-bottom)) env(safe-area-inset-left)}
button,input,textarea{font:inherit;color:inherit}
.top{position:sticky;top:0;z-index:10;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;background:var(--bg);border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:10px;min-width:0}
.dot{width:9px;height:9px;border-radius:50%;background:var(--muted);flex:none}
.dot.ok{background:var(--ok);box-shadow:0 0 0 4px rgba(48,209,88,.16)}
.dot.bad{background:var(--bad);box-shadow:0 0 0 4px rgba(255,69,58,.16)}
.brand-text{min-width:0}
.brand-title{font-weight:600;font-size:15px;letter-spacing:-.01em}
.brand-sub{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.top-actions{display:flex;gap:8px;flex:none}
.wrap{max-width:640px;margin:0 auto;padding:16px}
.login{max-width:400px;margin:12vh auto 0;padding:24px;background:var(--card);border:1px solid var(--line);border-radius:20px}
.login h1{margin:0 0 6px;font-size:22px;letter-spacing:-.02em}
.login p{margin:0 0 18px;color:var(--muted);font-size:14px}
.field{width:100%;background:var(--card2);border:1px solid var(--line);border-radius:12px;padding:11px 13px;outline:none}
.field:focus{border-color:var(--accent)}
textarea.field{min-height:70px;resize:vertical}
.btn{border:1px solid var(--line);background:var(--card2);color:var(--text);border-radius:12px;padding:9px 14px;font-weight:550;font-size:14px;cursor:pointer;white-space:nowrap}
.btn:active{opacity:.75}
.btn.sm{padding:6px 11px;border-radius:10px;font-size:13px}
.btn.primary{background:var(--accent);border-color:transparent;color:#fff}
.btn.ok{background:rgba(48,209,88,.16);border-color:rgba(48,209,88,.34);color:var(--ok)}
.btn.warn{background:rgba(255,159,10,.16);border-color:rgba(255,159,10,.34);color:var(--warn)}
.btn.bad{background:rgba(255,69,58,.15);border-color:rgba(255,69,58,.32);color:var(--bad)}
.btn.full{width:100%;margin-top:12px;padding:12px}
.sec{margin-bottom:22px}
.sec-head{display:flex;align-items:center;justify-content:space-between;margin:0 4px 8px;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}
.badge{background:var(--card2);padding:2px 8px;border-radius:999px;font-variant-numeric:tabular-nums}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px;margin-bottom:10px}
.row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.meta{font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px;margin-bottom:4px}
.pill{width:7px;height:7px;border-radius:50%;display:inline-block}
.pill.warn{background:var(--warn)}
.pill.ok{background:var(--ok)}
.pill.accent{background:var(--accent)}
.title{font-weight:600;font-size:15px;margin:0 0 4px}
.body{font-size:14px;color:#d8d8df;white-space:pre-wrap;word-break:break-word}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.chip{border:1px solid var(--line);background:var(--card2);border-radius:999px;padding:6px 12px;font-size:13px;cursor:pointer}
.empty{color:var(--muted);font-size:14px;padding:14px;background:var(--card);border:1px dashed var(--line);border-radius:14px;text-align:center}
.err{color:var(--bad);font-size:13px;margin-top:10px;min-height:18px}
.hidden{display:none!important}
.stack{display:flex;flex-direction:column;gap:8px;margin-top:10px}
.unread{box-shadow:inset 3px 0 0 var(--accent)}
</style>
</head>
<body>
<div id="loginView" class="wrap">
  <form id="loginForm" class="login">
    <h1>Blackseal</h1>
    <p>Enter your mobile token to connect to this host.</p>
    <input id="tokenInput" class="field" type="password" placeholder="bsm_..." autocomplete="off" spellcheck="false" required>
    <button class="btn primary full" type="submit">Connect</button>
    <div id="loginErr" class="err"></div>
  </form>
</div>
<div id="appView" class="hidden">
  <header class="top">
    <div class="brand">
      <span id="hostDot" class="dot"></span>
      <div class="brand-text">
        <div class="brand-title">Blackseal</div>
        <div id="hostSub" class="brand-sub">Connecting...</div>
      </div>
    </div>
    <div class="top-actions">
      <button id="refreshBtn" class="btn sm" type="button">Refresh</button>
      <button id="logoutBtn" class="btn sm" type="button">Lock</button>
    </div>
  </header>
  <main class="wrap">
    <div id="netErr" class="err hidden"></div>
    <section class="sec">
      <div class="sec-head"><span>Needs you</span><span id="needCount" class="badge">0</span></div>
      <div id="needList"></div>
    </section>
    <section class="sec">
      <div class="sec-head"><span>Working now</span><span id="workCount" class="badge">0</span></div>
      <div id="workList"></div>
    </section>
    <section class="sec">
      <div class="sec-head"><span>Inbox</span><span id="mailCount" class="badge">0</span></div>
      <div id="mailList"></div>
    </section>
  </main>
</div>
<script>
const KEY = "bsm_token";
const hashMatch = (location.hash || "").match(/token=(bsm_[A-Za-z0-9_]+)/);
if (hashMatch) {
  sessionStorage.setItem(KEY, hashMatch[1]);
  history.replaceState(null, "", location.pathname + location.search);
}
let token = sessionStorage.getItem(KEY) || "";
let pollTimer = null;

const el = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function ago(ts) {
  if (!ts) return "";
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return s + "s ago";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  return Math.floor(h / 24) + "d ago";
}

function setOnline(ok, label) {
  const dot = el("hostDot");
  dot.classList.toggle("ok", ok);
  dot.classList.toggle("bad", !ok);
  if (label) el("hostSub").textContent = label;
}

function showLogin(msg) {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  el("loginView").classList.remove("hidden");
  el("appView").classList.add("hidden");
  el("loginErr").textContent = msg || "";
}

function showApp() {
  el("loginView").classList.add("hidden");
  el("appView").classList.remove("hidden");
  refresh();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
}

async function api(path, opts) {
  const headers = { "Authorization": "Bearer " + token };
  if (opts && opts.body) headers["Content-Type"] = "application/json";
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  if (res.status === 401) {
    token = "";
    sessionStorage.removeItem(KEY);
    showLogin("Token rejected. Enter a valid mobile token.");
    throw new Error("Unauthorized");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

function render(state) {
  const host = state.host || "Blackseal";
  setOnline(true, host + " reachable");
  el("netErr").classList.add("hidden");
  el("netErr").textContent = "";

  const qs = Array.isArray(state.questions) ? state.questions : [];
  el("needCount").textContent = String(qs.length);
  el("needList").innerHTML = qs.length ? qs.map((q) => {
    if (q.kind === "access") {
      return '<div class="card">' +
        '<div class="meta"><span class="pill warn"></span><span>' + esc(q.from || "Agent") + '</span><span>Access request</span><span>' + esc(ago(q.at)) + '</span></div>' +
        '<div class="title">' + esc(q.target || q.title || "Access requested") + '</div>' +
        '<div class="body">' + esc(q.body || "") + '</div>' +
        '<div class="stack">' +
          '<input class="field" data-path="' + esc(q.id) + '" value="' + esc(q.pathHint || "") + '" placeholder="Folder path">' +
          '<div class="actions">' +
            '<button class="btn sm ok" type="button" data-access="read" data-id="' + esc(q.id) + '">Allow Read</button>' +
            '<button class="btn sm warn" type="button" data-access="write" data-id="' + esc(q.id) + '">Allow Write</button>' +
            '<button class="btn sm bad" type="button" data-access="deny" data-id="' + esc(q.id) + '">Deny</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    }
    const opts = Array.isArray(q.options) ? q.options : [];
    const chips = opts.length
      ? '<div class="chips">' + opts.map((o) => '<button class="chip" type="button" data-pick="' + esc(q.id) + '" data-text="' + esc(o) + '">' + esc(o) + '</button>').join("") + '</div>'
      : "";
    return '<div class="card">' +
      '<div class="meta"><span class="pill warn"></span><span>' + esc(q.from || "Agent") + '</span><span>' + esc(ago(q.at)) + '</span></div>' +
      '<div class="body">' + esc(q.body || q.title || "") + '</div>' +
      chips +
      '<div class="stack">' +
        '<textarea class="field" data-reply="' + esc(q.id) + '" placeholder="Write an answer..."></textarea>' +
        '<div class="actions"><button class="btn sm primary" type="button" data-answer="' + esc(q.id) + '">Answer</button></div>' +
      '</div>' +
    '</div>';
  }).join("") : '<div class="empty">Nothing waiting on you.</div>';

  const work = Array.isArray(state.working) ? state.working : [];
  el("workCount").textContent = String(work.length);
  el("workList").innerHTML = work.length ? work.map((w) =>
    '<div class="card"><div class="row">' +
      '<div><div class="meta"><span class="pill ok"></span><span>' + esc(w.name || "Agent") + '</span><span>' + esc(ago(w.since)) + '</span></div>' +
      '<div class="body">' + esc(w.activity || "Working...") + '</div></div>' +
      '<button class="btn sm bad" type="button" data-stop="' + esc(w.id) + '">Stop</button>' +
    '</div></div>'
  ).join("") : '<div class="empty">No agents working right now.</div>';

  const mail = Array.isArray(state.deliveries) ? state.deliveries : [];
  el("mailCount").textContent = String(mail.length);
  el("mailList").innerHTML = mail.length ? mail.map((m) =>
    '<div class="card' + (m.read ? "" : " unread") + '">' +
      '<div class="meta"><span class="pill accent"></span><span>' + esc(m.from || "Agent") + '</span><span>' + esc(ago(m.at)) + '</span></div>' +
      '<div class="title">' + esc(m.title || "Delivery") + '</div>' +
      '<div class="body">' + esc((m.body || "").slice(0, 420)) + '</div>' +
      (m.read ? "" : '<div class="actions"><button class="btn sm" type="button" data-read="' + esc(m.id) + '">Mark read</button></div>') +
    '</div>'
  ).join("") : '<div class="empty">Inbox is clear.</div>';
}

function showError(msg) {
  const box = el("netErr");
  box.textContent = msg;
  box.classList.remove("hidden");
}

async function refresh() {
  try {
    const state = await api("/api/state");
    render(state);
  } catch (err) {
    if (token) {
      setOnline(false, "Host unreachable");
      showError(err.message || "Could not reach host.");
    }
  }
}

el("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const next = el("tokenInput").value.trim();
  if (!next) return;
  token = next;
  sessionStorage.setItem(KEY, token);
  el("loginErr").textContent = "";
  try {
    const state = await api("/api/state");
    el("tokenInput").value = "";
    showApp();
    render(state);
  } catch (err) {
    if (err.message !== "Unauthorized") {
      showLogin(err.message || "Could not connect.");
    }
  }
});

el("refreshBtn").addEventListener("click", refresh);
el("logoutBtn").addEventListener("click", () => {
  token = "";
  sessionStorage.removeItem(KEY);
  showLogin("");
});

document.body.addEventListener("click", async (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  try {
    if (btn.dataset.pick) {
      await api("/api/answer", { method: "POST", body: JSON.stringify({ id: btn.dataset.pick, text: btn.dataset.text || "" }) });
      return refresh();
    }
    if (btn.dataset.answer) {
      const box = document.querySelector('[data-reply="' + CSS.escape(btn.dataset.answer) + '"]');
      const reply = box ? box.value.trim() : "";
      if (!reply) return showError("Write an answer first.");
      await api("/api/answer", { method: "POST", body: JSON.stringify({ id: btn.dataset.answer, text: reply }) });
      return refresh();
    }
    if (btn.dataset.access) {
      const box = document.querySelector('[data-path="' + CSS.escape(btn.dataset.id) + '"]');
      const chosen = box ? box.value.trim() : "";
      await api("/api/access", { method: "POST", body: JSON.stringify({ id: btn.dataset.id, mode: btn.dataset.access, path: chosen }) });
      return refresh();
    }
    if (btn.dataset.stop) {
      await api("/api/stop", { method: "POST", body: JSON.stringify({ id: btn.dataset.stop }) });
      return refresh();
    }
    if (btn.dataset.read) {
      await api("/api/read", { method: "POST", body: JSON.stringify({ id: btn.dataset.read }) });
      return refresh();
    }
  } catch (err) {
    showError(err.message || "Request failed.");
  }
});

if (token) showApp();
</script>
</body>
</html>
"##;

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

fn valid_token_format(token: &str) -> bool {
    token.starts_with(TOKEN_PREFIX) && token.len() >= 20
}

fn parse_path(target: &str) -> (String, String) {
    let without_fragment = target.split('#').next().unwrap_or(target);
    match without_fragment.split_once('?') {
        Some((path, query)) => (path.to_owned(), query.to_owned()),
        None => (without_fragment.to_owned(), String::new()),
    }
}

fn host_label() -> String {
    env::var("HOSTNAME")
        .or_else(|_| env::var("COMPUTERNAME"))
        .ok()
        .map(|name| trim(&name).to_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Blackseal".to_owned())
}

fn is_wifi_bind(bind: &str) -> bool {
    matches!(bind, "0.0.0.0" | "::")
}

fn lan_ip() -> Option<String> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:80").ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_unspecified() => Some(ip.to_string()),
        _ => None,
    }
}

fn qr_svg(content: &str) -> Option<String> {
    let code = QrCode::new(content.as_bytes()).ok()?;
    let rendered = code
        .render::<svg::Color>()
        .min_dimensions(200, 200)
        .dark_color(svg::Color("#111111"))
        .light_color(svg::Color("#ffffff"))
        .build();
    let start = rendered.find("<svg").unwrap_or(0);
    Some(rendered.get(start..).unwrap_or(&rendered).to_owned())
}

#[derive(Default)]
pub(super) struct Mobile {
    running: Option<Arc<AtomicBool>>,
    addr: String,
    port: u16,
}

impl Mobile {
    pub(super) fn is_running(&self) -> bool {
        self.running.is_some()
    }

    pub(super) fn bound(&self) -> Option<&str> {
        self.is_running().then_some(self.addr.as_str())
    }

    pub(super) fn stop(&mut self) {
        if let Some(flag) = self.running.take() {
            flag.store(true, Ordering::Relaxed);
        }
        self.addr.clear();
        self.port = 0;
    }

    pub(super) fn ensure(
        &mut self,
        enabled: bool,
        bind: &str,
        port: u16,
        inbox: &Sender<Step>,
    ) -> io::Result<()> {
        if !enabled {
            self.stop();
            return Ok(());
        }
        let target = format!("{bind}:{port}");
        if self.running.is_some() && self.addr == target {
            return Ok(());
        }
        self.stop();
        let listener = TcpListener::bind(&target)?;
        listener.set_nonblocking(true)?;
        let actual_addr = listener.local_addr().ok();
        let addr = actual_addr.map_or_else(|| target.clone(), |sock| sock.to_string());
        let actual_port = actual_addr.map_or(port, |sock| sock.port());
        let flag = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&flag);
        let sender = inbox.clone();
        thread::spawn(move || accept_loop(&listener, &stop, &sender));
        self.running = Some(flag);
        self.addr = addr;
        self.port = actual_port;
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
    token: String,
    body: Vec<u8>,
}

fn extract_token(headers: &BTreeMap<String, String>) -> String {
    if let Some(token) = headers
        .get("authorization")
        .and_then(|val| {
            let (scheme, rest) = val.split_once(' ')?;
            scheme.eq_ignore_ascii_case("bearer").then_some(trim(rest))
        })
        .filter(|token| !token.is_empty())
    {
        return token.to_owned();
    }
    headers
        .get("x-blackseal-token")
        .map_or_default(|val| trim(val).to_owned())
}

fn read_http(stream: &mut TcpStream) -> Result<HttpRequest, (u16, &'static str)> {
    stream.set_nonblocking(false).ok();
    stream.set_read_timeout(Some(IO_TIMEOUT)).ok();
    stream.set_write_timeout(Some(IO_TIMEOUT)).ok();
    let mut buf = Vec::new();
    let mut chunk = [0_u8; 4096];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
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
    let (path, _) = parse_path(target);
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
    let token = extract_token(&headers);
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
        token,
        body,
    })
}

fn write_response(
    stream: &mut TcpStream,
    code: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
) {
    let header = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn write_json(stream: &mut TcpStream, code: u16, reason: &str, body: &Value) {
    let raw = body.to_string();
    write_response(stream, code, reason, "application/json; charset=utf-8", raw.as_bytes());
}

fn parse_body(body: &[u8]) -> Result<Value, (u16, &'static str)> {
    if body.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(body).map_err(|_| (400, "Invalid JSON body"))
}

enum MobileAction {
    State,
    Answer { id: String, text: String },
    Access { id: String, mode: String, path: String },
    Stop { id: String },
    Read { id: String },
}

fn route(req: &HttpRequest) -> Result<MobileAction, (u16, &'static str)> {
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/state") => Ok(MobileAction::State),
        ("POST", "/api/answer") => {
            let body = parse_body(&req.body)?;
            Ok(MobileAction::Answer {
                id: text(&body, "id").to_owned(),
                text: text(&body, "text").to_owned(),
            })
        }
        ("POST", "/api/access") => {
            let body = parse_body(&req.body)?;
            Ok(MobileAction::Access {
                id: text(&body, "id").to_owned(),
                mode: text(&body, "mode").to_owned(),
                path: text(&body, "path").to_owned(),
            })
        }
        ("POST", "/api/stop") => {
            let body = parse_body(&req.body)?;
            Ok(MobileAction::Stop {
                id: text(&body, "id").to_owned(),
            })
        }
        ("POST", "/api/read") => {
            let body = parse_body(&req.body)?;
            Ok(MobileAction::Read {
                id: text(&body, "id").to_owned(),
            })
        }
        _ => Err((404, "Not found")),
    }
}

fn handle_http(mut stream: TcpStream, inbox: &Sender<Step>) {
    let req = match read_http(&mut stream) {
        Ok(req) => req,
        Err((code, msg)) => {
            return write_json(&mut stream, code, msg, &json!({ "error": msg }));
        }
    };
    if req.method == "GET" && matches!(req.path.as_str(), "/" | "/index.html") {
        return write_response(
            &mut stream,
            200,
            "OK",
            "text/html; charset=utf-8",
            MOBILE_HTML.as_bytes(),
        );
    }
    if !req.path.starts_with("/api/") {
        return write_json(&mut stream, 404, "Not Found", &json!({ "error": "Not found." }));
    }
    if !valid_token_format(&req.token) {
        return write_json(
            &mut stream,
            401,
            "Unauthorized",
            &json!({ "error": "Invalid mobile token." }),
        );
    }
    let action = match route(&req) {
        Ok(action) => action,
        Err((code, msg)) => {
            return write_json(&mut stream, code, msg, &json!({ "error": msg }));
        }
    };
    let hashed = hash_token(&req.token);
    let (done, result) = mpsc::channel();
    if inbox
        .send(Box::new(move |desk| {
            let stored = desk
                .store
                .state
                .get("mobileTokenHash")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !same_digest(stored, &hashed) {
                done.send(Err((401_u16, "Invalid mobile token.".to_owned())))
                    .ok();
                return;
            }
            desk.handle_mobile_action(action, done);
        }))
        .is_err()
    {
        return write_json(
            &mut stream,
            503,
            "Service Unavailable",
            &json!({ "error": "Blackseal service stopped." }),
        );
    }
    match result.recv_timeout(IO_TIMEOUT) {
        Ok(Ok(value)) => write_json(&mut stream, 200, "OK", &value),
        Ok(Err((code, msg))) => {
            let reason = if code == 401 {
                "Unauthorized"
            } else {
                "Bad Request"
            };
            write_json(&mut stream, code, reason, &json!({ "error": msg }));
        }
        Err(_) => write_json(
            &mut stream,
            504,
            "Gateway Timeout",
            &json!({ "error": "Request timed out." }),
        ),
    }
}

impl Desk {
    fn mobile_addr(&self) -> (bool, String, u16) {
        let enabled = self.on("mobileEnabled");
        let bind = self
            .store
            .state
            .get("mobileBind")
            .and_then(Value::as_str)
            .and_then(bots::valid_host)
            .unwrap_or_else(|| DEFAULT_BIND.to_owned());
        let port = bots::valid_port(self.store.state.get("mobilePort")).unwrap_or(DEFAULT_PORT);
        (enabled, bind, port)
    }

    pub(super) fn mobile_status(&self) -> Value {
        let (enabled, bind, port) = self.mobile_addr();
        let has_token = self
            .store
            .state
            .get("mobileTokenHash")
            .and_then(Value::as_str)
            .is_some_and(|hash| !hash.is_empty());
        let addr = self
            .mobile
            .bound()
            .map_or_else(|| format!("{bind}:{port}"), str::to_owned);
        let serve_url = self.setting("tailscaleServeUrl");
        let wifi_on = is_wifi_bind(&bind);
        let lan_ip = lan_ip();
        let wifi_url = lan_ip.as_deref().map(|ip| format!("http://{ip}:{port}"));
        json!({
            "enabled": enabled,
            "running": self.mobile.bound().map(str::to_owned),
            "bind": bind,
            "port": port,
            "addr": addr,
            "url": format!("http://{addr}"),
            "hasToken": has_token,
            "serveUrl": serve_url,
            "wifiOn": wifi_on,
            "lanIp": lan_ip,
            "wifiUrl": wifi_url,
        })
    }

    pub(super) fn mobile_set(
        &mut self,
        enabled: bool,
        bind: Option<&str>,
        port: Option<u16>,
    ) -> Outcome {
        let next_bind = match bind {
            Some(raw) => bots::valid_host(raw)
                .ok_or("Enter a valid bind address such as 127.0.0.1 or a Tailscale IP.")?,
            None => self.mobile_addr().1,
        };
        let next_port = match port {
            Some(value) if value >= 1024 => value,
            Some(_) => return fail("Choose a port between 1024 and 65535."),
            None => self.mobile_addr().2,
        };
        self.store
            .state
            .insert("mobileEnabled".into(), enabled.into());
        self.store
            .state
            .insert("mobileBind".into(), next_bind.clone().into());
        self.store
            .state
            .insert("mobilePort".into(), json!(next_port));
        if let Err(error) = self
            .mobile
            .ensure(enabled, &next_bind, next_port, &self.inbox)
        {
            self.save();
            self.sync();
            return fail(format!("Could not start mobile server: {error}"));
        }
        self.save();
        self.sync();
        Ok(self.mobile_status())
    }

    pub(super) fn mobile_rotate_token(&mut self) -> Value {
        let token = new_token();
        let hash = hash_token(&token);
        self.store
            .state
            .insert("mobileTokenHash".into(), hash.into());
        self.save();
        self.sync();
        let status = self.mobile_status();
        let wifi_on = status.get("wifiOn").and_then(Value::as_bool).unwrap_or(false);
        let wifi_url = status.get("wifiUrl").and_then(Value::as_str);
        let (pair_url, pair_qr) = if wifi_on && let Some(base) = wifi_url {
            let url = format!("{base}/#token={token}");
            let qr = qr_svg(&url);
            (Some(url), qr)
        } else {
            (None, None)
        };
        json!({
            "token": token,
            "addr": status.get("addr").cloned().unwrap_or(Value::Null),
            "url": status.get("url").cloned().unwrap_or(Value::Null),
            "enabled": status.get("enabled").cloned().unwrap_or(Value::Bool(false)),
            "wifiOn": wifi_on,
            "wifiUrl": status.get("wifiUrl").cloned().unwrap_or(Value::Null),
            "pairUrl": pair_url,
            "pairQr": pair_qr,
            "status": status,
        })
    }

    pub(super) fn start_mobile_if_enabled(&mut self) {
        let (enabled, bind, port) = self.mobile_addr();
        if let Err(error) = self.mobile.ensure(enabled, &bind, port, &self.inbox) {
            eprintln!("mobile server: {error}");
        }
    }

    pub(super) fn stop_mobile(&mut self) {
        self.mobile.stop();
    }

    fn mobile_snapshot(&self) -> Value {
        let questions: Vec<Value> = self
            .store
            .mail
            .iter()
            .filter(|letter| {
                matches!(text(letter, "kind"), "question" | "access")
                    && !truthy(letter.get("answer"))
                    && !truthy(letter.get("archived"))
                    && self.found(text(letter, "fromId")).is_some()
            })
            .take(MAX_ITEMS)
            .map(|letter| {
                json!({
                    "id": text(letter, "id"),
                    "kind": text(letter, "kind"),
                    "from": text(letter, "from"),
                    "fromId": text(letter, "fromId"),
                    "title": text(letter, "title"),
                    "body": text(letter, "body"),
                    "options": letter.get("options").cloned().unwrap_or_else(|| json!([])),
                    "target": text(letter, "target"),
                    "pathHint": text(letter, "pathHint"),
                    "suggestedMode": text(letter, "suggestedMode"),
                    "at": letter.get("at").cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        let working: Vec<Value> = self
            .panes()
            .iter()
            .filter_map(|pane| {
                let presence = self.presence(pane);
                (text(&presence, "status") == "working").then(|| {
                    json!({
                        "id": text(pane, "id"),
                        "name": text(pane, "name"),
                        "activity": text(&presence, "activity"),
                        "since": presence.get("since").cloned().unwrap_or(Value::Null),
                    })
                })
            })
            .collect();
        let deliveries: Vec<Value> = self
            .store
            .mail
            .iter()
            .filter(|letter| text(letter, "kind") == "delivery" && !truthy(letter.get("archived")))
            .take(MAX_ITEMS)
            .map(|letter| {
                json!({
                    "id": text(letter, "id"),
                    "from": text(letter, "from"),
                    "fromId": text(letter, "fromId"),
                    "title": text(letter, "title"),
                    "body": text(letter, "body"),
                    "read": truthy(letter.get("read")),
                    "at": letter.get("at").cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        json!({
            "host": host_label(),
            "at": self.now,
            "questions": questions,
            "working": working,
            "deliveries": deliveries,
        })
    }

    fn handle_mobile_action(
        &mut self,
        action: MobileAction,
        done: Sender<Result<Value, (u16, String)>>,
    ) {
        match action {
            MobileAction::State => {
                done.send(Ok(self.mobile_snapshot())).ok();
            }
            MobileAction::Answer { id, text: reply } => {
                let args = json!({ "id": id, "text": reply });
                self.operate(
                    "answer",
                    &args,
                    Box::new(move |desk, outcome| {
                        let res = outcome
                            .and_then(|_| {
                                desk.store.settle()?;
                                Ok(json!({ "ok": true }))
                            })
                            .map_err(|error| (400_u16, error.to_string()));
                        done.send(res).ok();
                    }),
                );
            }
            MobileAction::Access { id, mode, path } => {
                let args = json!({ "id": id, "mode": mode, "path": path });
                self.operate(
                    "respondAccess",
                    &args,
                    Box::new(move |desk, outcome| {
                        let res = outcome
                            .and_then(|value| {
                                desk.store.settle()?;
                                Ok(value)
                            })
                            .map_err(|error| (400_u16, error.to_string()));
                        done.send(res).ok();
                    }),
                );
            }
            MobileAction::Stop { id } => {
                let args = json!({ "id": id.as_str() });
                self.operate(
                    "stop",
                    &args,
                    Box::new(move |_, outcome| {
                        let res = outcome
                            .map(|_| json!({ "stopped": true, "id": id }))
                            .map_err(|error| (400_u16, error.to_string()));
                        done.send(res).ok();
                    }),
                );
            }
            MobileAction::Read { id } => {
                if trim(&id).is_empty() {
                    done.send(Err((400_u16, "Missing delivery id.".to_owned())))
                        .ok();
                    return;
                }
                let args = json!({ "ids": [id.as_str()], "read": true });
                self.operate(
                    "markRead",
                    &args,
                    Box::new(move |desk, outcome| {
                        let res = outcome
                            .and_then(|_| {
                                desk.store.settle()?;
                                Ok(json!({ "read": true, "id": id }))
                            })
                            .map_err(|error| (400_u16, error.to_string()));
                        done.send(res).ok();
                    }),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_token_hashes_and_verifies_without_plaintext() {
        let token = new_token();
        assert!(token.starts_with(TOKEN_PREFIX));
        assert!(valid_token_format(&token));
        let hashed = hash_token(&token);
        assert_ne!(hashed, token);
        assert_eq!(hashed.len(), 64);
        assert!(same_digest(&hashed, &hash_token(&token)));
        assert!(!same_digest(&hashed, &hash_token(&new_token())));
        assert!(!valid_token_format("bsr_000000000000000000000"));
        assert!(!valid_token_format("bsm_short"));
    }

    #[test]
    fn parses_http_paths_and_tokens() {
        assert_eq!(parse_path("/"), ("/".into(), String::new()));
        assert_eq!(
            parse_path("/api/state?full=1#top"),
            ("/api/state".into(), "full=1".into())
        );
        let mut headers = BTreeMap::new();
        headers.insert("authorization".into(), "Bearer bsm_abc123".into());
        assert_eq!(extract_token(&headers), "bsm_abc123");
        headers.clear();
        headers.insert("x-blackseal-token".into(), "bsm_xyz789".into());
        assert_eq!(extract_token(&headers), "bsm_xyz789");
    }

    #[test]
    fn qr_svg_encodes_wifi_pairing_fragment_and_detects_wifi_bind() {
        assert!(is_wifi_bind("0.0.0.0"));
        assert!(is_wifi_bind("::"));
        assert!(!is_wifi_bind("127.0.0.1"));
        let svg = qr_svg("http://192.168.1.25:48196/#token=bsm_0123456789abcdef0123456789abcdef")
            .unwrap_or_default();
        assert!(svg.starts_with("<svg"));
        assert!(svg.contains("</svg>"));
        assert!(svg.contains("#111111"));
    }
}
