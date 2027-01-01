import type { Kind } from "./store.js";
import type { Transcript } from "./transcript.js";

export type Status = "idle" | "working" | "needs-you" | "stopped";

export interface Presence {
  status: Status;
  activity: string;
  since: number | null;
}

export interface Look {
  icon?: string | null;
  color?: string | null;
}

export interface Endpoint {
  kind: "openrouter" | "local";
  baseURL?: string;
  url?: string;
  preset?: string;
  serve?: string;
}

export interface AccessGrant {
  id: string;
  target: string;
  path: string;
  mode: "read" | "write";
  broad?: boolean;
  at: number;
}

export interface Subagent {
  id: string;
  name: string;
  role: string;
  model: string;
  instructions: string;
}

export interface ChildRun {
  id: string;
  source?: "blackseal" | "claude" | "codex" | "gemini";
  mailId?: string;
  name: string;
  task: string;
  step?: string;
  model?: string;
  output?: string;
  log?: string[];
  status: "working" | "needs-you" | "queued" | "done" | "error";
  startedAt: number;
  branch: string;
  autoWorktree: boolean;
}

export interface AgentView {
  id: string;
  name: string;
  roles: string[];
  provider: string;
  endpoint: Endpoint | null;
  command: string;
  model: string;
  effort: string;
  runs: { model: string; effort: string };
  label: string;
  tier: number;
  tierSet: boolean;
  assign: string | null;
  maxSubagents?: number | "max" | null;
  subagents?: Subagent[];
  accessGrants?: AccessGrant[];
  activeChildren?: ChildRun[];
  resumes: boolean;
  enabled: string[];
  ownFolder: string | null;
  folder: { path: string; missing: boolean };
  worktree: { path: string; branch: string; base?: string } | null;
  look: Look | null;
  last: { at: number; ended: "done" | "error" | "stopped" } | null;
  usedAt: number;
  running: boolean;
  terminal: boolean;
  chatty: boolean;
  bot?: { status: string; note: string; seenAt: number | null } | null;
  plan: boolean;
  handoffs?: number;
  lastHandoffAt?: number | null;
  context: { used: number; window: number } | null;
}

export interface Agent extends AgentView, Presence {
  kind: Kind;
  role: string;
  lastAt: number;
}

export interface Mail {
  id: string;
  kind: string;
  from: string;
  fromId?: string;
  toId?: string;
  toName?: string;
  title: string;
  body: string;
  at: number;
  read: boolean;
  files: string[];
  user?: boolean;
  options?: string[];
  blocking?: boolean;
  cwd?: string;
  answer?: string;
  answeredAt?: number;
  archived?: boolean;
  agentRead?: boolean;
  wake?: boolean;
  auto?: boolean;
  replyTo?: string;
  origin?: string;
  chat?: string;
  depth?: number;
  group?: string;
  delivery?: string | null;
  held?: string;
  heldUntil?: number;
  landedAt?: number;
  needsTurn?: boolean;
  spent?: { fresh: number; calls: number; of?: number };
  answered?: boolean;
  autoReturn?: boolean;
  noticeChat?: string;
  resultIds?: string[];
  work?: string;
  root?: string;
  usageId?: string;
  attempt?: number;
  who?: string;
  state?: string;
  reassigned?: string | boolean;
  reason?: string;
  target?: string;
  why?: string;
  how?: string;
  pathHint?: string;
  suggestedMode?: "read" | "write";
  accessMode?: "read" | "write" | "deny";
  accessPath?: string;
}

export interface Workspace {
  folder: string;
  organization: string;
  focusProject: boolean;
  brain: string;
  projects: string[];
  locations: { name: string; path: string }[];
  home: string;
  fresh: boolean;
}

export interface ModelChoice {
  id: string;
  label: string;
  levels: string[];
}

export interface Models {
  codex: ModelChoice[];
  claude: ModelChoice[];
  antigravity: ModelChoice[];
  shell: ModelChoice[];
}

export interface Server {
  name: string;
  source?: string;
  kind?: string;
  original?: string;
}

export interface Tools {
  installed: Record<"claude" | "codex" | "antigravity" | "github" | "node", boolean>;
  servers: Server[];
  available: Server[];
}

export interface Keybind {
  id: string;
  label: string;
  hint?: string;
  default: string;
  group?: string;
  scope: string;
}

export interface Settings {
  usagePilot: boolean;
  claudeCodingTools: boolean;
  autoWake: boolean;
  resumeAfterReset: boolean;
  wakeLimits: Record<string, number>;
  handoffPercent: number;
  handoffTokens?: number | null;
  escStops: boolean;
  autoWorktree: boolean;
  autoCloseIdleMinutes?: number;
  autoCloseDelegated?: boolean;
  botApiEnabled?: boolean;
  botApiHost?: string;
  botApiPort?: number;
  botApiRunning?: string | null;
  remoteEnabled?: boolean;
  remoteHost?: string;
  remotePort?: number;
  remoteRunning?: string | null;
  remoteHasToken?: boolean;
  remoteLanIp?: string | null;
  peer?: {
    execEnabled: boolean;
    approval: "ask" | "auto";
    workDir: string;
    maxJobs: number;
    activeJobs: number;
    computerName: string;
    gpu?: string;
    os?: string;
    peers: { id: string; name: string; addr: string; encryptedHint?: boolean; mode?: "peer" | "worker"; autoJoined?: boolean; online?: boolean; isolated?: boolean; gpu?: string | null; os?: string | null; cpus?: number | null }[];
  };
  mobile?: { enabled: boolean; bind: string; port: number; running?: string | null; addr?: string; url?: string; serveUrl?: string | null; hasToken: boolean; wifiOn?: boolean; lanIp?: string | null; wifiUrl?: string | null };
  tailscaleServeUrl?: string;
  tailscaleServePort?: number | null;
  retentionDays?: number;
  consults: boolean;
  defaultMaxSubagents?: number | "max" | null;
  delegateSame: boolean;
  delegateUp: boolean;
  keys: Record<string, true>;
  openrouterBudget: { amount: number; period: string } | null;
  keybinds: Record<string, string>;
  keybindDefs: Keybind[];
  checks: Record<string, unknown>;
}

export interface DocketFolder {
  id: string;
  name: string;
  open: boolean;
}

export interface DocketItem {
  id: number;
  text: string;
  state: "open" | "doing" | "done";
  by: string | null;
  who: string | null;
  at: number;
  folder?: string | null;
  doneAt?: number;
  doneBy?: string | null;
}

export interface Timer {
  id: string;
  kind: string;
  toId: string;
  at: number;
  body?: string;
  reason?: string;
  reset: boolean;
}

export interface Wake {
  at: number;
  agent?: string;
  agentId?: string;
  kind: string;
  fresh: number;
  calls: number;
  budget?: number;
  stopped: string | null;
}

export interface TaskUsage {
  id: string;
  agent: string;
  background: boolean;
  at: number;
  docket: number | null;
  rootId?: string;
  links?: number[];
  requests: number;
  calls: number;
  measured: number;
  bytes: number;
  lines: number;
  uncached?: number | null;
  cached?: number | null;
  output?: number | null;
  reason?: string;
  readFiles?: number;
  readLines?: number;
  expandedAt?: number;
}

export interface Spend {
  fresh: number;
  total?: number;
  calls: number;
  cost: number;
}

export interface Build {
  commit?: string;
  builtAt?: number;
  version: string;
}

export interface Access {
  agent: string | null;
  scope: "organization" | "agent";
  until: number;
}

export interface Usage {
  since: number;
  codex: UsageBucket;
  claude: UsageBucket;
  gemini: UsageBucket;
}

export interface UsageBucket {
  input: number;
  cached: number;
  output: number;
  calls: number;
  limits?: unknown;
}

export interface Views {
  agents: AgentView[];
  live: Record<string, Presence>;
  workspace: Workspace;
  models: Models;
  tools: Tools;
  roles: string[];
  docket: DocketItem[];
  docketFolders?: DocketFolder[];
  settings: Settings;
  prefs: Record<string, unknown>;
  control: Access | null;
  timers: Timer[];
  wakeLog: Wake[];
  taskUsage: TaskUsage[];
  spend: Record<string, Record<string, Spend>>;
  build: Build;
}

export interface Snapshot extends Views {
  mail: Mail[];
  usage: Usage | null;
  recovered: string | null;
  mailDamage?: string | null;
  brainMissing: boolean;
}

export interface Hello {
  state: Snapshot;
  version: string;
  packaged: boolean;
  control: { trusted: boolean; shortcut: boolean };
  login: boolean;
}

export interface Desk extends Partial<Omit<Snapshot, "agents" | "mail" | "live" | "settings" | "prefs" | "workspace" | "tools" | "models" | "docket" | "docketFolders">> {
  connected: boolean;
  mail: Mail[];
  agents: AgentView[];
  live: Record<string, Presence>;
  settings: Settings;
  prefs: Record<string, unknown>;
  workspace: Workspace;
  tools: Tools;
  models: Models;
  docket: DocketItem[];
  docketFolders: DocketFolder[];
  error?: string | null;
  allowed?: { trusted: boolean; shortcut: boolean };
  version?: string;
  packaged?: boolean;
  login?: boolean;
}

export type On<E extends Event, T extends Element = HTMLElement> = E & { target: T };

export interface ChatRecord {
  previous?: string;
  id: string;
  title: string;
  at: number;
  provider: string;
  cwd?: string;
  started: boolean;
  current: boolean;
  readOnly: boolean;
}

export interface OpenedChat {
  agent: string;
  chat: ChatRecord;
  seq: number;
  transcript: Partial<Transcript>;
  plan: boolean;
}

export interface ChatEvent {
  agent: string;
  chat: string;
  seq: number;
  at: number;
  kind: string;
  value: unknown;
}
