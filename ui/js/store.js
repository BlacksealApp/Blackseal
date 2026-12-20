import { DEVICE } from "./system.js";
import { capital, readable } from "./format.js";

const api = window.desk;
export const PROVIDERS = {
  claude: { name: "Claude", via: "Claude Code", icon: "sparkle", install: "claude", color: "var(--prov-claude)" },
  codex: { name: "Codex", via: "Codex CLI", icon: "braces", install: "codex", color: "var(--prov-codex)" },
  gemini: { name: "Gemini", via: "Antigravity", icon: "diamond", install: "antigravity", color: "var(--prov-gemini)" },
  openrouter: { name: "OpenRouter", via: "Access key", icon: "route", color: "var(--prov-openrouter)" },
  local: { name: "Local Model", via: "Server on this " + DEVICE, icon: "cpu", color: "var(--prov-local)" },
  command: { name: "Command", via: "Any command line tool", icon: "square-terminal", color: "var(--prov-shell)" },
  shell: { name: "Shell", via: "Terminal", icon: "terminal", color: "var(--prov-shell)" },
};
export const ENGINE = { gemini: "antigravity" };

export const desk = { connected: false, mail: [], agents: [], live: {}, settings: {}, prefs: {}, workspace: {}, tools: {}, models: {}, docket: [] };
const load = (key, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
};
const view = load("view", {});
export const ui = {
  page: "home",
  agent: view.agent || null,
  panels: view.panels || [],
  used: view.used || [],
  inspector: false,
  view: view.view || {},
  sidebarHidden: !!view.sidebarHidden,
  docket: view.docket !== false,
  drafts: load("drafts", {}),
  task: { text: "", chips: [], to: null },
  mail: { selected: null, filter: "all", search: "" },
  activity: { search: "", open: null },
  notes: { folder: "Notes", selected: null, search: "", tag: null, source: false },
  usage: { range: "today", provider: null },
  replying: {},
  dictating: null,
  todosOpen: false,
  fast: {},
  taskModes: {},
};
export function remember() {
  const { agent, panels, used, view: views, sidebarHidden, docket } = ui;
  localStorage.setItem("view", JSON.stringify({ agent, panels, used, view: views, sidebarHidden, docket }));
}
export const rememberDrafts = () => localStorage.setItem("drafts", JSON.stringify(ui.drafts));

const heard = new Map();
export function on(event, fn) {
  if (!heard.has(event)) heard.set(event, []);
  heard.get(event).push(fn);
}
export function emit(event, value) {
  for (const fn of heard.get(event) || []) fn(value);
}
export async function call(op, args) {
  try {
    return await api.action(op, args);
  } catch (e) {
    throw Error(readable(e));
  }
}
export const write = api.write;
export const resize = api.resize;
export const pathFor = api.pathFor;

export const providerOf = (a) => a?.endpoint?.kind || (a?.provider === "antigravity" ? "gemini" : a?.provider) || "shell";
const IDLE = { status: "idle", activity: "", since: null };
function withView(a) {
  return {
    ...a,
    ...(desk.live[a.id] || IDLE),
    kind: providerOf(a),
    role: a.roles.map((r) => capital(r).replace(/-/g, " ")).join(", "),
    lastAt: a.last?.at || a.usedAt || 0,
  };
}
let views = null;
export const agents = () => (views ??= desk.agents.map(withView));
export const agent = (id) => agents().find((a) => a.id === id) || null;
export const current = () => (ui.page === "agent" ? agent(ui.agent) : null);

export const questions = (id) =>
  desk.mail.filter((m) => m.kind === "question" && !m.answer && !m.archived && (!id || m.fromId === id) && agent(m.fromId));
export const deliveries = () => desk.mail.filter((m) => m.kind === "delivery" && !m.archived);
export const unread = () => questions().length + deliveries().filter((m) => !m.read).length;

function takeState(patch) {
  Object.assign(desk, patch);
  views = null;
}
function takeMail({ set, drop }) {
  const changed = new Map(set.map(m => [m.id, m]));
  const removed = new Set(drop), kept = [];
  for (const m of desk.mail) {
    if (!removed.has(m.id)) kept.push(changed.get(m.id) || m);
    changed.delete(m.id);
  }
  desk.mail = [...changed.values(), ...kept];
}
function keepValidPlaces() {
  const known = new Set(desk.agents.map((a) => a.id));
  ui.panels = ui.panels.filter((id) => known.has(id));
  ui.used = ui.used.filter((id) => known.has(id));
  if (!known.has(ui.agent)) ui.agent = null;
  if (ui.page === "agent" && !ui.agent) ui.page = "home";
  if (!known.has(ui.task.to)) ui.task.to = null;
}
const RECEIVE = {
  state(patch) {
    takeState(patch);
    if (patch.agents) keepValidPlaces();
    emit("change", patch);
  },
  mail(change) {
    takeMail(change);
    emit("change", { mail: true });
  },
  live({ agent: id, ...value }) {
    desk.live = { ...desk.live, [id]: value };
    views = null;
    emit("change", { live: true });
  },
  usage(value) {
    desk.usage = value;
    emit("change", { usage: true });
  },
  connection({ connected, state, error }) {
    desk.connected = connected;
    desk.error = error || null;
    if (state) {
      takeState(state);
      keepValidPlaces();
    }
    emit("change", { connection: true });
    if (connected) emit("ready");
  },
};
let listening = false, pending, duringHello;
export function connect() {
  if (pending) return pending;
  if (desk.connected) return Promise.resolve();
  if (!listening) {
    listening = true;
    api.listen((event, value) => {
      if (pending && event === "connection") {
        duringHello = value.connected;
        if (value.connected) {
          takeState(value.state);
          keepValidPlaces();
          return;
        }
      }
      if (RECEIVE[event]) RECEIVE[event](value);
      else emit(event, value);
    });
  }
  duringHello = undefined;
  pending = call("hello").then(({ state, control, ...about }) => {
    Object.assign(desk, about, { allowed: control });
    if (duringHello !== false) RECEIVE.connection({ connected: true, state: duringHello ? null : state });
  }).finally(() => { pending = null; });
  return pending;
}
