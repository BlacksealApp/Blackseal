use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    net::{IpAddr, TcpListener, TcpStream, UdpSocket},
    path::Path,
    sync::{
        Arc, OnceLock,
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
const MAX_BODY: usize = 16 * 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(30);
const POLL_WAIT: Duration = Duration::from_millis(100);
const MAX_ITEMS: usize = 40;
const MAX_CHAT_ITEMS: usize = 80;
const MOBILE_GLYPHS: &str = include_str!("mobile_glyphs.json");

fn mobile_html() -> &'static str {
    static HTML: OnceLock<String> = OnceLock::new();
    HTML.get_or_init(|| MOBILE_HTML.replace("__GLYPHS__", MOBILE_GLYPHS))
        .as_str()
}

const MOBILE_ICON_SVG: &str = include_str!("../../../../ui/assets/icon.svg");
const MOBILE_ICON_PNG: &[u8] = include_bytes!("../../../../crates/app/icons/icon.png");

const MOBILE_MANIFEST: &str = r##"{"name":"Blackseal","short_name":"Blackseal","start_url":"/","display":"standalone","background_color":"#0e0f12","theme_color":"#0e0f12","icons":[{"src":"/icon.svg","sizes":"any","type":"image/svg+xml"},{"src":"/apple-touch-icon.png","sizes":"180x180","type":"image/png"}]}"##;
const MOBILE_SW: &str = r#"const CACHE="bsm-shell-v9";
const ASSETS=["/","/manifest.webmanifest","/icon.svg","/apple-touch-icon.png"];
self.addEventListener("install",(e)=>{e.waitUntil(caches.open(CACHE).then((c)=>c.addAll(ASSETS)).catch(()=>{}));self.skipWaiting();});
self.addEventListener("activate",(e)=>{e.waitUntil(caches.keys().then((ks)=>Promise.all(ks.filter((k)=>k!==CACHE).map((k)=>caches.delete(k)))));self.clients.claim();});
self.addEventListener("fetch",(e)=>{
  const u=new URL(e.request.url);
  if(e.request.method!=="GET"||u.origin!==self.location.origin||u.pathname.startsWith("/api/"))return;
  if(u.pathname==="/"||u.pathname==="/index.html"){
    e.respondWith(fetch(e.request).then((r)=>{if(r&&r.ok){const copy=r.clone();caches.open(CACHE).then((c)=>c.put("/",copy)).catch(()=>{});}return r;}).catch(()=>caches.match("/").then((hit)=>hit||new Response("Offline",{status:503,headers:{"Content-Type":"text/plain; charset=utf-8"}}))));
    return;
  }
  e.respondWith(caches.match(e.request).then((hit)=>hit||fetch(e.request)));
});"#;
const MOBILE_HTML: &str = r##"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<meta name="theme-color" content="#0e0f12">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>Blackseal</title>
<style>
:root{color-scheme:dark;--bg:#0e0f12;--bar:#121318;--card:#171920;--card2:#20232c;--line:rgba(255,255,255,.08);--line2:rgba(255,255,255,.14);--text:#f3f4f6;--muted:#9aa0ad;--faint:#6e7482;--accent:#2f9bff;--ok:#34d164;--warn:#ffa31a;--bad:#ff5449;--mono:ui-monospace,"SF Mono","Cascadia Mono",Menlo,monospace;--sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,sans-serif}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0;position:fixed;inset:0;width:100%;height:100%;overflow:hidden;overscroll-behavior:none;background:var(--bg);color:var(--text);font-family:var(--sans);font-size:15px;line-height:1.45;-webkit-font-smoothing:antialiased;-webkit-user-select:none;user-select:none}
button,input,textarea{font:inherit;color:inherit}
input,textarea{-webkit-user-select:text;user-select:text;-webkit-touch-callout:default}
button{background:none;border:0;padding:0;cursor:pointer}
.hidden{display:none!important}
.shell{position:fixed;inset:0;display:flex;flex-direction:column;height:100%;height:100dvh;overflow:hidden;overscroll-behavior:none}
.login-wrap{position:fixed;inset:0;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior-y:contain;display:flex;align-items:center;justify-content:center;padding:24px calc(16px + env(safe-area-inset-right)) 24px calc(16px + env(safe-area-inset-left))}
.login{width:100%;max-width:380px;padding:28px 24px;background:var(--card);border:1px solid var(--line);border-radius:18px}
.mark{width:40px;height:40px;border-radius:11px;overflow:hidden;display:flex;align-items:center;justify-content:center;margin-bottom:14px}
.mark svg{width:40px;height:40px;display:block}
.login h1{margin:0 0 6px;font-size:21px;font-weight:650;letter-spacing:-.02em}
.login p{margin:0 0 18px;color:var(--muted);font-size:14px}
.field{width:100%;background:var(--card2);border:1px solid var(--line);border-radius:12px;padding:11px 13px;outline:none;color:var(--text);font-size:15px}
.field:focus{border-color:var(--accent)}
textarea.field{min-height:68px;resize:vertical;line-height:1.45}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1px solid var(--line);background:var(--card2);color:var(--text);border-radius:999px;padding:8px 14px;font-weight:550;font-size:13.5px;line-height:1;white-space:nowrap}
.btn:not(:has(> *)),.chip:not(:has(> *)){display:inline-block;align-content:center;text-align:center;line-height:1;text-box:trim-both cap alphabetic}
.btn>span,.back>span,.chip>span,.msg-copy>span,.md-copy>span,.tool-toggle>span,.closed-toggle>span{display:block;line-height:1;text-box:trim-both cap alphabetic}
.btn svg{width:15px;height:15px;display:block;flex:none}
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
.back{display:inline-flex;align-items:center;justify-content:center;gap:3px;padding:6px 10px 6px 6px;border-radius:999px;background:var(--card2);border:1px solid var(--line);font-size:13px;font-weight:550;line-height:1;color:var(--text);flex:none}
.back svg{width:16px;height:16px;display:block;flex:none}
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
.chip{display:inline-flex;align-items:center;justify-content:center;gap:5px;border:1px solid var(--line2);background:var(--card2);border-radius:999px;padding:6px 12px;font-size:13px;line-height:1;color:var(--text)}
.stack{display:flex;flex-direction:column;gap:8px;margin-top:10px}
.empty{padding:18px 14px;background:var(--card);border:1px dashed var(--line);border-radius:14px;color:var(--muted);font-size:14px;text-align:center}
.err{color:#f87171;font-size:13px;margin:0 0 12px;padding:10px 12px;border-radius:12px;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.24)}
.login .err{margin:12px 0 0;padding:0;background:none;border:0;min-height:18px}
.tabs{flex:none;display:grid;grid-template-columns:repeat(3,1fr);background:var(--bar);border-top:1px solid var(--line);padding:6px env(safe-area-inset-right) calc(6px + env(safe-area-inset-bottom)) env(safe-area-inset-left)}
.tab{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;padding:6px 4px;border-radius:10px;color:var(--muted);font-size:11px;font-weight:560;line-height:1}
.tab svg{width:20px;height:20px;display:block;flex:none}
.tab.on{color:var(--text)}
.tab.on svg{color:var(--accent)}
.tab-badge{position:absolute;top:2px;left:calc(50% + 6px);min-width:16px;height:16px;padding:0 5px;border-radius:999px;background:var(--accent);color:#fff;font-size:10px;font-weight:700;display:flex;align-items:center;justify-content:center;line-height:1}
.tab-badge.warn{background:var(--warn);color:#111}
.tab-dot{position:absolute;top:4px;left:calc(50% + 8px);width:7px;height:7px;border-radius:50%;background:var(--ok)}
.chat-list{display:flex;flex-direction:column;gap:10px;max-width:680px;margin:0 auto;padding-bottom:8px}
.msg-wrap{display:flex;flex-direction:column;max-width:96%;gap:4px}
.msg-wrap.user{align-self:flex-end;align-items:flex-end;max-width:88%}
.msg-wrap.assistant{align-self:flex-start;align-items:flex-start}
.msg{max-width:100%;padding:10px 13px;border-radius:16px;font-size:14.5px;line-height:1.48;word-break:break-word;-webkit-user-select:text;user-select:text;-webkit-touch-callout:default}
.msg.user{align-self:flex-end;background:#1d3557;border:1px solid rgba(59,130,246,.32);color:#eef4ff;border-bottom-right-radius:5px;white-space:pre-wrap}
.msg.assistant{align-self:flex-start;background:var(--card);border:1px solid var(--line);color:#e6e8ee;border-bottom-left-radius:5px}
.msg-copy{display:inline-flex;align-items:center;justify-content:center;gap:4px;padding:3px 9px;border-radius:999px;font-size:11.5px;font-weight:550;line-height:1;color:var(--faint);background:transparent;-webkit-user-select:none;user-select:none}
.msg-copy:active,.msg-copy.done{color:var(--text);background:var(--card2)}
.msg-copy svg{width:12px;height:12px;display:block;flex:none}
.msg.note,.msg.error{align-self:center;max-width:96%;font-size:12.5px;padding:6px 11px;border-radius:10px;background:var(--card2);color:var(--muted)}
.msg.error{color:#fca5a5;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.24)}
.tool-line{align-self:flex-start;font-size:12px;color:var(--faint);padding:2px 8px;background:var(--card);border:1px solid var(--line);border-radius:999px;max-width:94%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.composer{flex:none;background:var(--bar);border-top:1px solid var(--line);padding:8px calc(10px + env(safe-area-inset-right)) calc(10px + env(safe-area-inset-bottom)) calc(10px + env(safe-area-inset-left))}
.kb-open .composer{padding-bottom:8px}
.attach-strip{display:flex;gap:8px;overflow-x:auto;padding:0 2px 8px;max-width:680px;margin:0 auto;-webkit-overflow-scrolling:touch}
.attach-chip{position:relative;flex:none;display:inline-flex;align-items:center;gap:7px;background:var(--card2);border:1px solid var(--line2);border-radius:10px;padding:4px 8px 4px 5px;max-width:190px;font-size:12.5px;color:var(--text)}
.attach-chip img{width:28px;height:28px;border-radius:6px;object-fit:cover;flex:none}
.attach-chip .ac-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.attach-chip .ac-x{flex:none;width:18px;height:18px;padding:0;border-radius:50%;background:rgba(255,255,255,.12);color:var(--text);display:flex;align-items:center;justify-content:center;font-size:12px;line-height:1}
.composer-in{max-width:680px;margin:0 auto;display:flex;align-items:flex-end;gap:7px}
.attach-btn{flex:none;width:40px;height:40px;padding:0;line-height:0;border-radius:50%;background:var(--card2);border:1px solid var(--line);color:var(--muted);display:flex;align-items:center;justify-content:center}
.attach-btn:active{background:rgba(255,255,255,.12);color:var(--text)}
.attach-btn svg{width:19px;height:19px;display:block;flex:none}
.composer textarea{flex:1;min-width:0;max-height:128px;min-height:40px;height:40px;padding:8px 13px;border-radius:20px;background:var(--card2);border:1px solid var(--line);color:var(--text);font-size:16px;line-height:22px;resize:none;outline:none;overflow-y:hidden;overflow-wrap:break-word;word-break:normal;-webkit-appearance:none}
.composer textarea:focus{border-color:var(--accent)}
.send-btn{flex:none;width:40px;height:40px;padding:0;line-height:0;border-radius:50%;background:var(--accent);color:#fff;display:flex;align-items:center;justify-content:center}
.send-btn svg{width:18px;height:18px;display:block;flex:none}
.send-btn:disabled{opacity:.38}
.reader{max-width:680px;margin:0 auto;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px 16px}
.reader h2{margin:4px 0 8px;font-size:19px;font-weight:660;letter-spacing:-.02em;line-height:1.25}
.reader-body,.body,.md{-webkit-user-select:text;user-select:text;-webkit-touch-callout:default}
.reader-body{margin-top:14px;padding-top:14px;border-top:1px solid var(--line);font-size:15px;line-height:1.58;color:#e5e7ed;word-break:break-word}
.mail-media{margin-top:14px;display:flex;flex-direction:column;gap:12px}
.media-card{background:var(--card2);border:1px solid var(--line);border-radius:12px;overflow:hidden}
.media-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 11px;font-size:13px}
.media-bar b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;min-width:0;flex:1}
.media-img{width:100%;display:block;max-height:62vh;object-fit:contain;background:#0b0c0f;cursor:pointer}
.media-vid{width:100%;display:block;max-height:62vh;background:#0b0c0f}
.media-aud{width:100%;padding:8px 10px 12px;display:block}
.lightbox{position:fixed;inset:0;z-index:50;background:rgba(8,9,12,.96);display:flex;flex-direction:column;padding:calc(12px + env(safe-area-inset-top)) calc(12px + env(safe-area-inset-right)) calc(16px + env(safe-area-inset-bottom)) calc(12px + env(safe-area-inset-left))}
.lightbox-top{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-bottom:10px;flex:none}
.lightbox-top b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;flex:1}
.lightbox-body{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;overflow:auto}
.lightbox-body img{max-width:100%;max-height:100%;object-fit:contain;border-radius:8px}
.md p{margin:0 0 9px}
.md p:last-child{margin-bottom:0}
.md h1,.md h2,.md h3{margin:13px 0 6px;font-size:15.5px;font-weight:650;letter-spacing:-.01em;color:var(--text)}
.md h1:first-child,.md h2:first-child,.md h3:first-child{margin-top:0}
.md ul,.md ol{margin:0 0 9px;padding-left:20px}
.md li{margin:0 0 4px}
.md blockquote{margin:8px 0;padding:4px 0 4px 11px;border-left:2.5px solid var(--line2);color:var(--muted)}
.md hr{border:0;border-top:1px solid var(--line);margin:12px 0}
.md code{font-family:var(--mono);font-size:.84em;background:rgba(255,255,255,.08);padding:1.5px 5px;border-radius:5px;overflow-wrap:anywhere}
.md pre{margin:9px 0;padding:10px 12px;border-radius:10px;background:#0b0c0f;border:1px solid var(--line);overflow-x:auto;font-family:var(--mono);font-size:12.5px;line-height:1.5;color:#dbe0ea;-webkit-overflow-scrolling:touch}
.md pre code{background:none;padding:0;border-radius:0;font-size:inherit;overflow-wrap:normal}
.md-code-wrap{position:relative;margin:9px 0}
.md-code-wrap pre{margin:0;padding-top:34px}
.md-copy{position:absolute;top:6px;right:6px;display:inline-flex;align-items:center;gap:4px;font-size:11.5px;font-weight:600;line-height:1;padding:5px 10px;border-radius:999px;background:var(--accent);color:#fff;-webkit-user-select:none;user-select:none}
.md-copy:active{opacity:.8}
.md-copy.done{background:var(--ok);color:#0b140d}
.md-copy svg{width:11px;height:11px;display:block;flex:none}
.file-chip{display:inline-flex;align-items:center;padding:1px 6px;border-radius:6px;background:rgba(47,155,255,.15);border:1px solid rgba(47,155,255,.28);color:#8ec8ff;font-family:var(--mono);font-size:.84em;overflow-wrap:anywhere}
.md-link{color:#6ec0ff;text-decoration:none;border-bottom:1px solid rgba(110,192,255,.35)}
.tool-group{align-self:flex-start;max-width:96%}
.tool-toggle{display:inline-flex;align-items:center;justify-content:center;gap:6px;font-size:12px;font-weight:550;line-height:1;color:var(--muted);padding:4px 10px;background:var(--card);border:1px solid var(--line);border-radius:999px}
.tool-toggle svg{width:13px;height:13px;display:block;flex:none}
.tool-group-body{display:flex;flex-direction:column;gap:4px;margin-top:5px;padding-left:6px}
.msg-files{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px}
.msg-file{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:7px;background:rgba(255,255,255,.12);font-size:12px;color:#e8f1ff}
.chev{color:var(--faint);flex:none}
.av{position:relative;flex:none;width:34px;height:34px;padding:0;line-height:0;font-size:0;border-radius:10px;background:var(--u-bg,#1e232c);color:var(--u-ink,#94a3b8);display:flex;align-items:center;justify-content:center;border:1px solid rgba(255,255,255,.06);box-sizing:border-box}
.av svg{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:18px;height:18px;display:block;flex:none}
.av-sm{width:28px;height:28px;border-radius:8px}
.av-sm svg{width:16px;height:16px}
.av-claude{--u-bg:#2d1e19;--u-ink:#f2845c}
.av-codex{--u-bg:#142922;--u-ink:#34d399}
.av-gemini{--u-bg:#182438;--u-ink:#60a5fa}
.av-openrouter{--u-bg:#241d38;--u-ink:#a78bfa}
.av-teal{--u-bg:#122929;--u-ink:#2dd4bf}
.av-amber{--u-bg:#2d2014;--u-ink:#fb923c}
.av-rose{--u-bg:#2e1820;--u-ink:#fb7185}
.av-sky{--u-bg:#142636;--u-ink:#38bdf8}
.av-indigo{--u-bg:#1e1f38;--u-ink:#818cf8}
.av-local{--u-bg:#20252f;--u-ink:#9fb0c8}
.av-shell{--u-bg:#1e232c;--u-ink:#94a3b8}
.agent-icon{width:34px;height:34px;padding:0;line-height:0;border-radius:10px;background:var(--card2);border:1px solid var(--line);display:flex;align-items:center;justify-content:center;font-weight:650;font-size:13.5px;color:var(--text);flex:none}
.agent-main{flex:1;min-width:0}
.agent-top{display:flex;align-items:center;gap:7px}
.closed-toggle{width:100%;display:flex;align-items:center;gap:8px;padding:10px 4px;margin:8px 0 6px;color:var(--muted);font-size:12px;font-weight:650;line-height:1;text-transform:uppercase;letter-spacing:.06em}
.closed-toggle svg{width:14px;height:14px;display:block;flex:none}
.closed-toggle .dot{margin-left:2px}
.closed-toggle .count{margin-left:auto}
.card.closed{opacity:.76}
.pc-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;margin-bottom:4px}
@media (max-width:360px){.pc-grid{grid-template-columns:1fr}}
.pc-card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:5px;min-width:0}
.pc-card.preferred{border-color:rgba(59,130,246,.42);box-shadow:inset 0 0 0 1px rgba(59,130,246,.16)}
.pc-top{display:flex;align-items:center;gap:7px;min-width:0}
.pc-name{display:block;line-height:1;text-box:trim-both cap alphabetic;font-weight:630;font-size:14px;color:var(--text);padding-block:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
.pc-pill{display:inline-block;align-content:center;line-height:1;text-box:trim-both cap alphabetic;font-size:10px;font-weight:650;letter-spacing:.03em;text-transform:uppercase;padding:3px 6px;border-radius:999px;background:var(--card2);color:var(--muted);flex:none}
.pc-pill.active{background:rgba(59,130,246,.18);color:#8ec8ff}
.pc-meta{font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dot.online{background:var(--ok)}
.dot.offline{background:var(--faint)}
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
    <div id="attachStrip" class="attach-strip hidden"></div>
    <input id="fileInput" type="file" multiple hidden>
    <div class="composer-in">
      <button id="attachBtn" class="attach-btn" type="button" aria-label="Attach files"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg></button>
      <textarea id="msgInput" rows="1" placeholder="Message agent..."></textarea>
      <button id="sendBtn" class="send-btn" type="submit" aria-label="Send"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg></button>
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
let state = { host: "Blackseal", questions: [], working: [], agents: [], deliveries: [], unreadCount: 0, computers: [] };
let tab = "home";
let openAgentId = null;
let openChat = null;
let openMail = null;
let sending = false;
let online = true;
let closedOpen = false;
let pendingFiles = [];
let hostsOpen = false;
const HOSTS_KEY = "bsm_hosts";
let savedHosts = loadSavedHosts();
let hostStatus = {};
let failCount = 0;
function loadSavedHosts() {
  try {
    const raw = JSON.parse(localStorage.getItem(HOSTS_KEY) || "[]");
    if (Array.isArray(raw)) return raw.filter((h) => h && typeof h.url === "string" && h.url.trim());
  } catch {}
  return [];
}
function saveHosts(list) {
  savedHosts = list;
  try { localStorage.setItem(HOSTS_KEY, JSON.stringify(list)); } catch {}
}
let probingHosts = false;
function isSafeHttpUrl(url) {
  return /^https?:\/\//i.test(String(url || ""));
}
function normHostUrl(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  const host = s.replace(/\/.*$/, "").replace(/:\d+$/, "");
  const isLan = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/i.test(host) || /\.local$/i.test(host);
  return (isLan ? "http://" : "https://") + s;
}
function editingHostDrawer() {
  const a = document.activeElement;
  return !!(hostsOpen && a && (a.id === "hostUrlInput" || a.id === "hostNameInput"));
}
function onlineBackupHost() {
  const here = location.origin.replace(/\/+$/, "");
  for (const h of savedHosts) {
    const u = normHostUrl(h.url);
    if (u && u !== here && hostStatus[u] && hostStatus[u].online) {
      return { url: u, name: h.name || hostStatus[u].host || u };
    }
  }
  return null;
}
async function pingHost(url) {
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const tm = ctrl ? setTimeout(() => ctrl.abort(), 3000) : null;
  try {
    const res = await fetch(url + "/api/ping", { cache: "no-store", signal: ctrl ? ctrl.signal : undefined });
    if (!res.ok) return { online: false, host: "" };
    const data = await res.json();
    return { online: !!data.ok, host: String(data.host || "") };
  } catch {
    return { online: false, host: "" };
  } finally {
    if (tm) clearTimeout(tm);
  }
}
async function probeSavedHosts() {
  if (probingHosts) return false;
  probingHosts = true;
  try {
    const here = location.origin.replace(/\/+$/, "");
    const others = savedHosts.filter((h) => normHostUrl(h.url) !== here);
    let changed = false;
    await Promise.all(others.map(async (h) => {
      const u = normHostUrl(h.url);
      if (!isSafeHttpUrl(u)) return;
      const prev = hostStatus[u];
      const res = await pingHost(u);
      hostStatus[u] = res;
      if (!prev || prev.online !== res.online || prev.host !== res.host) changed = true;
    }));
    return changed;
  } finally {
    probingHosts = false;
  }
}
const openToolGroups = new Set();

const GLYPHS_DATA = __GLYPHS__;
const GLYPH_KEYS = Object.keys(GLYPHS_DATA.r).map((k) => "glyph-grid-" + k).filter((k) => k !== "glyph-grid-21");
const SIGILS = {
  sparkles: '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/>',
  compass: '<circle cx="12" cy="12" r="8.25"/><polygon points="15.1 8.9 13.3 13.3 8.9 15.1 10.7 10.7 15.1 8.9"/>',
  code: '<path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  lines: '<line x1="5" y1="7" x2="19" y2="7"/><line x1="5" y1="12" x2="19" y2="12"/><line x1="5" y1="17" x2="19" y2="17"/>',
  flask: '<path d="M9.5 4h5"/><path d="M10.2 4v5.2L5.8 18.2a1.3 1.3 0 0 0 1.2 1.8h10a1.3 1.3 0 0 0 1.2-1.8l-4.4-9V4"/><path d="M7.6 15.2h8.8"/>',
  globe: '<circle cx="12" cy="12" r="8.25"/><ellipse cx="12" cy="12" rx="3.7" ry="8.25"/><path d="M4.2 9.2h15.6M4.2 14.8h15.6"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  chip: '<rect width="14" height="14" x="5" y="5" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v3M15 19v3M2 15h3M2 9h3M19 15h3M19 9h3M9 2v3M9 19v3"/>',
  layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
};
const KNOWN_COLORS = new Set(["gemini","claude","codex","openrouter","teal","amber","rose","indigo","local","sky","shell"]);
function defaultGlyph(id) {
  let h = 0;
  const s = String(id || "");
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) >>> 0;
  return GLYPH_KEYS[h % GLYPH_KEYS.length] || "glyph-grid-1";
}
function glyphArt(key) {
  let rec = null;
  if (key.startsWith("glyph-grid-")) rec = GLYPHS_DATA.r[key.slice(11)];
  else if (/^glyph-\d+(?:-\d+){0,2}$/.test(key)) {
    const mapped = GLYPHS_DATA.o[key.slice(6)];
    if (mapped) rec = GLYPHS_DATA.r[mapped];
  }
  if (!rec) return null;
  return '<g transform="scale(' + (24 / 108) + ')" stroke="none" fill="currentColor">' + rec.map((i) => GLYPHS_DATA.p[i] || "").join("") + '</g>';
}
function findAgent(id) {
  return (state.agents || []).find((x) => x.id === id) || null;
}
function avatarHtml(a, sm) {
  if (!a) return "";
  const rawIcon = (a.look && a.look.icon ? String(a.look.icon) : "").toLowerCase();
  const art = SIGILS[rawIcon] || glyphArt(rawIcon) || glyphArt(defaultGlyph(a.id || "")) || SIGILS.sparkles;
  const ownColor = a.look && a.look.color ? String(a.look.color) : "";
  const isHex = /^#[0-9a-f]{6}$/i.test(ownColor);
  const prov = KNOWN_COLORS.has(ownColor) ? ownColor : (KNOWN_COLORS.has(a.kind) ? a.kind : "shell");
  const cls = "av" + (sm ? " av-sm" : "") + (isHex ? "" : " av-" + prov);
  const style = isHex ? ' style="--u-bg:color-mix(in srgb,' + ownColor + ' 22%,#15171c);--u-ink:' + ownColor + '"' : "";
  const sz = sm ? 16 : 18;
  return '<span class="' + cls + '"' + style + ' aria-hidden="true"><svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" preserveAspectRatio="xMidYMid meet" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + art + '</svg></span>';
}

let maxViewportH = window.visualViewport ? window.visualViewport.height : window.innerHeight;
let lastRenderedHtml = "";
let isComposing = false;
function isInputFocused() {
  const a = document.activeElement;
  return !!(a && (a.tagName === "TEXTAREA" || a.tagName === "INPUT"));
}
function hasSelectionInBody() {
  const body = el("pageBody");
  const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
  if (!body || !sel || sel.isCollapsed || !sel.rangeCount) return false;
  return body.contains(sel.anchorNode) || body.contains(sel.focusNode);
}
const COPY_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
function msgCopyText(node) {
  const hidden = Array.from(node.querySelectorAll(".md-copy"));
  const prev = hidden.map((n) => n.style.display);
  hidden.forEach((n) => { n.style.display = "none"; });
  const text = (node.innerText || node.textContent || "").trim();
  hidden.forEach((n, idx) => { n.style.display = prev[idx]; });
  return text;
}
function copyText(text) {
  const value = String(text || "");
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(value).catch(() => fallbackCopy(value));
  }
  return Promise.resolve(fallbackCopy(value));
}
function fallbackCopy(value) {
  const ta = document.createElement("textarea");
  ta.value = value;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "-9999px";
  ta.style.left = "-9999px";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, value.length);
  try { document.execCommand("copy"); } catch {}
  document.body.removeChild(ta);
}
function syncViewport() {
  const shell = el("appView");
  if (!shell) return;
  const vv = window.visualViewport;
  if (!vv) return;
  const active = isInputFocused();
  if (!active && vv.height > maxViewportH) maxViewportH = vv.height;
  if (!active && Math.abs(window.innerHeight - maxViewportH) < 40) maxViewportH = Math.max(maxViewportH, window.innerHeight);
  const baseline = Math.max(window.innerHeight, maxViewportH);
  const kb = vv.height < baseline - 90 || (active && vv.height < window.screen.height * 0.78);
  shell.classList.toggle("kb-open", kb);
  if (kb) {
    if (window.scrollY !== 0) window.scrollTo(0, 0);
    shell.style.top = Math.max(0, vv.offsetTop) + "px";
    shell.style.bottom = "auto";
    shell.style.left = "0px";
    shell.style.right = "0px";
    shell.style.height = vv.height + "px";
    if (openAgentId) {
      const sc = el("scroller");
      if (sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 260) {
        requestAnimationFrame(() => { sc.scrollTop = sc.scrollHeight; });
      }
    }
  } else {
    shell.style.top = "";
    shell.style.bottom = "";
    shell.style.left = "";
    shell.style.right = "";
    shell.style.height = "";
  }
}
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", syncViewport);
  window.visualViewport.addEventListener("scroll", syncViewport);
}
window.addEventListener("orientationchange", () => {
  maxViewportH = window.innerHeight;
  setTimeout(syncViewport, 180);
});

const el = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function inlineMd(s) {
  let out = esc(s);
  out = out.replace(/\[([^\]]+)\]\((file:\/\/[^)\s]+)\)/g, (_, label) => '<span class="file-chip">' + label + '</span>');
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => '<a class="md-link" href="' + url + '" target="_blank" rel="noopener">' + label + '</a>');
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>");
  out = out.replace(/(file:\/\/\/[^\s<)]+)/g, (full) => {
    const base = full.split("/").pop().split("#")[0] || full;
    return '<span class="file-chip">' + base + '</span>';
  });
  return out;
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
      const clean = code.replace(/\n$/, "");
      out += '<div class="md-code-wrap"><button class="md-copy" type="button" data-copy-code="1" aria-label="Copy code">' + COPY_ICON_SVG + '<span>Copy</span></button><pre><code>' + esc(clean) + '</code></pre></div>';
      continue;
    }
    const lines = part.split("\n");
    let listTag = "";
    let para = [];
    const flushPara = () => {
      if (para.length) { out += "<p>" + para.map(inlineMd).join("<br>") + "</p>"; para = []; }
    };
    const closeList = () => {
      if (listTag) { out += "</" + listTag + ">"; listTag = ""; }
    };
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) { flushPara(); closeList(); continue; }
      if (/^---+$/.test(trimmed)) { flushPara(); closeList(); out += "<hr>"; continue; }
      const h = trimmed.match(/^#{1,3}\s+(.+)$/);
      if (h) { flushPara(); closeList(); out += "<h3>" + inlineMd(h[1]) + "</h3>"; continue; }
      const q = trimmed.match(/^>\s?(.*)$/);
      if (q) { flushPara(); closeList(); out += "<blockquote>" + inlineMd(q[1]) + "</blockquote>"; continue; }
      const ul = trimmed.match(/^[-*]\s+(.+)$/);
      if (ul) { flushPara(); if (listTag !== "ul") { closeList(); out += "<ul>"; listTag = "ul"; } out += "<li>" + inlineMd(ul[1]) + "</li>"; continue; }
      const ol = trimmed.match(/^\d+\.\s+(.+)$/);
      if (ol) { flushPara(); if (listTag !== "ol") { closeList(); out += "<ol>"; listTag = "ol"; } out += "<li>" + inlineMd(ol[1]) + "</li>"; continue; }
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
        avatarHtml(a, true) +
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
  const workHtml = work.length ? work.map((w) => {
    const ag = findAgent(w.id) || w;
    return '<div class="card"><div class="row">' +
      '<button type="button" style="flex:1;min-width:0;text-align:left;display:flex;align-items:center;gap:11px" data-open-agent="' + esc(w.id) + '">' +
        avatarHtml(ag, false) +
        '<div style="min-width:0;flex:1"><div class="meta" style="margin-bottom:2px"><span class="dot working"></span><strong style="color:var(--text)">' + esc(w.name || "Agent") + '</strong><span>' + esc(ago(w.since)) + '</span></div>' +
        '<p class="sub">' + esc(w.activity || "Working...") + '</p></div>' +
      '</button>' +
      '<button class="btn sm bad" type="button" data-stop="' + esc(w.id) + '">Stop</button>' +
    '</div></div>';
  }).join("") : '<div class="empty">No agents working right now.</div>';

  const pcs = Array.isArray(state.computers) ? state.computers : [];
  const onlinePcs = pcs.filter((c) => c.online === true).length;
  const here = location.origin.replace(/\/+$/, "");
  const otherHosts = savedHosts.filter((h) => normHostUrl(h.url) !== here);
  const hostItems = otherHosts.map((h) => {
    const u = normHostUrl(h.url);
    const st = hostStatus[u];
    const dotCls = st && st.online ? "online" : "offline";
    const meta = st && st.online ? "Online · Tap to switch" : "Offline";
    return '<div class="pc-card">' +
      '<button type="button" style="text-align:left;width:100%;display:flex;flex-direction:column;gap:4px" data-switch-host="' + esc(u) + '">' +
        '<div class="pc-top"><span class="dot ' + dotCls + '"></span><span class="pc-name">' + esc(h.name || (st && st.host) || u) + '</span><span class="pc-pill">' + (st && st.online ? "Switch" : "Host") + '</span></div>' +
        '<div class="pc-meta">' + esc(meta) + '</div>' +
      '</button>' +
    '</div>';
  }).join("");
  const hostsDrawer = hostsOpen ? '<div class="card" style="margin-top:8px">' +
    '<div class="meta"><span>Backup Host URL</span></div>' +
    '<div class="stack">' +
      '<input id="hostUrlInput" class="field" placeholder="https://workstation.tailnet.ts.net" autocomplete="off" spellcheck="false">' +
      '<input id="hostNameInput" class="field" placeholder="Label (optional, e.g. Workstation)">' +
      '<div class="actions"><button class="btn sm primary" type="button" data-add-host="1">Add Host</button><button class="btn sm" type="button" data-toggle-hosts="1">Done</button></div>' +
    '</div>' +
    (otherHosts.length ? '<div class="stack" style="margin-top:10px">' + otherHosts.map((h) => '<div class="row"><span class="sub">' + esc(h.name || h.url) + '</span><button class="btn sm bad" type="button" data-rm-host="' + esc(h.url) + '">Remove</button></div>').join("") + '</div>' : "") +
  '</div>' : "";
  const pcHtml = (pcs.length || hostItems) ? '<div class="pc-grid">' + pcs.map((c) => {
    const isHost = !!c.host;
    const isOnline = c.online === true;
    const isGpu = !!c.preferred && !isHost;
    const dotCls = isOnline ? "online" : "offline";
    const jobs = Number(c.activeJobs || 0);
    const pill = isHost
      ? '<span class="pc-pill active">Host</span>'
      : jobs > 0
        ? '<span class="pc-pill active">Running</span>'
        : isGpu
          ? '<span class="pc-pill">GPU</span>'
          : isOnline
            ? '<span class="pc-pill">Worker</span>'
            : '<span class="pc-pill">Paired</span>';
    const gpuText = c.gpu || (c.os ? String(c.os) : isOnline ? "Ready" : "Offline");
    const meta = jobs > 0 && c.maxJobs ? gpuText + " · " + jobs + "/" + c.maxJobs + " jobs" : gpuText;
    return '<div class="pc-card' + (isHost ? " preferred" : "") + '">' +
      '<div class="pc-top"><span class="dot ' + dotCls + '"></span><span class="pc-name">' + esc(c.name || "Computer") + '</span>' + pill + '</div>' +
      '<div class="pc-meta">' + esc(meta) + '</div>' +
    '</div>';
  }).join("") + hostItems + '</div>' + hostsDrawer : hostsDrawer;

  return '<div class="container">' +
    '<section class="sec"><div class="sec-head"><span>Computers</span><span style="display:flex;align-items:center;gap:6px"><span class="count">' + onlinePcs + ' online</span><button type="button" class="btn sm" style="padding:4px 9px;font-size:10.5px;text-transform:none;letter-spacing:0" data-toggle-hosts="1">Hosts</button></span></div>' + pcHtml + '</section>' +
    '<section class="sec"><div class="sec-head"><span>Needs you</span><span class="count">' + qs.length + '</span></div>' + needHtml + '</section>' +
    '<section class="sec"><div class="sec-head"><span>Working now</span><span class="count">' + work.length + '</span></div>' + workHtml + '</section>' +
  '</div>';
}

function renderAgentCard(a, closed) {
  const st = a.status === "working" ? (a.activity || "Working...") : a.status === "needs" ? "Needs your input" : "Ready";
  const meta = [a.model || "", a.role || ""].filter(Boolean).join(" · ");
  return '<button class="card tap' + (closed ? " closed" : "") + '" type="button" data-open-agent="' + esc(a.id) + '">' +
    '<div class="row">' +
      avatarHtml(a, false) +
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
  return '<div class="container">' + list.map((m) => {
    const ag = findAgent(m.fromId);
    const fc = Number(m.fileCount || 0);
    const fMeta = fc ? '<span>' + fc + (fc === 1 ? ' file' : ' files') + '</span>' : "";
    return '<button class="card tap' + (m.read ? "" : " unread") + '" type="button" data-open-mail="' + esc(m.id) + '">' +
      '<div class="row-start" style="align-items:center">' +
        (ag ? avatarHtml(ag, false) : "") +
        '<div style="flex:1;min-width:0">' +
          '<div class="meta"><span>' + esc(m.from || "Agent") + '</span><span>' + esc(ago(m.at)) + '</span>' + fMeta + '</div>' +
          '<div class="title">' + esc(m.title || "Finished work") + '</div>' +
          '<p class="sub">' + esc(m.preview || "") + '</p>' +
        '</div>' +
        '<svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>' +
      '</div></button>';
  }).join("") + '</div>';
}

function renderChat() {
  if (!openChat) return '<div class="container"><div class="empty">Loading conversation...</div></div>';
  const items = Array.isArray(openChat.items) ? openChat.items : [];
  if (!items.length) return '<div class="container"><div class="empty">No messages yet. Send a prompt below to start.</div></div>';
  const out = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i];
    if (item.role === "tool") {
      const start = i;
      const run = [];
      while (i < items.length && items[i].role === "tool") { run.push(items[i]); i++; }
      const key = openAgentId + ":" + start + ":" + run.length;
      const isOpen = openToolGroups.has(key);
      const label = run.length === 1 ? esc(run[0].label || run[0].name || "Tool") : run.length + " steps";
      const chev = isOpen
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';
      const body = isOpen ? '<div class="tool-group-body">' + run.map((t) => '<div class="tool-line">' + esc(t.label || t.name || "Tool") + '</div>').join("") + '</div>' : "";
      out.push('<div class="tool-group"><button type="button" class="tool-toggle" data-tool-group="' + esc(key) + '">' + chev + '<span>' + label + '</span></button>' + body + '</div>');
      continue;
    }
    i++;
    if (item.role === "user") {
      const files = Array.isArray(item.files) && item.files.length
        ? '<div class="msg-files">' + item.files.map((f) => '<span class="msg-file">' + esc(f.name || "File") + '</span>').join("") + '</div>'
        : "";
      out.push('<div class="msg-wrap user"><div class="msg user">' + esc(item.text || "") + files + '</div><button class="msg-copy" type="button" data-copy-msg="1">' + COPY_ICON_SVG + '<span>Copy</span></button></div>');
    } else if (item.role === "assistant") out.push('<div class="msg-wrap assistant"><div class="msg assistant">' + renderMd(item.text || "") + '</div><button class="msg-copy" type="button" data-copy-msg="1">' + COPY_ICON_SVG + '<span>Copy</span></button></div>');
    else if (item.role === "error") out.push('<div class="msg error">' + esc(item.text || "") + '</div>');
    else out.push('<div class="msg note">' + esc(item.text || "") + '</div>');
  }
  return '<div class="chat-list">' + out.join("") + '</div>';
}

function fmtBytes(n) {
  n = Number(n || 0);
  if (!n) return "";
  if (n < 1024) return n + " B";
  if (n < 1048576) return Math.round(n / 102.4) / 10 + " KB";
  return Math.round(n / 104857.6) / 10 + " MB";
}

function mailFileUrl(id, n, dl) {
  return "/api/mail-file?id=" + encodeURIComponent(id) + "&n=" + encodeURIComponent(n) + "&token=" + encodeURIComponent(token) + (dl ? "&dl=1" : "");
}

function renderReader() {
  if (!openMail) return "";
  const files = Array.isArray(openMail.files) ? openMail.files : [];
  const mediaHtml = files.length
    ? '<div class="mail-media">' + files.map((f) => {
        const url = mailFileUrl(openMail.id, f.n, false);
        const dlUrl = mailFileUrl(openMail.id, f.n, true);
        const sz = f.size ? ' <span style="color:var(--muted);font-weight:400">' + esc(fmtBytes(f.size)) + '</span>' : "";
        if (!f.exists) return '<div class="media-card"><div class="media-bar"><b>' + esc(f.name || "File") + '</b><span style="color:var(--muted)">Missing on host</span></div></div>';
        if (f.kind === "image") {
          return '<div class="media-card"><div class="media-bar"><b>' + esc(f.name) + sz + '</b><a class="btn sm" href="' + esc(dlUrl) + '" download="' + esc(f.name) + '">Save</a></div><img class="media-img" src="' + esc(url) + '" alt="' + esc(f.name) + '" loading="lazy" data-lightbox="' + esc(url) + '" data-lb-name="' + esc(f.name) + '" data-lb-dl="' + esc(dlUrl) + '"></div>';
        }
        if (f.kind === "video") {
          return '<div class="media-card"><div class="media-bar"><b>' + esc(f.name) + sz + '</b><a class="btn sm" href="' + esc(dlUrl) + '" download="' + esc(f.name) + '">Save</a></div><video class="media-vid" src="' + esc(url) + '" controls playsinline preload="metadata"></video></div>';
        }
        if (f.kind === "audio") {
          return '<div class="media-card"><div class="media-bar"><b>' + esc(f.name) + sz + '</b><a class="btn sm" href="' + esc(dlUrl) + '" download="' + esc(f.name) + '">Save</a></div><audio class="media-aud" src="' + esc(url) + '" controls preload="metadata"></audio></div>';
        }
        return '<div class="media-card"><div class="media-bar"><b>' + esc(f.name) + sz + '</b><a class="btn sm primary" href="' + esc(url) + '" target="_blank" rel="noopener">Open</a><a class="btn sm" href="' + esc(dlUrl) + '" download="' + esc(f.name) + '">Save</a></div></div>';
      }).join("") + '</div>'
    : "";
  return '<div class="reader">' +
    '<div class="meta"><span>' + esc(openMail.from || "Agent") + '</span><span>' + esc(ago(openMail.at)) + '</span></div>' +
    '<h2>' + esc(openMail.title || "Finished work") + '</h2>' +
    mediaHtml +
    '<div class="reader-body">' + renderMd(openMail.body || "") + '</div>' +
  '</div>';
}

function render(force) {
  renderTop();
  renderTabs();
  el("composer").classList.toggle("hidden", !openAgentId);
  const body = el("pageBody");
  if (!force && hasSelectionInBody()) return;
  let next = "";
  if (openAgentId) next = renderChat();
  else if (openMail) next = renderReader();
  else if (tab === "agents") next = renderAgents();
  else if (tab === "inbox") next = renderInbox();
  else next = renderHome();
  if (!force && next === lastRenderedHtml) return;
  lastRenderedHtml = next;
  body.innerHTML = next;
}

function editingBodyField() {
  const body = el("pageBody");
  const a = document.activeElement;
  return !!(body && a && body.contains(a) && (a.tagName === "TEXTAREA" || a.tagName === "INPUT"));
}

async function refresh() {
  try {
    state = await api("/api/state");
    online = true;
    failCount = 0;
    showError("");
    if (!editingHostDrawer() && !editingBodyField()) render(false);
    if (savedHosts.length) {
      probeSavedHosts().then((changed) => {
        if (changed && tab === "home" && !openAgentId && !openMail && !editingHostDrawer() && !editingBodyField()) render(false);
      });
    }
  } catch (err) {
    if (token) {
      online = false;
      failCount += 1;
      renderTop();
      if (savedHosts.length) {
        await probeSavedHosts();
        const backup = failCount >= 2 ? onlineBackupHost() : null;
        if (backup) {
          const box = el("netErr");
          box.innerHTML = esc(state.host || "This computer") + " is unreachable. " + '<button type="button" class="btn sm primary" style="margin-left:8px" data-switch-host="' + esc(backup.url) + '">Switch to ' + esc(backup.name) + '</button>';
          box.classList.remove("hidden");
          return;
        }
      }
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
    render(false);
    if ((scrollEnd || nearBottom) && !hasSelectionInBody()) scroller.scrollTop = scroller.scrollHeight;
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
    render(true);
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

let lastValLen = 0;
function autoSize(force) {
  const box = el("msgInput");
  if (!box || (isComposing && !force)) return;
  const val = box.value || "";
  if (!val) {
    lastValLen = 0;
    if (box.style.height !== "40px") box.style.height = "40px";
    if (box.style.overflowY !== "hidden") box.style.overflowY = "hidden";
    return;
  }
  const prevH = parseFloat(box.style.height) || 40;
  const prevScroll = box.scrollTop;
  const grew = val.length >= lastValLen && !force;
  lastValLen = val.length;
  if (grew) {
    const needed = Math.max(prevH, Math.min(128, box.scrollHeight));
    if (needed !== prevH) box.style.height = needed + "px";
  } else {
    box.style.height = "40px";
    const needed = Math.max(40, Math.min(128, box.scrollHeight));
    box.style.height = needed + "px";
  }
  const nextOverflow = box.scrollHeight > 128 ? "auto" : "hidden";
  if (box.style.overflowY !== nextOverflow) box.style.overflowY = nextOverflow;
  if (nextOverflow === "auto") box.scrollTop = prevScroll;
}

function renderAttachments() {
  const strip = el("attachStrip");
  if (!pendingFiles.length) { strip.classList.add("hidden"); strip.innerHTML = ""; return; }
  strip.classList.remove("hidden");
  strip.innerHTML = pendingFiles.map((f, i) =>
    '<div class="attach-chip">' +
      (f.preview ? '<img src="' + f.preview + '" alt="">' : '') +
      '<span class="ac-name">' + esc(f.name) + '</span>' +
      '<button type="button" class="ac-x" data-rm-attach="' + i + '" aria-label="Remove">×</button>' +
    '</div>'
  ).join("");
}

function bufToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 32768) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  }
  return btoa(bin);
}

async function readPickedFile(file) {
  const name = file.name || "photo.jpg";
  if (file.type && file.type.startsWith("image/") && file.size > 900 * 1024) {
    try {
      const bmp = await createImageBitmap(file);
      const maxDim = 2048;
      const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(bmp.width * scale));
      c.height = Math.max(1, Math.round(bmp.height * scale));
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      const blob = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.85));
      if (blob) {
        const outName = name.replace(/\.[^.]+$/, "") + ".jpg";
        const data = bufToBase64(await blob.arrayBuffer());
        return { name: outName, data, preview: URL.createObjectURL(blob) };
      }
    } catch {}
  }
  const data = bufToBase64(await file.arrayBuffer());
  const preview = file.type && file.type.startsWith("image/") ? URL.createObjectURL(file) : "";
  return { name, data, preview };
}

el("attachBtn").addEventListener("click", () => el("fileInput").click());
el("fileInput").addEventListener("change", async (e) => {
  const list = Array.from(e.target.files || []);
  e.target.value = "";
  for (const file of list) {
    if (pendingFiles.length >= 6) break;
    if (file.size > 10 * 1024 * 1024 && !(file.type && file.type.startsWith("image/"))) {
      showError(file.name + " is over 10 MB.");
      continue;
    }
    try {
      pendingFiles.push(await readPickedFile(file));
    } catch {
      showError("Could not read " + (file.name || "file") + ".");
    }
  }
  renderAttachments();
});

el("msgInput").addEventListener("compositionstart", () => { isComposing = true; });
el("msgInput").addEventListener("compositionend", () => { isComposing = false; autoSize(true); });
el("msgInput").addEventListener("input", () => {
  if (isComposing) return;
  requestAnimationFrame(() => autoSize(false));
});
el("msgInput").addEventListener("focus", () => {
  syncViewport();
  setTimeout(syncViewport, 80);
  setTimeout(syncViewport, 260);
});
el("msgInput").addEventListener("blur", () => setTimeout(syncViewport, 120));

el("composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!openAgentId || sending) return;
  const box = el("msgInput");
  const text = box.value.trim();
  if (!text && !pendingFiles.length) return;
  sending = true;
  el("sendBtn").disabled = true;
  try {
    const chatId = openChat && openChat.chat ? openChat.chat : "";
    const blobs = pendingFiles.map((f) => ({ name: f.name, data: f.data }));
    await api("/api/send", { method: "POST", body: JSON.stringify({ id: openAgentId, chat: chatId, text, blobs }) });
    for (const f of pendingFiles) if (f.preview) URL.revokeObjectURL(f.preview);
    pendingFiles = [];
    renderAttachments();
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
  const lbImg = e.target.closest("[data-lightbox]");
  if (lbImg) {
    const old = document.getElementById("lb");
    if (old) old.remove();
    const box = document.createElement("div");
    box.id = "lb";
    box.className = "lightbox";
    box.innerHTML = '<div class="lightbox-top"><b>' + esc(lbImg.dataset.lbName || "") + '</b><a class="btn sm" href="' + esc(lbImg.dataset.lbDl || lbImg.dataset.lightbox) + '" download="' + esc(lbImg.dataset.lbName || "") + '">Save</a><button class="btn sm" type="button" data-close-lb="1">Close</button></div><div class="lightbox-body"><img src="' + esc(lbImg.dataset.lightbox) + '" alt=""></div>';
    document.body.appendChild(box);
    return;
  }
  const btn = e.target.closest("button");
  if (!btn) return;
  try {
    if (btn.dataset.closeLb) {
      const old = document.getElementById("lb");
      if (old) old.remove();
      return;
    }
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
      render(true);
      return refresh();
    }
    if (btn.dataset.tab) {
      tab = btn.dataset.tab;
      openAgentId = null;
      openChat = null;
      openMail = null;
      showError("");
      render(true);
      el("scroller").scrollTop = 0;
      return;
    }
    if (btn.dataset.copyMsg) {
      const msg = btn.closest(".msg-wrap") && btn.closest(".msg-wrap").querySelector(".msg");
      if (msg) {
        await copyText(msgCopyText(msg));
        const lbl = btn.querySelector("span");
        btn.classList.add("done");
        if (lbl) lbl.textContent = "Copied";
        setTimeout(() => {
          btn.classList.remove("done");
          if (lbl) lbl.textContent = "Copy";
        }, 1400);
      }
      return;
    }
    if (btn.dataset.copyCode) {
      const code = btn.parentElement.querySelector("code");
      if (code) {
        await copyText(code.textContent || "");
        const lbl = btn.querySelector("span");
        btn.classList.add("done");
        if (lbl) lbl.textContent = "Copied";
        setTimeout(() => {
          btn.classList.remove("done");
          if (lbl) lbl.textContent = "Copy";
        }, 1400);
      }
      return;
    }
    if (btn.dataset.rmAttach !== undefined) {
      const idx = Number(btn.dataset.rmAttach);
      const removed = pendingFiles.splice(idx, 1)[0];
      if (removed && removed.preview) URL.revokeObjectURL(removed.preview);
      renderAttachments();
      return;
    }
    if (btn.dataset.toolGroup) {
      const k = btn.dataset.toolGroup;
      if (openToolGroups.has(k)) openToolGroups.delete(k);
      else openToolGroups.add(k);
      render(true);
      return;
    }
    if (btn.dataset.toggleClosed) {
      closedOpen = !closedOpen;
      render(true);
      return;
    }
    if (btn.dataset.openAgent) {
      openAgentId = btn.dataset.openAgent;
      openChat = null;
      openMail = null;
      render(true);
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
    if (btn.dataset.toggleHosts) {
      hostsOpen = !hostsOpen;
      render(true);
      return;
    }
    if (btn.dataset.addHost) {
      const urlEl = document.getElementById("hostUrlInput");
      const nameEl = document.getElementById("hostNameInput");
      const url = normHostUrl(urlEl ? urlEl.value : "");
      if (!url) return showError("Enter a host URL.");
      const name = nameEl ? nameEl.value.trim() : "";
      const next = savedHosts.filter((h) => normHostUrl(h.url) !== url);
      next.push({ url, name });
      saveHosts(next);
      probeSavedHosts().then((changed) => {
        if (changed && !editingHostDrawer()) render(false);
      });
      render(true);
      return;
    }
    if (btn.dataset.rmHost) {
      const target = normHostUrl(btn.dataset.rmHost);
      saveHosts(savedHosts.filter((h) => normHostUrl(h.url) !== target));
      render(true);
      return;
    }
    if (btn.dataset.switchHost) {
      if (isSafeHttpUrl(btn.dataset.switchHost)) location.href = btn.dataset.switchHost;
      return;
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

if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
if (token) showApp();
else if (savedHosts.length) probeSavedHosts();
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
    super::peers::computer_name()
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
            let files: Vec<Value> = item
                .get("files")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|f| {
                    let name = f.get("name").and_then(Value::as_str)?;
                    let fkind = f.get("kind").and_then(Value::as_str).unwrap_or("file");
                    Some(json!({ "kind": fkind, "name": name }))
                })
                .collect();
            (!trim(text).is_empty() || !files.is_empty()).then(|| {
                if files.is_empty() {
                    json!({ "role": "user", "text": text })
                } else {
                    json!({ "role": "user", "text": text, "files": files })
                }
            })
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
    range: Option<String>,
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
    let range = headers.get("range").cloned();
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
        range,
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
    Send {
        id: String,
        chat: String,
        text: String,
        blobs: Vec<Value>,
    },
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
            let blobs = body
                .get("blobs")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            Ok(MobileAction::Send {
                id: text(&body, "id").to_owned(),
                chat: text(&body, "chat").to_owned(),
                text: text(&body, "text").to_owned(),
                blobs,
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

fn parse_range(header: &str, total: u64) -> Option<(u64, u64)> {
    let spec = header.trim().strip_prefix("bytes=")?;
    let (start_raw, end_raw) = spec.split_once('-')?;
    if total == 0 {
        return None;
    }
    if start_raw.is_empty() {
        let suffix = end_raw.trim().parse::<u64>().ok()?.min(total);
        if suffix == 0 {
            return None;
        }
        return Some((total - suffix, total - 1));
    }
    let start = start_raw.trim().parse::<u64>().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_raw.trim().is_empty() {
        total - 1
    } else {
        end_raw.trim().parse::<u64>().ok()?.min(total - 1)
    };
    (start <= end).then_some((start, end))
}

fn resolve_mail_file(token: &str, id: String, n: u64, inbox: &Sender<Step>) -> Result<String, (u16, &'static str)> {
    let hashed = hash_token(token);
    let (done, reply) = mpsc::channel();
    if inbox
        .send(Box::new(move |desk| {
            let stored = desk
                .store
                .state
                .get("mobileTokenHash")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !same_digest(stored, &hashed) {
                done.send(Err((401_u16, "Invalid mobile token."))).ok();
                return;
            }
            let found = desk.mail_file(&id, Some(&json!(n)));
            let path = text(&found, "path").to_owned();
            if path.is_empty() {
                done.send(Err((404_u16, "File not found."))).ok();
                return;
            }
            done.send(Ok(path)).ok();
        }))
        .is_err()
    {
        return Err((503, "Blackseal service stopped."));
    }
    reply
        .recv_timeout(IO_TIMEOUT)
        .unwrap_or(Err((504, "Blackseal took too long to respond.")))
}

fn mail_file_csp(mime: &str, download: bool) -> &'static str {
    if !download && (mime.starts_with("text/html") || mime == "image/svg+xml") {
        "Content-Security-Policy: sandbox allow-scripts\r\n"
    } else {
        ""
    }
}

fn stream_mail_file(stream: &mut TcpStream, req: &HttpRequest, inbox: &Sender<Step>) {
    let token = if req.token.is_empty() {
        query_param(&req.query, "token")
    } else {
        req.token.clone()
    };
    if !valid_token_format(&token) {
        return write_json(stream, 401, "Unauthorized", &json!({ "error": "Invalid mobile token." }));
    }
    let id = query_param(&req.query, "id");
    let n = query_param(&req.query, "n").parse::<u64>().unwrap_or(0);
    let download = query_param(&req.query, "dl") == "1";
    let path_str = match resolve_mail_file(&token, id, n, inbox) {
        Ok(path) => path,
        Err((code, msg)) => {
            let reason = match code {
                401 => "Unauthorized",
                404 => "Not Found",
                503 => "Service Unavailable",
                _ => "Gateway Timeout",
            };
            return write_json(stream, code, reason, &json!({ "error": msg }));
        }
    };
    let path = Path::new(&path_str);
    let (Ok(mut file), Ok(meta)) = (File::open(path), std::fs::metadata(path)) else {
        return write_json(stream, 404, "Not Found", &json!({ "error": "File not found." }));
    };
    let total = meta.len();
    let mime = Desk::mime_for(path);
    let name = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("file")
        .replace(['"', '\\', '\r', '\n'], "_");
    let disp = if download {
        format!("Content-Disposition: attachment; filename=\"{name}\"\r\n")
    } else {
        format!("Content-Disposition: inline; filename=\"{name}\"\r\n")
    };
    let (status, start, len, range_hdr) = if let Some(ref raw) = req.range {
        if let Some((s, e)) = parse_range(raw, total) {
            ("206 Partial Content", s, e - s + 1, format!("Content-Range: bytes {s}-{e}/{total}\r\n"))
        } else {
            let hdr = format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nConnection: close\r\n\r\n");
            let _ = stream.write_all(hdr.as_bytes());
            return;
        }
    } else {
        ("200 OK", 0, total, String::new())
    };
    let csp = mail_file_csp(mime, download);
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {len}\r\nAccept-Ranges: bytes\r\n{range_hdr}{disp}{csp}Cache-Control: private, max-age=300\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(header.as_bytes()).is_err() {
        return;
    }
    if req.method == "HEAD" {
        let _ = stream.flush();
        return;
    }
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return;
    }
    let _ = io::copy(&mut file.take(len), stream);
    let _ = stream.flush();
}

fn serve_static(stream: &mut TcpStream, req: &HttpRequest) -> bool {
    if req.method == "GET" && req.path == "/manifest.webmanifest" {
        write_response(stream, 200, "OK", "application/manifest+json; charset=utf-8", MOBILE_MANIFEST.as_bytes());
        return true;
    }
    if req.method == "GET" && req.path == "/sw.js" {
        write_response(stream, 200, "OK", "application/javascript; charset=utf-8", MOBILE_SW.as_bytes());
        return true;
    }
    if req.method == "GET" && req.path == "/icon.svg" {
        write_response(stream, 200, "OK", "image/svg+xml; charset=utf-8", MOBILE_ICON_SVG.as_bytes());
        return true;
    }
    if req.method == "GET" && matches!(req.path.as_str(), "/favicon.ico" | "/apple-touch-icon.png") {
        write_response(stream, 200, "OK", "image/png", MOBILE_ICON_PNG);
        return true;
    }
    if req.method == "HEAD" && !req.path.starts_with("/api/") {
        let html = mobile_html();
        let header = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
            html.len()
        );
        let _ = stream.write_all(header.as_bytes());
        let _ = stream.flush();
        return true;
    }
    if req.method == "GET" && !req.path.starts_with("/api/") {
        write_response(stream, 200, "OK", "text/html; charset=utf-8", mobile_html().as_bytes());
        return true;
    }
    false
}

fn handle_http(mut stream: TcpStream, inbox: &Sender<Step>) {
    let req = match read_http(&mut stream) {
        Ok(req) => req,
        Err((code, msg)) => {
            return write_json(&mut stream, code, msg, &json!({ "error": msg }));
        }
    };
    if req.path == "/api/ping" && matches!(req.method.as_str(), "GET" | "OPTIONS") {
        if req.method == "OPTIONS" {
            let header = "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, OPTIONS\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.flush();
            return;
        }
        let body = json!({ "ok": true, "host": host_label() }).to_string();
        let header = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, OPTIONS\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let _ = stream.write_all(header.as_bytes());
        let _ = stream.write_all(body.as_bytes());
        let _ = stream.flush();
        return;
    }
    if matches!(req.method.as_str(), "GET" | "HEAD") && req.path == "/api/mail-file" {
        return stream_mail_file(&mut stream, &req, inbox);
    }
    if serve_static(&mut stream, &req) {
        return;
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
                        "kind": text(pane, "kind"),
                        "look": pane.get("look").cloned().unwrap_or(Value::Null),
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
                let file_count = letter
                    .get("files")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len);
                json!({
                    "id": text(letter, "id"),
                    "from": text(letter, "from"),
                    "fromId": text(letter, "fromId"),
                    "title": text(letter, "title"),
                    "preview": preview_text(text(letter, "body"), 160),
                    "fileCount": file_count,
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
            "computers": self.mobile_computers(),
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
            "kind": text(&pane, "kind"),
            "look": pane.get("look").cloned().unwrap_or(Value::Null),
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
        let files: Vec<Value> = letter
            .get("files")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
            .filter_map(|(n, raw)| {
                let raw_path = raw.as_str()?;
                let path = Path::new(raw_path);
                let name = path
                    .file_name()
                    .and_then(|v| v.to_str())
                    .unwrap_or("file");
                let mime = Desk::mime_for(path);
                let kind = if mime.starts_with("image/") {
                    "image"
                } else if mime.starts_with("video/") {
                    "video"
                } else if mime.starts_with("audio/") {
                    "audio"
                } else if mime == "application/pdf" {
                    "pdf"
                } else {
                    "file"
                };
                let meta = std::fs::metadata(path).ok().filter(std::fs::Metadata::is_file);
                let exists = meta.is_some();
                let size = meta.map_or(0, |m| m.len());
                Some(json!({
                    "n": n,
                    "name": name,
                    "kind": kind,
                    "mime": mime,
                    "size": size,
                    "exists": exists,
                }))
            })
            .collect();
        Ok(json!({
            "id": text(letter, "id"),
            "from": text(letter, "from"),
            "fromId": text(letter, "fromId"),
            "title": text(letter, "title"),
            "body": text(letter, "body"),
            "files": files,
            "read": truthy(letter.get("read")),
            "at": letter.get("at").cloned().unwrap_or(Value::Null),
        }))
    }

    fn mobile_send(
        &mut self,
        id: String,
        chat: String,
        message: String,
        blobs: Vec<Value>,
        done: Sender<Result<Value, (u16, String)>>,
    ) {
        let Some(pane) = self.found(&id).filter(|pane| chatty(pane)).cloned() else {
            done.send(Err((404_u16, "Agent not found.".to_owned()))).ok();
            return;
        };
        let trimmed = trim(&message).to_owned();
        if trimmed.is_empty() && blobs.is_empty() {
            done.send(Err((400_u16, "Write a message or attach a file.".to_owned())))
                .ok();
            return;
        }
        let mut attached_files = Vec::new();
        let mut attached_images = Vec::new();
        let mut full_text = trimmed.clone();
        if !blobs.is_empty() {
            let root = match crate::workspace::working_directory(&self.store.state, &pane) {
                Ok(root) => root,
                Err(error) => {
                    done.send(Err((400_u16, error.to_string()))).ok();
                    return;
                }
            };
            let adopted = match crate::files::adopt(&root, &[], &blobs) {
                Ok(list) => list,
                Err(error) => {
                    done.send(Err((400_u16, error.to_string()))).ok();
                    return;
                }
            };
            let mut lines = Vec::new();
            for file in adopted {
                let is_img = std::path::Path::new(&file.path)
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| {
                        ["png", "jpg", "jpeg", "gif", "webp"]
                            .iter()
                            .any(|known| ext.eq_ignore_ascii_case(known))
                    });
                let kind = if is_img { "image" } else { "file" };
                if is_img {
                    attached_images.push(file.path.clone());
                }
                lines.push(format!("- {}", file.path));
                attached_files.push(json!({ "kind": kind, "name": file.name, "path": file.path }));
            }
            let extra = format!("Attached files:\n{}", lines.join("\n"));
            full_text = if trimmed.is_empty() {
                extra
            } else {
                format!("{trimmed}\n\n{extra}")
            };
        }
        let shown = if trimmed.is_empty() { " " } else { &trimmed };
        let args = json!({
            "id": id,
            "chat": chat,
            "text": full_text,
            "shown": shown,
            "files": attached_files,
            "images": attached_images,
        });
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
                blobs,
            } => self.mobile_send(id, chat, message, blobs, done),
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

    #[test]
    fn parses_byte_ranges_for_video_streaming() {
        assert_eq!(parse_range("bytes=0-9", 100), Some((0, 9)));
        assert_eq!(parse_range("bytes=10-", 100), Some((10, 99)));
        assert_eq!(parse_range("bytes=-15", 100), Some((85, 99)));
        assert_eq!(parse_range("bytes=50-500", 100), Some((50, 99)));
        assert_eq!(parse_range("bytes=100-", 100), None);
        assert_eq!(parse_range("bytes=20-10", 100), None);
        assert_eq!(parse_range("bytes=0-0", 0), None);
    }

    #[test]
    fn sandboxes_html_and_svg_mail_file_responses() {
        let html_csp = mail_file_csp("text/html; charset=utf-8", false);
        assert!(html_csp.contains("sandbox allow-scripts"));
        assert!(!html_csp.contains("allow-same-origin"));
        let svg_csp = mail_file_csp("image/svg+xml", false);
        assert!(svg_csp.contains("sandbox allow-scripts"));
        assert_eq!(mail_file_csp("text/html; charset=utf-8", true), "");
        assert_eq!(mail_file_csp("video/mp4", false), "");
        assert_eq!(mail_file_csp("image/png", false), "");
    }
}
