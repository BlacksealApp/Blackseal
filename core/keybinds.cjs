const { WINDOWS } = require("./platform.cjs");

const ALL = [
  { id: "usage", label: "Usage", hint: "Quotas, token history, and OpenRouter budget", default: "Cmd+U", scope: "app" },
  { id: "commands", label: "Search and commands", hint: "Find agents, notes and actions", default: "Cmd+K", scope: "app" },
  { id: "mail", label: "Inbox", hint: "Open finished work and questions", default: "Cmd+I", scope: "app" },
  { id: "brain", label: "Notes", hint: "Open shared notes", default: "Cmd+B", scope: "app" },
  { id: "settings", label: "Settings", hint: "Open Blackseal settings", default: "Cmd+,", scope: "app" },
  { id: "grid", label: "Workspace", hint: "Show all open agent panels", default: "Cmd+G", scope: "app" },
  { id: "home", label: "Home", hint: "Go to Home", default: "Cmd+0", scope: "app" },
  { id: "newAgent", label: "New agent", hint: "Create an agent", default: "Cmd+Shift+N", scope: "app" },
  { id: "newNote", label: "New note", hint: "Create a shared note", default: "Cmd+Alt+N", scope: "app" },
  { id: "sidebar", label: "Show or hide sidebar", hint: "Toggle the sidebar", default: WINDOWS ? "Cmd+Alt+S" : "Cmd+Ctrl+S", scope: "app" },
  { id: "newChat", label: "New conversation", hint: "Start fresh with the open agent", default: "Cmd+N", scope: "chat" },
  { id: "chats", label: "Conversation history", hint: "Open past conversations with the open agent", default: "Cmd+J", scope: "chat" },
  { id: "jump", label: "Jump to latest", hint: "Scroll to the newest message", default: "Cmd+Alt+ArrowDown", scope: "chat" },
  { id: "stop", label: "Stop reply", hint: "Stop the open agent's current reply", default: "Cmd+.", scope: "chat" },
  { id: "terminal", label: "Show or hide terminal", hint: "Switch between the conversation and its terminal", default: "Cmd+T", scope: "chat" },
  { id: "inspector", label: "Agent info", hint: "Show or hide details for the open agent", default: "Cmd+Shift+I", scope: "chat" },
  { id: "dictate", label: "Dictate", hint: "Start or stop voice dictation", default: "Cmd+Shift+D", scope: "pane" },
  { id: "attach", label: "Add files", hint: "Attach files to the message", default: "Cmd+O", scope: "composer" },
  { id: "plan", label: "Plan first", hint: "Toggle planning before changes", default: "Cmd+Shift+P", scope: "composer" },
  { id: "fastMode", label: "Fast mode", hint: "Toggle fast mode in the chat composer", default: "Alt+F", scope: "composer" },
];
const DEFS = ALL.filter((d) => !WINDOWS || d.id !== "dictate");

const bare = (entries) => Object.assign(Object.create(null), entries);
const BY_ID = bare(Object.fromEntries(DEFS.map((d) => [d.id, d])));
const DEFAULTS = Object.fromEntries(DEFS.map((d) => [d.id, d.default]));

const MODS = ["Cmd", "Ctrl", "Alt", "Shift"];
const MOD_ALIAS = bare({
  ctrl: "Ctrl",
  control: "Ctrl",
  alt: "Alt",
  option: "Alt",
  opt: "Alt",
  shift: "Shift",
  cmd: "Cmd",
  command: "Cmd",
  meta: "Cmd",
  super: "Cmd",
});

const VALID_KEYS = new Set([
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split(""),
  ..."0123456789".split(""),
  ",", ".", "/", ";", "'", "[", "]", "\\", "-", "=", "`",
  "Space", "Tab", "Enter",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
]);

const RESERVED = new Set([
  "Cmd+Q", "Cmd+W", "Cmd+H", "Cmd+M", "Cmd+Alt+H", "Cmd+Alt+M", "Cmd+Shift+Q", "Cmd+Ctrl+Q",
  "Cmd+C", "Cmd+V", "Cmd+X", "Cmd+A", "Cmd+Z", "Cmd+Shift+Z",
  "Cmd+Tab", "Cmd+Shift+Tab", "Cmd+Space", "Cmd+Alt+Space", "Ctrl+Space", "Cmd+Ctrl+Space",
  "Cmd+`", "Cmd+Shift+`", "Cmd+Ctrl+F", "Cmd+Alt+D",
  "Cmd+Shift+3", "Cmd+Shift+4", "Cmd+Shift+5", "Cmd+Shift+6",
  "Cmd+-", "Cmd+=", "Cmd+Shift+=", "Cmd+Alt+0", "Cmd+Alt+Q", "Cmd+Alt+Shift+V",
  "Cmd+R", "Cmd+Shift+R", "Cmd+Alt+I", "Cmd+Alt+J", "Cmd+Alt+C",
  "Cmd+1", "Cmd+2", "Cmd+3", "Cmd+4", "Cmd+5", "Cmd+6", "Cmd+7", "Cmd+8", "Cmd+9",
]);

function normalizeKey(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (s.length === 1) {
    const up = s.toUpperCase();
    return VALID_KEYS.has(up) ? up : null;
  }
  const f = /^f(\d{1,2})$/i.exec(s);
  if (f) {
    const k = "F" + Number(f[1]);
    return VALID_KEYS.has(k) ? k : null;
  }
  const named = bare({
    space: "Space",
    " ": "Space",
    tab: "Tab",
    enter: "Enter",
    return: "Enter",
    arrowup: "ArrowUp",
    up: "ArrowUp",
    arrowdown: "ArrowDown",
    down: "ArrowDown",
    arrowleft: "ArrowLeft",
    left: "ArrowLeft",
    arrowright: "ArrowRight",
    right: "ArrowRight",
    comma: ",",
    period: ".",
    slash: "/",
    semicolon: ";",
    quote: "'",
    bracketleft: "[",
    bracketright: "]",
    backslash: "\\",
    minus: "-",
    equal: "=",
    backquote: "`",
  })[s.toLowerCase()];
  return named || null;
}

function normalize(combo) {
  if (combo === "" || combo === null || combo === undefined) return "";
  if (typeof combo !== "string" || combo.length > 48)
    throw Error("Invalid keyboard shortcut.");
  const parts = combo.split("+").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return "";
  const mods = new Set();
  let key = null;
  for (const part of parts) {
    const m = MOD_ALIAS[part.toLowerCase()];
    if (m) {
      mods.add(m);
      continue;
    }
    if (key !== null) throw Error("Use one key with optional modifiers.");
    const k = normalizeKey(part);
    if (!k) throw Error("Unsupported key: " + part);
    key = k;
  }
  if (!key) throw Error("Include a key with the modifier.");
  const isFn = /^F\d{1,2}$/.test(key);
  if (!isFn && !mods.has("Cmd") && !mods.has("Ctrl") && !mods.has("Alt"))
    throw Error(WINDOWS ? "Include Ctrl or Alt in the shortcut." : "Include ⌘, ⌃, or ⌥ in the shortcut.");
  const ordered = MODS.filter((m) => mods.has(m));
  const out = [...ordered, key].join("+");
  if (RESERVED.has(out))
    throw Error(format(out) + " is reserved by " + (WINDOWS ? "Windows" : "macOS") + " or Blackseal.");
  return out;
}

function format(combo) {
  if (!combo) return "Unset";
  const parts = combo.split("+");
  if (WINDOWS) return parts.map((p) => ({ Cmd: "Ctrl", Ctrl: "Win" })[p] || p).join("+");
  const sym = {
    Ctrl: "⌃",
    Alt: "⌥",
    Shift: "⇧",
    Cmd: "⌘",
    Space: "Space",
    Tab: "⇥",
    Enter: "↩",
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
  };
  return parts.map((p) => sym[p] || p).join("");
}

const allowed = (id, combo) => id === "settings" || combo !== DEFAULTS.settings;

function resolve(overrides = {}) {
  const out = { ...DEFAULTS };
  if (!overrides || typeof overrides !== "object") return out;
  const chosen = new Set(),
    taken = new Set();
  for (const d of DEFS) {
    if (!Object.hasOwn(overrides, d.id)) continue;
    try {
      const combo = normalize(overrides[d.id]);
      if (combo && (taken.has(combo) || !allowed(d.id, combo))) continue;
      out[d.id] = combo;
      chosen.add(d.id);
      taken.add(combo);
    } catch {}
  }
  for (const d of DEFS) if (!chosen.has(d.id) && taken.has(d.default)) out[d.id] = "";
  return out;
}

function set(overrides, id, rawCombo) {
  if (!BY_ID[id]) throw Error("Unknown shortcut action.");
  const combo = normalize(rawCombo);
  const current = resolve(overrides);
  if (combo) {
    if (!allowed(id, combo)) throw Error(format(combo) + " is reserved for Settings.");
    const conflict = DEFS.find((d) => d.id !== id && current[d.id] === combo);
    if (conflict)
      throw Error(format(combo) + " is already used by " + conflict.label + ".");
  }
  const next = { ...(overrides || {}) };
  if (combo === BY_ID[id].default) delete next[id];
  else next[id] = combo;
  return next;
}

function reset(overrides, id) {
  if (!id) return {};
  if (!BY_ID[id]) throw Error("Unknown shortcut action.");
  return set(overrides, id, BY_ID[id].default);
}

module.exports = {
  DEFS,
  DEFAULTS,
  RESERVED,
  normalize,
  format,
  resolve,
  set,
  reset,
};
