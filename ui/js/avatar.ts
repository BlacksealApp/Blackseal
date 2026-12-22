import type { Look, Status } from "./model.js";
export interface Face {
  look?: Look | null;
  roles?: string[];
  kind?: string;
  status?: Status;
}
import { esc } from "./dom.js";
import { badgeVars, isHex } from "./color.js";

export const SIGILS = {
  Sparkles: `<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/>`,
  Compass: `<circle cx="12" cy="12" r="8.25"/><polygon points="15.1 8.9 13.3 13.3 8.9 15.1 10.7 10.7 15.1 8.9"/>`,
  Code: `<path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/>`,
  Shield: `<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>`,
  Lines: `<line x1="5" y1="7" x2="19" y2="7"/><line x1="5" y1="12" x2="19" y2="12"/><line x1="5" y1="17" x2="19" y2="17"/>`,
  Flask: `<path d="M9.5 4h5"/><path d="M10.2 4v5.2L5.8 18.2a1.3 1.3 0 0 0 1.2 1.8h10a1.3 1.3 0 0 0 1.2-1.8l-4.4-9V4"/><path d="M7.6 15.2h8.8"/>`,
  Globe: `<circle cx="12" cy="12" r="8.25"/><ellipse cx="12" cy="12" rx="3.7" ry="8.25"/><path d="M4.2 9.2h15.6M4.2 14.8h15.6"/>`,
  Terminal: `<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>`,
  Chip: `<rect width="14" height="14" x="5" y="5" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v3M15 19v3M2 15h3M2 9h3M19 15h3M19 9h3M9 2v3M9 19v3"/>`,
  Layers: `<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>`,
};
const ROLE_SIGILS: Record<string, string> = {
  lead: "Compass",
  planner: "Compass",
  engineer: "Code",
  frontend: "Layers",
  backend: "Chip",
  reviewer: "Shield",
  tester: "Flask",
  writer: "Lines",
  researcher: "Globe",
};
export const SWATCHES: [id: string, name: string, hex: string][] = [
  ["gemini", "Cobalt", "#2575fc"],
  ["claude", "Terracotta", "#dc643b"],
  ["codex", "Emerald", "#10a37f"],
  ["openrouter", "Violet", "#8b5cf6"],
  ["teal", "Glacial Teal", "#00a3a3"],
  ["amber", "Amber", "#e8711a"],
  ["rose", "Rose", "#e11d48"],
  ["indigo", "Steel Indigo", "#4f46e5"],
  ["local", "Graphite", "#526074"],
];
const COLORS = new Set([...SWATCHES.map(([id]) => id), "sky", "shell"]);
const asSigil = (name: unknown) => Object.keys(SIGILS).find((k) => k.toLowerCase() === String(name || "").toLowerCase());

export const sigilOf = (a: Face) =>
  asSigil(a.look?.icon) ||
  a.roles?.map((r) => ROLE_SIGILS[r]).find(Boolean) ||
  (["shell", "command"].includes(a.kind!) ? "Terminal" : "Sparkles");
export const colorOf = (a: Face) => {
  const own = a.look?.color;
  if (isHex(own) || COLORS.has(own!)) return own!;
  return COLORS.has(a.kind!) ? a.kind! : "shell";
};
const ORBIT = `<span class="unit-orbit"><i></i></span>`;
const STATUS_CLASS: Partial<Record<Status, string>> = { working: " working", "needs-you": " is-needs", stopped: " is-stopped" };

export function avatar(a: Face | null | undefined, size = "", { still = false } = {}) {
  if (!a) return "";
  const color = colorOf(a),
    own = isHex(color),
    status = still ? "idle" : a.status;
  const orbit = status === "working" && size !== "avatar--xs" ? ORBIT : "";
  return `<span class="avatar unit-badge prov--${own ? "own" : esc(color)} ${size}${STATUS_CLASS[status!] || ""}"${own ? ` style="${badgeVars(color)}"` : ""} aria-hidden="true">${orbit}<svg class="unit-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${(SIGILS as Record<string, string>)[sigilOf(a)!]}</svg></span>`;
}
export const STATE_WORDS: Record<Status, string> = { working: "Working", "needs-you": "Needs you", stopped: "Stopped", idle: "Idle" };
export const stateWord = (a: Face) => STATE_WORDS[a.status!] || "Idle";
