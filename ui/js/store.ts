import { DEVICE } from "./system.js";
import { capital, readable } from "./format.js";
import type { Agent, AgentView, Desk, Hello, Mail, Models, Presence, Snapshot, Tools, Usage, Views, Workspace, Settings } from "./model.js";

export type Kind = "claude" | "codex" | "gemini" | "openrouter" | "local" | "command" | "shell" | "bot";
export interface Provider {
  name: string;
  via: string;
  icon: string;
  install?: keyof Tools["installed"];
  color: string;
}

export interface Chip {
  kind: string;
  name?: string;
  meta?: string;
  text?: string;
  path?: string;
  url?: string;
}
export interface AgentFolder {
  id: string;
  name: string;
  agents: string[];
  open?: boolean;
}
export interface Draft {
  text: string;
  chips: Chip[];
}
interface Ui {
  page: string;
  agent: string | null;
  panels: string[];
  used: string[];
  inspector: boolean;
  view: Record<string, string>;
  sidebarHidden: boolean;
  docket: boolean;
  agentOrder: string[];
  agentFolders: AgentFolder[];
  closedOpen: boolean;
  drafts: Record<string, Draft>;
  task: Draft & { to: string | null };
  mail: { selected: string | null; filter: string; search: string };
  activity: { search: string; open: string | null };
  notes: { folder: string; selected: string | null; search: string; tag: string | null; source: boolean; tagging?: boolean };
  usage: { range: string; provider: string | null };
  replying: Record<string, boolean>;
  dictating: { id: string; key: string; text: string; state: string } | null;
  todosOpen: boolean;
  subagentsClosed: Record<string, boolean>;
  fast: Record<string, boolean>;
  taskModes: Record<string, string>;
}
type Heard = (value: unknown) => void;

const api = window.desk;
export const PROVIDERS: Record<Kind, Provider> = {
  claude: { name: "Claude", via: "Claude Code", icon: "sparkle", install: "claude", color: "var(--prov-claude)" },
  codex: { name: "Codex", via: "Codex CLI", icon: "braces", install: "codex", color: "var(--prov-codex)" },
  gemini: { name: "Gemini", via: "Antigravity", icon: "diamond", install: "antigravity", color: "var(--prov-gemini)" },
  openrouter: { name: "OpenRouter", via: "Access key", icon: "route", color: "var(--prov-openrouter)" },
  local: { name: "Local Model", via: "Server on this " + DEVICE, icon: "cpu", color: "var(--prov-local)" },
  command: { name: "Command", via: "Any command line tool", icon: "square-terminal", color: "var(--prov-shell)" },
  shell: { name: "Shell", via: "Terminal", icon: "terminal", color: "var(--prov-shell)" },
  bot: { name: "External Bot", via: "Local or cloud daemon", icon: "plug", color: "var(--prov-local)" },
};
export const ENGINE: Partial<Record<string, string>> = { gemini: "antigravity" };

export const desk: Desk = { connected: false, mail: [], agents: [], live: {}, settings: {} as Settings, prefs: {}, workspace: {} as Workspace, tools: {} as Tools, models: {} as Models, docket: [], docketFolders: [] };
const load = <T>(key: string, fallback: T): T => {
  try {
    return JSON.parse(localStorage.getItem(key)!) ?? fallback;
  } catch {
    return fallback;
  }
};
const view = load<Partial<Ui>>("view", {});
const hadLocalPanels = Array.isArray(view.panels);
export const ui: Ui = {
  page: "home",
  agent: view.agent || null,
  panels: view.panels || [],
  used: view.used || [],
  inspector: false,
  view: view.view || {},
  sidebarHidden: !!view.sidebarHidden,
  docket: view.docket !== false,
  agentOrder: Array.isArray(view.agentOrder) ? view.agentOrder : [],
  agentFolders: Array.isArray(view.agentFolders) ? view.agentFolders : [],
  closedOpen: !!view.closedOpen,
  drafts: load("drafts", {}),
  task: { text: "", chips: [], to: null },
  mail: { selected: null, filter: "all", search: "" },
  activity: { search: "", open: null },
  notes: { folder: "Notes", selected: null, search: "", tag: null, source: false },
  usage: { range: "today", provider: null },
  replying: {},
  dictating: null,
  todosOpen: false,
  subagentsClosed: view.subagentsClosed && typeof view.subagentsClosed === "object" ? view.subagentsClosed : {},
  fast: {},
  taskModes: {},
};
let hydrated = false,
  syncedPanels = "",
  syncedOrder = "",
  syncedFolders = "";
function cleanFolders(raw: unknown, known: Set<string>): AgentFolder[] {
  if (!Array.isArray(raw)) return [];
  const used = new Set<string>();
  const out: AgentFolder[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const f = item as Partial<AgentFolder>;
    if (typeof f.id !== "string" || !f.id || typeof f.name !== "string" || !f.name.trim()) continue;
    const ids: string[] = [];
    for (const aid of Array.isArray(f.agents) ? f.agents : []) {
      if (typeof aid === "string" && known.has(aid) && !used.has(aid)) {
        used.add(aid);
        ids.push(aid);
      }
    }
    out.push({ id: f.id, name: f.name.trim(), agents: ids, open: f.open !== false });
  }
  return out;
}
function rememberLocal() {
  if (typeof localStorage === "undefined") return;
  const { agent, panels, used, view: views, sidebarHidden, docket, agentOrder, agentFolders, closedOpen, subagentsClosed } = ui;
  localStorage.setItem("view", JSON.stringify({ agent, panels, used, view: views, sidebarHidden, docket, agentOrder, agentFolders, closedOpen, subagentsClosed }));
}
function savePref(key: string, value: unknown) {
  if (!desk.connected) return;
  Promise.resolve(call("pref", { key, value })).catch(() => {});
}
function pushLayout() {
  if (!desk.connected || !hydrated) return;
  const panelsJson = JSON.stringify(ui.panels);
  if (panelsJson !== syncedPanels) {
    syncedPanels = panelsJson;
    if (desk.prefs.panelsSaved !== true) savePref("panelsSaved", true);
    savePref("panels", [...ui.panels]);
  }
  const orderJson = JSON.stringify(ui.agentOrder);
  if (orderJson !== syncedOrder) {
    syncedOrder = orderJson;
    savePref("agentOrder", [...ui.agentOrder]);
  }
  const foldersJson = JSON.stringify(ui.agentFolders);
  if (foldersJson !== syncedFolders) {
    syncedFolders = foldersJson;
    savePref("agentFolders", ui.agentFolders.map((f) => ({ ...f, agents: [...f.agents] })));
  }
}
function hydrateLayout(initial = false) {
  const known = new Set(desk.agents.map((a) => a.id));
  if (!known.size && !desk.prefs.panelsSaved) return;
  const prefOrder = Array.isArray(desk.prefs.agentOrder) ? (desk.prefs.agentOrder as string[]).filter((id) => typeof id === "string" && known.has(id)) : null;
  if (prefOrder) {
    const json = JSON.stringify(prefOrder);
    if (initial || json !== syncedOrder) {
      ui.agentOrder = prefOrder;
      syncedOrder = json;
      views = null;
    }
  } else if (initial) {
    ui.agentOrder = ui.agentOrder.filter((id) => known.has(id));
    syncedOrder = JSON.stringify(ui.agentOrder);
    if (ui.agentOrder.length) savePref("agentOrder", [...ui.agentOrder]);
  }
  const prefFolders = Array.isArray(desk.prefs.agentFolders) ? cleanFolders(desk.prefs.agentFolders, known) : null;
  if (prefFolders) {
    const json = JSON.stringify(prefFolders);
    if (initial || json !== syncedFolders) {
      ui.agentFolders = prefFolders;
      syncedFolders = json;
    }
  } else if (initial) {
    ui.agentFolders = cleanFolders(ui.agentFolders, known);
    syncedFolders = JSON.stringify(ui.agentFolders);
    if (ui.agentFolders.length) savePref("agentFolders", ui.agentFolders.map((f) => ({ ...f, agents: [...f.agents] })));
  }
  const prefPanels = desk.prefs.panelsSaved === true && Array.isArray(desk.prefs.panels) ? (desk.prefs.panels as string[]).filter((id) => typeof id === "string" && known.has(id)) : null;
  if (prefPanels) {
    const json = JSON.stringify(prefPanels);
    if (initial || json !== syncedPanels) {
      ui.panels = prefPanels;
      syncedPanels = json;
    }
  } else if (initial) {
    ui.panels = hadLocalPanels ? ui.panels.filter((id) => known.has(id)) : desk.agents.map((a) => a.id);
    syncedPanels = JSON.stringify(ui.panels);
    savePref("panelsSaved", true);
    savePref("panels", [...ui.panels]);
  }
  hydrated = true;
  rememberLocal();
}
export function remember() {
  rememberLocal();
  pushLayout();
}
export function folderOfAgent(id: string) {
  return ui.agentFolders.find((f) => f.agents.includes(id)) || null;
}
export function createAgentFolder(name: string) {
  const clean = name.trim();
  if (!clean) return null;
  const folder: AgentFolder = { id: "f" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: clean.slice(0, 40), agents: [], open: true };
  ui.agentFolders = [...ui.agentFolders, folder];
  remember();
  return folder;
}
export function renameAgentFolder(id: string, name: string) {
  const clean = name.trim();
  if (!clean) return;
  ui.agentFolders = ui.agentFolders.map((f) => (f.id === id ? { ...f, name: clean.slice(0, 40) } : f));
  remember();
}
export function deleteAgentFolder(id: string) {
  ui.agentFolders = ui.agentFolders.filter((f) => f.id !== id);
  remember();
}
export function toggleAgentFolder(id: string) {
  ui.agentFolders = ui.agentFolders.map((f) => (f.id === id ? { ...f, open: f.open === false } : f));
  remember();
}
export function moveAgentToFolder(agentId: string, folderId: string | null) {
  ui.agentFolders = ui.agentFolders.map((f) => {
    const kept = f.agents.filter((id) => id !== agentId);
    if (f.id === folderId) return { ...f, agents: [...kept, agentId], open: true };
    return { ...f, agents: kept };
  });
  remember();
}
export function reorderFolder(fromId: string, toId: string, after: boolean) {
  if (fromId === toId) return;
  const list = [...ui.agentFolders];
  const from = list.findIndex((f) => f.id === fromId);
  if (from < 0) return;
  const [moved] = list.splice(from, 1);
  const to = list.findIndex((f) => f.id === toId);
  if (to < 0) return;
  list.splice(after ? to + 1 : to, 0, moved!);
  ui.agentFolders = list;
  remember();
}
export function reorderAgent(fromId: string, toId: string, after: boolean) {
  if (fromId === toId) return;
  const targetFolder = folderOfAgent(toId);
  const fromFolder = folderOfAgent(fromId);
  if ((fromFolder?.id || null) !== (targetFolder?.id || null)) {
    ui.agentFolders = ui.agentFolders.map((f) => {
      const kept = f.agents.filter((id) => id !== fromId);
      if (f.id === targetFolder?.id) return { ...f, agents: [...kept, fromId], open: true };
      return { ...f, agents: kept };
    });
  }
  const list = agents().map((a) => a.id);
  const from = list.indexOf(fromId);
  if (from < 0 || !list.includes(toId)) return;
  list.splice(from, 1);
  const to = list.indexOf(toId);
  list.splice(after ? to + 1 : to, 0, fromId);
  ui.agentOrder = list;
  views = null;
  remember();
}
export const rememberDrafts = () => localStorage.setItem("drafts", JSON.stringify(ui.drafts));

const heard = new Map<string, Heard[]>();
export function on<T = unknown>(event: string, fn: (value: T) => void) {
  if (!heard.has(event)) heard.set(event, []);
  heard.get(event)!.push(fn as Heard);
}
export function emit(event: string, value?: unknown) {
  for (const fn of heard.get(event) || []) fn(value);
}
export async function call<T = unknown>(op: string, args?: unknown): Promise<T> {
  try {
    return await api.action(op, args) as T;
  } catch (e) {
    throw Error(readable(e));
  }
}
export const write = api.write;
export const resize = api.resize;
export const pathFor = api.pathFor;

export const providerOf = (a: Pick<AgentView, "endpoint" | "provider"> | null | undefined) => (a?.endpoint?.kind || (a?.provider === "antigravity" ? "gemini" : a?.provider) || "shell") as Kind;
const IDLE: Presence = { status: "idle", activity: "", since: null };
function withView(a: AgentView): Agent {
  return {
    ...a,
    ...(desk.live[a.id] || IDLE),
    kind: providerOf(a),
    role: a.roles.map((r) => capital(r).replace(/-/g, " ")).join(", "),
    lastAt: a.last?.at || a.usedAt || 0,
  };
}
let views: Agent[] | null = null;
export const agents = () => {
  if (views) return views;
  const list = desk.agents.map(withView);
  if (!ui.agentOrder.length) return (views = list);
  const rank = new Map(ui.agentOrder.map((id, i) => [id, i]));
  const sorted = list.map((a, i) => ({ a, r: rank.get(a.id) ?? ui.agentOrder.length + i }));
  sorted.sort((x, y) => x.r - y.r);
  return (views = sorted.map((x) => x.a));
};
export const openAgents = () => agents().filter((a) => ui.panels.includes(a.id));
export const agent = (id: string | null | undefined) => agents().find((a) => a.id === id) || null;
export const current = () => (ui.page === "agent" ? agent(ui.agent) : null);

export const questions = (id?: string) =>
  desk.mail.filter((m) => (m.kind === "question" || m.kind === "access") && !m.answer && !m.archived && (!id || m.fromId === id) && agent(m.fromId));
export const deliveries = () => desk.mail.filter((m) => m.kind === "delivery" && !m.archived);
export const unread = () => questions().length + deliveries().filter((m) => !m.read).length;

function takeState(patch: Partial<Snapshot>) {
  Object.assign(desk, patch);
  views = null;
}
function takeMail({ set, drop }: { set: Mail[]; drop: string[] }) {
  const changed = new Map(set.map(m => [m.id, m]));
  const removed = new Set(drop), kept: Mail[] = [];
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
  ui.agentOrder = ui.agentOrder.filter((id) => known.has(id));
  ui.agentFolders = cleanFolders(ui.agentFolders, known);
  if (!known.has(ui.agent!)) ui.agent = null;
  if (ui.page === "agent" && !ui.agent) ui.page = "home";
  if (!known.has(ui.task.to!)) ui.task.to = null;
}
const RECEIVE = {
  state(patch: Partial<Views>) {
    takeState(patch);
    if (patch.agents) keepValidPlaces();
    if (patch.prefs && hydrated) hydrateLayout(false);
    emit("change", patch);
  },
  mail(change: { set: Mail[]; drop: string[] }) {
    takeMail(change);
    emit("change", { mail: true });
  },
  live({ agent: id, ...value }: Presence & { agent: string }) {
    desk.live = { ...desk.live, [id]: value };
    views = null;
    emit("change", { live: true });
  },
  usage(value: Usage) {
    desk.usage = value;
    emit("change", { usage: true });
  },
  connection({ connected, state, error }: { connected: boolean; state?: Snapshot | null; error?: string }) {
    desk.connected = connected;
    desk.error = error || null;
    if (state) {
      takeState(state);
      keepValidPlaces();
    }
    if (connected) hydrateLayout(true);
    emit("change", { connection: true });
    if (connected) emit("ready");
  },
};
let listening = false, pending: Promise<void> | null | undefined, duringHello: boolean | undefined;
export interface ReleaseInfo {
  current: string;
  latest: string;
  available: boolean;
  canInstall?: boolean;
  body?: string;
  url: string;
  assetName: string;
  assetUrl: string;
  prerelease: boolean;
  checked?: boolean;
  error?: string;
}
export let releaseInfo: ReleaseInfo | null = null;
let releaseCheck: Promise<ReleaseInfo> | null = null;
export function checkLatestRelease(force = false): Promise<ReleaseInfo> {
  if (!force && releaseCheck) return releaseCheck;
  releaseCheck = call<ReleaseInfo>("latestRelease")
    .then((info) => {
      releaseInfo = info;
      emit("change", { release: true });
      return info;
    })
    .catch(() => {
      releaseCheck = null;
      const fallback: ReleaseInfo = {
        current: desk.version || "",
        latest: "",
        available: false,
        url: "https://github.com/BlacksealApp/Blackseal/releases",
        assetName: "",
        assetUrl: "",
        prerelease: false,
        checked: true,
        error: "Could not check GitHub releases right now.",
      };
      releaseInfo = fallback;
      return fallback;
    });
  return releaseCheck;
}
export function connect() {
  if (pending) return pending;
  if (desk.connected) return Promise.resolve();
  if (!listening) {
    listening = true;
    api.listen((event, value) => {
      if (pending && event === "connection") {
        duringHello = (value as { connected: boolean }).connected;
        if ((value as { connected: boolean }).connected) {
          takeState((value as { state: Snapshot }).state);
          keepValidPlaces();
          return;
        }
      }
      if (RECEIVE[event as keyof typeof RECEIVE]) (RECEIVE[event as keyof typeof RECEIVE] as Heard)(value);
      else emit(event, value);
    });
  }
  duringHello = undefined;
  pending = call<Hello>("hello").then(({ state, control, ...about }) => {
    Object.assign(desk, about, { allowed: control });
    if (duringHello !== false) RECEIVE.connection({ connected: true, state: duringHello ? null : state });
  }).finally(() => { pending = null; });
  return pending;
}
