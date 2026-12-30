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

use super::{Desk, Outcome, Step, bots, chatty, fail, text};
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
const MAX_CHAT_ITEMS: usize = 80;

const MOBILE_ICON_SVG: &str = include_str!("../../../../ui/assets/icon.svg");
const MOBILE_ICON_PNG: &[u8] = include_bytes!("../../../../crates/app/icons/icon.png");

const MOBILE_HTML: &str = r##"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<meta name="theme-color" content="#0e0f12">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>Blackseal</title>
<style>
:root{color-scheme:dark;--bg:#0e0f12;--bar:#121318;--card:#171920;--card2:#20232c;--line:rgba(255,255,255,.08);--line2:rgba(255,255,255,.14);--text:#f3f4f6;--muted:#9aa0ad;--faint:#6e7482;--accent:#3b82f6;--ok:#22c55e;--warn:#f59e0b;--bad:#ef4444;--mono:ui-monospace,"SF Mono","Cascadia Mono",Menlo,monospace;--sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,sans-serif}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0;height:100%;overflow:hidden;overscroll-behavior:none;background:var(--bg);color:var(--text);font-family:var(--sans);font-size:15px;line-height:1.45;-webkit-font-smoothing:antialiased}
button,input,textarea{font:inherit;color:inherit}
button{background:none;border:0;padding:0;cursor:pointer}
.hidden{display:none!important}
.shell{position:fixed;inset:0;display:flex;flex-direction:column;height:100%;height:100dvh;overflow:hidden;overscroll-behavior:none}
.login-wrap{position:fixed;inset:0;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior-y:contain;display:flex;align-items:center;justify-content:center;padding:24px calc(16px + env(safe-area-inset-right)) 24px calc(16px + env(safe-area-inset-left))}
.login{width:100%;max-width:380px;padding:28px 24px;background:var(--card);border:1px solid var(--line);border-radius:18px}
.mark{width:40px;height:40px;border-radius:11px;overflow:hidden;display:grid;place-items:center;margin-bottom:14px}
.mark svg{width:40px;height:40px;display:block}
.login h1{margin:0 0 6px;font-size:21px;font-weight:650;letter-spacing:-.02em}
.login p{margin:0 0 18px;color:var(--muted);font-size:14px}
.field{width:100%;background:var(--card2);border:1px solid var(--line);border-radius:12px;padding:11px 13px;outline:none;color:var(--text);font-size:15px}
.field:focus{border-color:var(--accent)}
textarea.field{min-height:68px;resize:vertical;line-height:1.45}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1px solid var(--line);background:var(--card2);color:var(--text);border-radius:999px;padding:8px 14px;font-weight:550;font-size:13.5px;white-space:nowrap}
.btn:active{opacity:.76}
.btn:disabled{opacity:.45}
.btn.sm{padding:6px 12px;font-size:13px}
.btn.primary{background:var(--accent);border-color:transparent;color:#fff}
.btn.ok{background:rgba(34,197,94,.14);border-color:rgba(34,197,94,.3);color:#4ade80}
.btn.warn{background:rgba(245,158,11,.14);border-color:rgba(245,158,11,.3);color:#fbbf24}
.btn.bad{background:rgba(239,68,68,.14);border-color:rgba(239,68,68,.3);color:#f87171}
.btn.full{width:100%;margin-top:12px;padding:12px;border-radius:12px;font-size:15px}
.top{flex:none;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:calc(10px + env(safe-area-inset-top)) calc(14px + env(safe-area-inset-right)) 10px calc(14px + env(safe-area-inset-left));background:var(--bar);border-bottom:1px solid var(--line);min-height:54px}
.top-left{display:flex;align-items:center;gap:10px;min-width:0;flex:1}
.top-title{font-weight:650;font-size:15.5px;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.top-sub{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.top-actions{display:flex;align-items:center;gap:7px;flex:none}
.back{display:inline-flex;align-items:center;gap:3px;padding:6px 10px 6px 6px;border-radius:999px;background:var(--card2);border:1px solid var(--line);font-size:13px;font-weight:550;color:var(--text);flex:none}
.dot{width:8px;height:8px;border-radius:50%;background:var(--faint);flex:none}
.dot.ok,.dot.working{background:var(--ok)}
.dot.bad{background:var(--bad)}
.dot.needs{background:var(--warn)}
.dot.idle{background:var(--faint)}
.scroller{flex:1;min-height:0;overflow-y:auto;overscroll-behavior-y:contain;-webkit-overflow-scrolling:touch;touch-action:pan-y;padding:16px calc(16px + env(safe-area-inset-right)) 24px calc(16px + env(safe-area-inset-left))}
.container{max-width:680px;margin:0 auto;width:100%}
.sec{margin-bottom:22px}
.sec-head{display:flex;align-items:center;justify-content:space-between;margin:0 2px 9px;font-size:11.5px;font-weight:650;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}
.count{background:var(--card2);color:var(--muted);padding:1px 8px;border-radius:999px;font-size:11px;font-variant-numeric:tabular-nums}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:10px}
.card.tap{width:100%;text-align:left;display:block}
.card.tap:active{background:var(--card2)}
.card.unread{border-color:rgba(59,130,246,.32);box-shadow:inset 3px 0 0 var(--accent)}
.row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.row-start{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.meta{display:flex;align-items:center;flex-wrap:wrap;gap:6px;font-size:12px;color:var(--muted);margin-bottom:5px}
.title{font-weight:620;font-size:15px;color:var(--text);margin:0 0 3px;letter-spacing:-.01em}
.sub{font-size:13.5px;color:var(--muted);margin:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.body{font-size:14px;color:#dfe2e8;white-space:pre-wrap;word-break:break-word}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:11px}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.chip{border:1px solid var(--line2);background:var(--card2);border-radius:999px;padding:6px 12px;font-size:13px;color:var(--text)}
.stack{display:flex;flex-direction:column;gap:8px;margin-top:10px}
.empty{padding:18px 14px;background:var(--card);border:1px dashed var(--line);border-radius:14px;color:var(--muted);font-size:14px;text-align:center}
.err{color:#f87171;font-size:13px;margin:0 0 12px;padding:10px 12px;border-radius:12px;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.24)}
.login .err{margin:12px 0 0;padding:0;background:none;border:0;min-height:18px}
.tabs{flex:none;display:grid;grid-template-columns:repeat(3,1fr);background:var(--bar);border-top:1px solid var(--line);padding:6px env(safe-area-inset-right) calc(6px + env(safe-area-inset-bottom)) env(safe-area-inset-left)}
.tab{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;padding:6px 4px;border-radius:10px;color:var(--muted);font-size:11px;font-weight:560}
.tab svg{width:20px;height:20px}
.tab.on{color:var(--text)}
.tab.on svg{color:var(--accent)}
.tab-badge{position:absolute;top:2px;left:calc(50% + 6px);min-width:16px;height:16px;padding:0 5px;border-radius:999px;background:var(--accent);color:#fff;font-size:10px;font-weight:700;display:grid;place-items:center;line-height:1}
.tab-badge.warn{background:var(--warn);color:#111}
.tab-dot{position:absolute;top:4px;left:calc(50% + 8px);width:7px;height:7px;border-radius:50%;background:var(--ok)}
.chat-list{display:flex;flex-direction:column;gap:10px;max-width:680px;margin:0 auto;padding-bottom:8px}
.msg{max-width:88%;padding:10px 13px;border-radius:16px;font-size:14.5px;line-height:1.48;word-break:break-word}
.msg.user{align-self:flex-end;background:#1d3557;border:1px solid rgba(59,130,246,.32);color:#eef4ff;border-bottom-right-radius:5px;white-space:pre-wrap}
.msg.assistant{align-self:flex-start;background:var(--card);border:1px solid var(--line);color:#e6e8ee;border-bottom-left-radius:5px;max-width:96%}
.msg.note,.msg.error{align-self:center;max-width:96%;font-size:12.5px;padding:6px 11px;border-radius:10px;background:var(--card2);color:var(--muted)}
.msg.error{color:#fca5a5;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.24)}
.tool-line{align-self:flex-start;font-size:12px;color:var(--faint);padding:2px 8px;background:var(--card);border:1px solid var(--line);border-radius:999px;max-width:94%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.composer{flex:none;background:var(--bar);border-top:1px solid var(--line);padding:10px calc(12px + env(safe-area-inset-right)) calc(10px + env(safe-area-inset-bottom)) calc(12px + env(safe-area-inset-left))}
.composer-in{max-width:680px;margin:0 auto;display:flex;align-items:flex-end;gap:8px}
.composer textarea{flex:1;min-width:0;max-height:130px;min-height:40px;height:40px;padding:9px 13px;border-radius:20px;background:var(--card2);border:1px solid var(--line);color:var(--text);font-size:15px;line-height:1.35;resize:none;outline:none}
.composer textarea:focus{border-color:var(--accent)}
.send-btn{height:40px;padding:0 16px;border-radius:20px;background:var(--accent);color:#fff;font-weight:600;font-size:14px;flex:none}
.send-btn:disabled{opacity:.45}
.reader{max-width:680px;margin:0 auto;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px 16px}
.reader h2{margin:4px 0 8px;font-size:19px;font-weight:660;letter-spacing:-.02em;line-height:1.25}
.reader-body{margin-top:14px;padding-top:14px;border-top:1px solid var(--line);font-size:15px;line-height:1.58;color:#e5e7ed;word-break:break-word}
.md p{margin:0 0 10px}
.md p:last-child{margin-bottom:0}
.md h1,.md h2,.md h3{margin:14px 0 6px;font-size:15.5px;font-weight:650;letter-spacing:-.01em;color:var(--text)}
.md h1:first-child,.md h2:first-child,.md h3:first-child{margin-top:0}
.md ul{margin:0 0 10px;padding-left:20px}
.md li{margin:0 0 4px}
.md code{font-family:var(--mono);font-size:.86em;background:rgba(255,255,255,.08);padding:1px 5px;border-radius:5px}
.md pre{margin:10px 0;padding:11px 12px;border-radius:10px;background:#0b0c0f;border:1px solid var(--line);overflow-x:auto;font-family:var(--mono);font-size:12.5px;line-height:1.5;color:#dbe0ea}
.md pre code{background:none;padding:0;border-radius:0;font-size:inherit}
.chev{color:var(--faint);flex:none}
.agent-icon{width:34px;height:34px;border-radius:10px;background:var(--card2);border:1px solid var(--line);display:grid;place-items:center;font-weight:650;font-size:13.5px;color:var(--text);flex:none}
.agent-main{flex:1;min-width:0}
.agent-top{display:flex;align-items:center;gap:7px}
.closed-toggle{width:100%;display:flex;align-items:center;gap:8px;padding:10px 4px;margin:8px 0 6px;color:var(--muted);font-size:12px;font-weight:650;text-transform:uppercase;letter-spacing:.06em}
.closed-toggle svg{width:14px;height:14px;flex:none}
.closed-toggle .dot{margin-left:2px}
.closed-toggle .count{margin-left:auto}
.card.closed{opacity:.76}
</style>
</head>
<body>
<div id="loginView" class="login-wrap">
  <form id="loginForm" class="login">
    <div class="mark"><svg viewBox="0 0 1024 1024" aria-hidden="true"><rect x="15" y="15" width="994" height="994" rx="228" fill="#14171d" stroke="#ffffff24" stroke-width="12"/><g fill="none" stroke="#f5f7fb" stroke-width="84"><g transform="translate(385 512) rotate(-32)"><rect x="-209" y="-130" width="418" height="260" rx="130"/></g><g transform="translate(639 512) rotate(-32)"><rect x="-209" y="-130" width="418" height="260" rx="130"/></g></g></svg></div>
    <h1>Blackseal</h1>
    <p>Enter your phone token, or scan the QR code in Settings on your computer.</p>
    <input id="tokenInput" class="field" type="password" placeholder="bsm_..." autocomplete="off" spellcheck="false" required>
    <button class="btn primary full" type="submit">Connect</button>
    <div id="loginErr" class="err"></div>
  </form>
</div>
<div id="appView" class="shell hidden">
  <header id="topBar" class="top"></header>
  <main id="scroller" class="scroller">
    <div id="netErr" class="err hidden"></div>
    <div id="pageBody"></div>
  </main>
  <form id="composer" class="composer hidden">
    <div class="composer-in">
      <textarea id="msgInput" rows="1" placeholder="Message agent..."></textarea>
      <button id="sendBtn" class="send-btn" type="submit">Send</button>
    </div>
  </form>
  <nav id="tabBar" class="tabs"></nav>
</div>
<script>
const KEY = "bsm_token";
function extractTokenInput(raw) {
  let s = String(raw || "").trim();
  try { s = decodeURIComponent(s); } catch {}
  const m = s.match(/(bsm_[A-Za-z0-9_]+)/);
  return m ? m[1] : s;
}
function saveToken(val) {
  try { localStorage.setItem(KEY, val); } catch {}
  try { sessionStorage.setItem(KEY, val); } catch {}
}
function clearToken() {
  try { localStorage.removeItem(KEY); } catch {}
  try { sessionStorage.removeItem(KEY); } catch {}
}
function loadToken() {
  try { return localStorage.getItem(KEY) || sessionStorage.getItem(KEY) || ""; } catch {}
  try { return sessionStorage.getItem(KEY) || ""; } catch {}
  return "";
}
const rawParam = (location.hash || "") + "&" + (location.search || "");
let decodedParam = rawParam;
try { decodedParam = decodeURIComponent(rawParam); } catch {}
const hashMatch = decodedParam.match(/token=(bsm_[A-Za-z0-9_]+)/);
if (hashMatch) {
  saveToken(hashMatch[1]);
  history.replaceState(null, "", "/");
}
let token = loadToken();
let pollTimer = null;
let state = { host: "Blackseal", questions: [], working: [], agents: [], deliveries: [], unreadCount: 0 };
let tab = "home";
let openAgentId = null;
let openChat = null;
let openMail = null;
let sending = false;
let online = true;
let closedOpen = false;

const el = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function inlineMd(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

function renderMd(raw) {
  const src = String(raw ?? "").replace(/\r\n/g, "\n");
  const blocks = src.split(/```/);
  let out = "";
  for (let i = 0; i < blocks.length; i++) {
    const part = blocks[i];
    if (i % 2 === 1) {
      const nl = part.indexOf("\n");
      const code = nl >= 0 && /^[a-zA-Z0-9_+-]{0,20}$/.test(part.slice(0, nl).trim()) ? part.slice(nl + 1) : part;
      out += "<pre><code>" + esc(code.replace(/\n$/, "")) + "</code></pre>";
      continue;
    }
    const lines = part.split("\n");
    let inList = false;
    let para = [];
    const flushPara = () => {
      if (para.length) { out += "<p>" + para.map(inlineMd).join("<br>") + "</p>"; para = []; }
    };
    const closeList = () => {
      if (inList) { out += "</ul>"; inList = false; }
    };
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) { flushPara(); closeList(); continue; }
      const h = trimmed.match(/^#{1,3}\s+(.+)$/);
      if (h) { flushPara(); closeList(); out += "<h3>" + inlineMd(h[1]) + "</h3>"; continue; }
      const b = trimmed.match(/^[-*]\s+(.+)$/);
      if (b) { flushPara(); if (!inList) { out += "<ul>"; inList = true; } out += "<li>" + inlineMd(b[1]) + "</li>"; continue; }
      closeList();
      para.push(line);
    }
    flushPara();
    closeList();
  }
  return '<div class="md">' + (out || "<p></p>") + "</div>";
}

function ago(ts) {
  if (!ts) return "";
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h";
  return Math.floor(h / 24) + "d";
}

function showError(msg) {
  const box = el("netErr");
  if (!msg) { box.classList.add("hidden"); box.textContent = ""; return; }
  box.textContent = msg;
  box.classList.remove("hidden");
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
  render();
  refresh();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (document.hidden) return;
    if (openAgentId) loadChat(openAgentId, false);
    else refresh();
  }, 4000);
}

async function api(path, opts) {
  const headers = { "Authorization": "Bearer " + token };
  if (opts && opts.body) headers["Content-Type"] = "application/json";
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  if (res.status === 401) {
    token = "";
    clearToken();
    showLogin("Session locked. Open Connect Phone on your computer for a current link or token.");
    throw new Error("Unauthorized");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

function renderTop() {
  const bar = el("topBar");
  if (openAgentId) {
    const a = openChat || (state.agents || []).find((x) => x.id === openAgentId) || { name: "Agent", status: "idle", activity: "" };
    const st = a.busy || a.status === "working" ? "Working" : a.status === "needs" ? "Needs you" : "Ready";
    const stopBtn = a.busy || a.status === "working" ? '<button class="btn sm bad" type="button" data-stop="' + esc(openAgentId) + '">Stop</button>' : "";
    bar.innerHTML =
      '<div class="top-left">' +
        '<button class="back" type="button" data-back="1"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg><span>Back</span></button>' +
        '<span class="dot ' + esc(a.busy ? "working" : (a.status || "idle")) + '"></span>' +
        '<div style="min-width:0"><div class="top-title">' + esc(a.name || "Agent") + '</div><div class="top-sub">' + esc(a.activity || st) + '</div></div>' +
      '</div>' +
      '<div class="top-actions">' + stopBtn + '<button class="btn sm" type="button" data-refresh-chat="1">Refresh</button></div>';
    return;
  }
  if (openMail) {
    bar.innerHTML =
      '<div class="top-left">' +
        '<button class="back" type="button" data-back="1"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg><span>Inbox</span></button>' +
        '<div style="min-width:0"><div class="top-title">' + esc(openMail.from || "Delivery") + '</div><div class="top-sub">' + esc(ago(openMail.at)) + '</div></div>' +
      '</div>';
    return;
  }
  const title = tab === "agents" ? "Agents" : tab === "inbox" ? "Inbox" : "Blackseal";
  const sub = online ? (state.host || "Connected") : "Offline";
  bar.innerHTML =
    '<div class="top-left">' +
      '<span class="dot ' + (online ? "ok" : "bad") + '"></span>' +
      '<div style="min-width:0"><div class="top-title">' + esc(title) + '</div><div class="top-sub">' + esc(sub) + '</div></div>' +
    '</div>' +
    '<div class="top-actions"><button class="btn sm" type="button" data-refresh="1">Refresh</button><button class="btn sm" type="button" data-lock="1">Lock</button></div>';
}

function renderTabs() {
  const bar = el("tabBar");
  const showTabs = !openAgentId && !openMail;
  bar.classList.toggle("hidden", !showTabs);
  if (!showTabs) return;
  const qs = (state.questions || []).length;
  const unread = Number(state.unreadCount || 0);
  const working = (state.working || []).length > 0;
  bar.innerHTML =
    '<button class="tab' + (tab === "home" ? " on" : "") + '" type="button" data-tab="home">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 10v9a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-9"/></svg>' +
      '<span>Home</span>' + (qs ? '<span class="tab-badge warn">' + qs + '</span>' : "") +
    '</button>' +
    '<button class="tab' + (tab === "agents" ? " on" : "") + '" type="button" data-tab="agents">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>' +
      '<span>Agents</span>' + (working ? '<span class="tab-dot"></span>' : "") +
    '</button>' +
    '<button class="tab' + (tab === "inbox" ? " on" : "") + '" type="button" data-tab="inbox">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>' +
      '<span>Inbox</span>' + (unread ? '<span class="tab-badge">' + unread + '</span>' : "") +
    '</button>';
}

function renderHome() {
  const qs = Array.isArray(state.questions) ? state.questions : [];
  const needHtml = qs.length ? qs.map((q) => {
    if (q.kind === "access") {
      return '<div class="card">' +
        '<div class="meta"><span class="dot needs"></span><span>' + esc(q.from || "Agent") + '</span><span>Access</span><span>' + esc(ago(q.at)) + '</span></div>' +
        '<div class="title">' + esc(q.target || q.title || "Access requested") + '</div>' +
        '<div class="body">' + esc(q.body || "") + '</div>' +
        '<div class="stack"><input class="field" data-path="' + esc(q.id) + '" value="' + esc(q.pathHint || "") + '" placeholder="Folder path">' +
        '<div class="actions"><button class="btn sm ok" type="button" data-access="read" data-id="' + esc(q.id) + '">Read</button><button class="btn sm warn" type="button" data-access="write" data-id="' + esc(q.id) + '">Write</button><button class="btn sm bad" type="button" data-access="deny" data-id="' + esc(q.id) + '">Deny</button></div></div></div>';
    }
    const opts = Array.isArray(q.options) ? q.options : [];
    const chips = opts.length ? '<div class="chips">' + opts.map((o) => '<button class="chip" type="button" data-pick="' + esc(q.id) + '" data-text="' + esc(o) + '">' + esc(o) + '</button>').join("") + '</div>' : "";
    return '<div class="card">' +
      '<div class="meta"><span class="dot needs"></span><span>' + esc(q.from || "Agent") + '</span><span>' + esc(ago(q.at)) + '</span></div>' +
      '<div class="body">' + esc(q.body || q.title || "") + '</div>' + chips +
      '<div class="stack"><textarea class="field" data-reply="' + esc(q.id) + '" placeholder="Reply..."></textarea>' +
      '<div class="actions"><button class="btn sm primary" type="button" data-answer="' + esc(q.id) + '">Send</button></div></div></div>';
  }).join("") : '<div class="empty">Nothing waiting on you.</div>';

  const work = Array.isArray(state.working) ? state.working : [];
  const workHtml = work.length ? work.map((w) =>
    '<div class="card"><div class="row">' +
      '<button type="button" style="flex:1;min-width:0;text-align:left" data-open-agent="' + esc(w.id) + '">' +
        '<div class="meta"><span class="dot working"></span><strong style="color:var(--text)">' + esc(w.name || "Agent") + '</strong><span>' + esc(ago(w.since)) + '</span></div>' +
        '<p class="sub">' + esc(w.activity || "Working...") + '</p>' +
      '</button>' +
      '<button class="btn sm bad" type="button" data-stop="' + esc(w.id) + '">Stop</button>' +
    '</div></div>'
  ).join("") : '<div class="empty">No agents working right now.</div>';

  return '<div class="container">' +
    '<section class="sec"><div class="sec-head"><span>Needs you</span><span class="count">' + qs.length + '</span></div>' + needHtml + '</section>' +
    '<section class="sec"><div class="sec-head"><span>Working now</span><span class="count">' + work.length + '</span></div>' + workHtml + '</section>' +
  '</div>';
}

function renderAgentCard(a, closed) {
  const initial = (a.name || "A").slice(0, 1).toUpperCase();
  const st = a.status === "working" ? (a.activity || "Working...") : a.status === "needs" ? "Needs your input" : "Ready";
  const meta = [a.model || "", a.role || ""].filter(Boolean).join(" · ");
  return '<button class="card tap' + (closed ? " closed" : "") + '" type="button" data-open-agent="' + esc(a.id) + '">' +
    '<div class="row">' +
      '<div class="agent-icon">' + esc(initial) + '</div>' +
      '<div class="agent-main">' +
        '<div class="agent-top"><span class="dot ' + esc(a.status || "idle") + '"></span><span class="title" style="margin:0">' + esc(a.name || "Agent") + '</span></div>' +
        '<p class="sub">' + esc(meta ? meta + " — " + st : st) + '</p>' +
      '</div>' +
      '<svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>' +
    '</div></button>';
}

function renderAgents() {
  const list = Array.isArray(state.agents) ? state.agents : [];
  if (!list.length) return '<div class="container"><div class="empty">No agents set up on this computer yet.</div></div>';
  const openList = list.filter((a) => a.open !== false);
  const closedList = list.filter((a) => a.open === false);
  const openHtml = openList.length ? openList.map((a) => renderAgentCard(a, false)).join("") : '<div class="empty">No open agents.</div>';
  if (!closedList.length) return '<div class="container">' + openHtml + '</div>';
  const hasNeeds = closedList.some((a) => a.status === "needs");
  const hasWork = closedList.some((a) => a.status === "working");
  const badgeDot = hasNeeds ? '<span class="dot needs"></span>' : hasWork ? '<span class="dot working"></span>' : "";
  const chev = closedOpen
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';
  const closedHtml = '<button class="closed-toggle" type="button" data-toggle-closed="1" aria-expanded="' + (closedOpen ? "true" : "false") + '">' +
    chev + '<span>Closed</span>' + badgeDot + '<span class="count">' + closedList.length + '</span></button>' +
    (closedOpen ? closedList.map((a) => renderAgentCard(a, true)).join("") : "");
  return '<div class="container">' + openHtml + closedHtml + '</div>';
}

function renderInbox() {
  const list = Array.isArray(state.deliveries) ? state.deliveries : [];
  if (!list.length) return '<div class="container"><div class="empty">Inbox is empty.</div></div>';
  return '<div class="container">' + list.map((m) =>
    '<button class="card tap' + (m.read ? "" : " unread") + '" type="button" data-open-mail="' + esc(m.id) + '">' +
      '<div class="row-start">' +
        '<div style="flex:1;min-width:0">' +
          '<div class="meta"><span>' + esc(m.from || "Agent") + '</span><span>' + esc(ago(m.at)) + '</span></div>' +
          '<div class="title">' + esc(m.title || "Finished work") + '</div>' +
          '<p class="sub">' + esc(m.preview || "") + '</p>' +
        '</div>' +
        '<svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>' +
      '</div></button>'
  ).join("") + '</div>';
}

function renderChat() {
  if (!openChat) return '<div class="container"><div class="empty">Loading conversation...</div></div>';
  const items = Array.isArray(openChat.items) ? openChat.items : [];
  if (!items.length) return '<div class="container"><div class="empty">No messages yet. Send a prompt below to start.</div></div>';
  return '<div class="chat-list">' + items.map((item) => {
    if (item.role === "user") return '<div class="msg user">' + esc(item.text || "") + '</div>';
    if (item.role === "assistant") return '<div class="msg assistant">' + renderMd(item.text || "") + '</div>';
    if (item.role === "tool") return '<div class="tool-line">' + esc(item.label || item.name || "Tool") + '</div>';
    if (item.role === "error") return '<div class="msg error">' + esc(item.text || "") + '</div>';
    return '<div class="msg note">' + esc(item.text || "") + '</div>';
  }).join("") + '</div>';
}

function renderReader() {
  if (!openMail) return "";
  return '<div class="reader">' +
    '<div class="meta"><span>' + esc(openMail.from || "Agent") + '</span><span>' + esc(ago(openMail.at)) + '</span></div>' +
    '<h2>' + esc(openMail.title || "Finished work") + '</h2>' +
    '<div class="reader-body">' + renderMd(openMail.body || "") + '</div>' +
  '</div>';
}

function render() {
  renderTop();
  renderTabs();
  el("composer").classList.toggle("hidden", !openAgentId);
  const body = el("pageBody");
  if (openAgentId) body.innerHTML = renderChat();
  else if (openMail) body.innerHTML = renderReader();
  else if (tab === "agents") body.innerHTML = renderAgents();
  else if (tab === "inbox") body.innerHTML = renderInbox();
  else body.innerHTML = renderHome();
}

async function refresh() {
  try {
    state = await api("/api/state");
    online = true;
    showError("");
    render();
  } catch (err) {
    if (token) {
      online = false;
      renderTop();
      showError(err.message || "Could not reach computer.");
    }
  }
}

async function loadChat(id, scrollEnd) {
  const scroller = el("scroller");
  const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  try {
    const data = await api("/api/chat?id=" + encodeURIComponent(id));
    if (openAgentId !== id) return;
    openChat = data;
    online = true;
    showError("");
    render();
    if (scrollEnd || nearBottom) scroller.scrollTop = scroller.scrollHeight;
  } catch (err) {
    if (token) {
      online = false;
      renderTop();
      showError(err.message || "Could not load chat.");
    }
  }
}

async function loadMail(id) {
  try {
    const data = await api("/api/mail?id=" + encodeURIComponent(id));
    openMail = data;
    online = true;
    showError("");
    render();
    el("scroller").scrollTop = 0;
    if (!data.read) {
      api("/api/read", { method: "POST", body: JSON.stringify({ id }) }).then(() => {
        const hit = (state.deliveries || []).find((m) => m.id === id);
        if (hit && !hit.read) { hit.read = true; state.unreadCount = Math.max(0, Number(state.unreadCount || 0) - 1); }
      }).catch(() => {});
    }
  } catch (err) {
    showError(err.message || "Could not open delivery.");
  }
}

function autoSize() {
  const box = el("msgInput");
  box.style.height = "40px";
  box.style.height = Math.min(130, box.scrollHeight) + "px";
}

el("msgInput").addEventListener("input", autoSize);

el("composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!openAgentId || sending) return;
  const box = el("msgInput");
  const text = box.value.trim();
  if (!text) return;
  sending = true;
  el("sendBtn").disabled = true;
  try {
    const chatId = openChat && openChat.chat ? openChat.chat : "";
    await api("/api/send", { method: "POST", body: JSON.stringify({ id: openAgentId, chat: chatId, text }) });
    box.value = "";
    autoSize();
    await loadChat(openAgentId, true);
  } catch (err) {
    showError(err.message || "Could not send message.");
  } finally {
    sending = false;
    el("sendBtn").disabled = false;
  }
});

el("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const next = extractTokenInput(el("tokenInput").value);
  if (!next) return;
  token = next;
  saveToken(token);
  el("loginErr").textContent = "";
  try {
    state = await api("/api/state");
    el("tokenInput").value = "";
    online = true;
    showApp();
  } catch (err) {
    if (err.message !== "Unauthorized") showLogin(err.message || "Could not connect.");
  }
});

document.body.addEventListener("click", async (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  try {
    if (btn.dataset.refresh) return refresh();
    if (btn.dataset.refreshChat && openAgentId) return loadChat(openAgentId, false);
    if (btn.dataset.lock) {
      token = "";
      openAgentId = null;
      openChat = null;
      openMail = null;
      clearToken();
      return showLogin("");
    }
    if (btn.dataset.back) {
      openAgentId = null;
      openChat = null;
      openMail = null;
      showError("");
      render();
      return refresh();
    }
    if (btn.dataset.tab) {
      tab = btn.dataset.tab;
      openAgentId = null;
      openChat = null;
      openMail = null;
      showError("");
      render();
      el("scroller").scrollTop = 0;
      return;
    }
    if (btn.dataset.toggleClosed) {
      closedOpen = !closedOpen;
      render();
      return;
    }
    if (btn.dataset.openAgent) {
      openAgentId = btn.dataset.openAgent;
      openChat = null;
      openMail = null;
      render();
      return loadChat(openAgentId, true);
    }
    if (btn.dataset.openMail) {
      openAgentId = null;
      openChat = null;
      return loadMail(btn.dataset.openMail);
    }
    if (btn.dataset.pick) {
      await api("/api/answer", { method: "POST", body: JSON.stringify({ id: btn.dataset.pick, text: btn.dataset.text || "" }) });
      return refresh();
    }
    if (btn.dataset.answer) {
      const box = document.querySelector('[data-reply="' + CSS.escape(btn.dataset.answer) + '"]');
      const reply = box ? box.value.trim() : "";
      if (!reply) return showError("Write a reply first.");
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
      if (openAgentId === btn.dataset.stop) return loadChat(openAgentId, false);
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

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0_usize;
    while let Some(&byte) = bytes.get(idx) {
        if byte == b'+' {
            out.push(b' ');
            idx += 1;
        } else if byte == b'%'
            && let Some(hi) = bytes.get(idx + 1).and_then(|b| char::from(*b).to_digit(16))
            && let Some(lo) = bytes.get(idx + 2).and_then(|b| char::from(*b).to_digit(16))
            && let Ok(decoded) = u8::try_from(hi * 16 + lo)
        {
            out.push(decoded);
            idx += 3;
        } else {
            out.push(byte);
            idx += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query_param(query: &str, wanted: &str) -> String {
    for pair in query.split('&') {
        if let Some((key, value)) = pair.split_once('=')
            && key == wanted
        {
            return percent_decode(value);
        }
    }
    String::new()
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

pub(super) fn lan_ip() -> Option<String> {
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
        .min_dimensions(172, 172)
        .dark_color(svg::Color("#111111"))
        .light_color(svg::Color("#ffffff"))
        .build();
    let start = rendered.find("<svg").unwrap_or(0);
    Some(rendered.get(start..).unwrap_or(&rendered).to_owned())
}

fn preview_text(body: &str, limit: usize) -> String {
    let collapsed = body
        .lines()
        .map(trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    collapsed.chars().take(limit).collect()
}

fn project_item(item: &serde_json::Map<String, Value>) -> Option<Value> {
    let kind = item.get("kind").and_then(Value::as_str).unwrap_or_default();
    let str_of = |key: &str| item.get(key).and_then(Value::as_str).unwrap_or_default();
    match kind {
        "user" => {
            let content = str_of("shown");
            let text = if content.is_empty() {
                str_of("text")
            } else {
                content
            };
            (!trim(text).is_empty()).then(|| json!({ "role": "user", "text": text }))
        }
        "text" => {
            let text = str_of("text");
            (!trim(text).is_empty()).then(|| json!({ "role": "assistant", "text": text }))
        }
        "tool" => {
            let name = str_of("name");
            let label = str_of("label");
            let shown = if !trim(label).is_empty() {
                label.to_owned()
            } else if !trim(name).is_empty() {
                name.to_owned()
            } else {
                "Tool".to_owned()
            };
            Some(json!({ "role": "tool", "name": name, "label": shown }))
        }
        "note" => {
            let text = str_of("text");
            (!trim(text).is_empty()).then(|| json!({ "role": "note", "text": text }))
        }
        "error" => {
            let text = str_of("text");
            (!trim(text).is_empty()).then(|| json!({ "role": "error", "text": text }))
        }
        _ => None,
    }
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
    query: String,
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
    let (path, query) = parse_path(target);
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
        query,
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
    write_response(
        stream,
        code,
        reason,
        "application/json; charset=utf-8",
        raw.as_bytes(),
    );
}

fn parse_body(body: &[u8]) -> Result<Value, (u16, &'static str)> {
    if body.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(body).map_err(|_| (400, "Invalid JSON body"))
}

enum MobileAction {
    State,
    Chat { id: String },
    Mail { id: String },
    Send { id: String, chat: String, text: String },
    Answer { id: String, text: String },
    Access { id: String, mode: String, path: String },
    Stop { id: String },
    Read { id: String },
}

fn route(req: &HttpRequest) -> Result<MobileAction, (u16, &'static str)> {
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/state") => Ok(MobileAction::State),
        ("GET", "/api/chat") => Ok(MobileAction::Chat {
            id: query_param(&req.query, "id"),
        }),
        ("GET", "/api/mail") => Ok(MobileAction::Mail {
            id: query_param(&req.query, "id"),
        }),
        ("POST", "/api/send") => {
            let body = parse_body(&req.body)?;
            Ok(MobileAction::Send {
                id: text(&body, "id").to_owned(),
                chat: text(&body, "chat").to_owned(),
                text: text(&body, "text").to_owned(),
            })
        }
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
    if req.method == "GET" && req.path == "/icon.svg" {
        return write_response(
            &mut stream,
            200,
            "OK",
            "image/svg+xml; charset=utf-8",
            MOBILE_ICON_SVG.as_bytes(),
        );
    }
    if req.method == "GET" && matches!(req.path.as_str(), "/favicon.ico" | "/apple-touch-icon.png") {
        return write_response(&mut stream, 200, "OK", "image/png", MOBILE_ICON_PNG);
    }
    if req.method == "HEAD" && !req.path.starts_with("/api/") {
        let header = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
            MOBILE_HTML.len()
        );
        let _ = stream.write_all(header.as_bytes());
        let _ = stream.flush();
        return;
    }
    if req.method == "GET" && !req.path.starts_with("/api/") {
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
            } else if code == 404 {
                "Not Found"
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
        let (pair_url, pair_qr) = if wifi_on
            && let Some(base) = wifi_url
        {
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

    fn mobile_questions(&self) -> Vec<Value> {
        self.store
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
            .collect()
    }

    fn mobile_agents(&self) -> (Vec<Value>, Vec<Value>) {
        let prefs = self.state("prefs");
        let str_list = |key: &str| -> Vec<&str> {
            prefs
                .get(key)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect()
        };
        let order = str_list("agentOrder");
        let panels_saved = prefs.get("panelsSaved") == Some(&Value::Bool(true));
        let panels = str_list("panels");
        let mut working = Vec::new();
        let mut ranked_agents = Vec::new();
        for (idx, pane) in self.panes().iter().enumerate() {
            let presence = self.presence(pane);
            let raw_status = text(&presence, "status");
            let id = text(pane, "id");
            let name = text(pane, "name");
            let activity = text(&presence, "activity");
            let since = presence.get("since").cloned().unwrap_or(Value::Null);
            if raw_status == "working" {
                working.push(json!({ "id": id, "name": name, "activity": activity, "since": since }));
            }
            if chatty(pane) {
                let status = if raw_status == "needs-you" {
                    "needs"
                } else if raw_status == "working" {
                    "working"
                } else {
                    "idle"
                };
                let role = pane
                    .get("roles")
                    .and_then(Value::as_array)
                    .and_then(|roles| roles.first())
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let open = !panels_saved || panels.contains(&id);
                let rank = order
                    .iter()
                    .position(|other| *other == id)
                    .unwrap_or(order.len() + idx);
                ranked_agents.push((
                    rank,
                    json!({
                        "id": id,
                        "name": name,
                        "role": role,
                        "model": text(pane, "model"),
                        "status": status,
                        "activity": activity,
                        "since": since,
                        "open": open,
                    }),
                ));
            }
        }
        ranked_agents.sort_by_key(|(rank, _)| *rank);
        let agents = ranked_agents.into_iter().map(|(_, agent)| agent).collect();
        (working, agents)
    }

    fn mobile_snapshot(&self) -> Value {
        let questions = self.mobile_questions();
        let (working, agents) = self.mobile_agents();
        let unread_count = self
            .store
            .mail
            .iter()
            .filter(|letter| {
                text(letter, "kind") == "delivery"
                    && !truthy(letter.get("archived"))
                    && !truthy(letter.get("read"))
            })
            .count();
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
                    "preview": preview_text(text(letter, "body"), 160),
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
            "agents": agents,
            "deliveries": deliveries,
            "unreadCount": unread_count,
        })
    }

    fn mobile_chat(&mut self, id: &str) -> Result<Value, (u16, String)> {
        let Some(pane) = self.found(id).filter(|pane| chatty(pane)).cloned() else {
            return Err((404, "Agent not found.".to_owned()));
        };
        let presence = self.presence(&pane);
        let raw_status = text(&presence, "status").to_owned();
        let activity = text(&presence, "activity").to_owned();
        let status = if raw_status == "needs-you" {
            "needs"
        } else if raw_status == "working" {
            "working"
        } else {
            "idle"
        };
        let chat = self
            .chats
            .sessions
            .get(id)
            .map(|session| session.record.clone())
            .or_else(|| self.chats.follows.get(id).map(|follow| follow.record.clone()))
            .or_else(|| self.current(id))
            .unwrap_or_default();
        let (items, busy) = if chat.is_empty() {
            (Vec::new(), raw_status == "working")
        } else if let Some(transcript) = self.transcript(id, &chat) {
            let projected: Vec<Value> = transcript
                .items
                .iter()
                .filter_map(project_item)
                .collect();
            let start = projected.len().saturating_sub(MAX_CHAT_ITEMS);
            let slice = projected.get(start..).unwrap_or_default().to_vec();
            (slice, transcript.busy || raw_status == "working")
        } else {
            (Vec::new(), raw_status == "working")
        };
        Ok(json!({
            "id": id,
            "name": text(&pane, "name"),
            "model": text(&pane, "model"),
            "chat": chat,
            "status": status,
            "activity": activity,
            "busy": busy,
            "items": items,
        }))
    }

    fn mobile_mail(&self, id: &str) -> Result<Value, (u16, String)> {
        let Some(letter) = self
            .store
            .mail
            .iter()
            .find(|letter| text(letter, "id") == id && text(letter, "kind") == "delivery")
        else {
            return Err((404, "Delivery not found.".to_owned()));
        };
        Ok(json!({
            "id": text(letter, "id"),
            "from": text(letter, "from"),
            "fromId": text(letter, "fromId"),
            "title": text(letter, "title"),
            "body": text(letter, "body"),
            "read": truthy(letter.get("read")),
            "at": letter.get("at").cloned().unwrap_or(Value::Null),
        }))
    }

    fn mobile_send(
        &mut self,
        id: String,
        chat: String,
        message: String,
        done: Sender<Result<Value, (u16, String)>>,
    ) {
        if self.found(&id).is_none_or(|pane| !chatty(pane)) {
            done.send(Err((404_u16, "Agent not found.".to_owned()))).ok();
            return;
        }
        if trim(&message).is_empty() {
            done.send(Err((400_u16, "Write a message first.".to_owned())))
                .ok();
            return;
        }
        let args = json!({ "id": id, "chat": chat, "text": message });
        self.operate(
            "send",
            &args,
            Box::new(move |_, outcome| {
                let res = outcome.map_err(|error| (400_u16, error.to_string()));
                done.send(res).ok();
            }),
        );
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
            MobileAction::Chat { id } => {
                done.send(self.mobile_chat(&id)).ok();
            }
            MobileAction::Mail { id } => {
                done.send(self.mobile_mail(&id)).ok();
            }
            MobileAction::Send {
                id,
                chat,
                text: message,
            } => self.mobile_send(id, chat, message, done),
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
        assert_eq!(query_param("id=abc%2D123&x=1", "id"), "abc-123");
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

    #[test]
    fn projects_chat_items_and_previews_cleanly() {
        let mut user = serde_json::Map::new();
        user.insert("kind".into(), "user".into());
        user.insert("text".into(), "Check status".into());
        let projected = project_item(&user).unwrap_or_default();
        assert_eq!(text(&projected, "role"), "user");
        assert_eq!(text(&projected, "text"), "Check status");
        assert_eq!(preview_text("  First line\n\nSecond line  ", 20), "First line Second li");
    }
}
