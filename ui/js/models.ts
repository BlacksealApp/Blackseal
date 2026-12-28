import type { Agent, Models } from "./model.js";
import { desk } from "./store.js";

export const EFFORTS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};
export const LEVEL_SUFFIX = /-(low|medium|high|xhigh|max)$/;
const LABEL_SUFFIX = /\s*\((?:low|medium|high|xhigh|extra high|max)\)\s*$/i;
const LATEST_SUFFIX = /\s*·\s*latest\s*$/i;
const GEMINI_PREFIX = /^gemini\s+/i;

const ALIAS_NAMES: Record<string, string> = {
  opus: "Opus 5.5",
  sonnet: "Sonnet 5.5",
  haiku: "Haiku 5.5",
  fable: "Fable 5.2",
};

const cap = (word: string) => (word ? word[0]!.toUpperCase() + word.slice(1) : "");

export const effortName = (level?: string | null) => EFFORTS[level!] || "Default";
export const modelLevel = (model?: string | null) => model?.match(LEVEL_SUFFIX)?.[1] || "";
export const modelsFor = (a: Agent) => (a.endpoint ? [] : desk.models[a.provider as keyof Models] || []);
export const effectiveModelId = (a: Agent) => a.model || a.runs?.model || (a.kind === "gemini" ? "gemini-4-neon-high" : "");
export const modelOf = (a: Agent) => modelsFor(a).find((m) => m.id === a.model);
export const effortOf = (a: Agent) => a.effort || (a.kind === "gemini" ? modelLevel(effectiveModelId(a)) : "") || a.runs?.effort || "";

export function levelsOf(a: Agent) {
  const found = modelOf(a) || modelsFor(a).find((m) => m.id === effectiveModelId(a));
  if (found && !found.levels.length) return [];
  return (found?.levels || ["low", "medium", "high"]).filter((l) => l in EFFORTS && l !== "ultra" && l !== "persistent");
}

export function cleanModelLabel(label: string) {
  return label.replace(LATEST_SUFFIX, "").replace(LABEL_SUFFIX, "").replace(GEMINI_PREFIX, "").trim();
}

export function formatModelId(raw: string, kind?: string) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const is1m = /\[1m\]$/i.test(trimmed);
  const id = trimmed.replace(/\[1m\]$/i, "");
  const lower = id.toLowerCase();
  if (ALIAS_NAMES[lower]) return ALIAS_NAMES[lower]! + (is1m ? " · 1M context" : "");
  const claude = lower.match(/^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?/);
  if (claude) {
    const version = claude[3] ? `${claude[2]}.${claude[3]}` : claude[2];
    return `${cap(claude[1]!)} ${version}${is1m ? " · 1M context" : ""}`;
  }
  if (kind === "gemini" || lower.startsWith("gemini-")) {
    if (lower === "gemini-pro-orchestrator") return "Orchestrator";
    const orch = lower.match(/^gemini-pro-orchestrator-([a-z]+)$/);
    if (orch) return `Orchestrator ${cap(orch[1]!)}`;
    const gem = lower.match(/^gemini-(?:(\d+(?:\.\d+)?)-)?([a-z]+)(?:-(?:low|medium|high|xhigh|max))?$/);
    if (gem) return cap(gem[2]!);
  }
  if (lower.includes("/")) return id.split("/").pop() || id;
  return id;
}

export interface ModelChoice {
  id: string;
  label: string;
  selected: boolean;
  levels: string[];
}

export function modelChoices(
  list: { id: string; label: string; levels: string[] }[],
  kind: string,
  currentModel: string,
  currentEffort: string,
): ModelChoice[] {
  if (kind !== "gemini") {
    return list.map((m) => ({
      id: m.id,
      label: m.label,
      selected: currentModel === m.id,
      levels: m.levels,
    }));
  }
  const currentBase = currentModel ? currentModel.replace(LEVEL_SUFFIX, "") : "";
  const wantedLevel = currentEffort || modelLevel(currentModel);
  const groups = new Map<string, { id: string; label: string; levels: string[]; byLevel: Map<string, string> }>();
  for (const m of list) {
    const base = m.id.replace(LEVEL_SUFFIX, "");
    const lvl = modelLevel(m.id);
    let group = groups.get(base);
    if (!group) {
      group = { id: m.id, label: cleanModelLabel(m.label) || formatModelId(m.id, kind), levels: [], byLevel: new Map() };
      groups.set(base, group);
    }
    if (lvl) {
      group.byLevel.set(lvl, m.id);
      if (!group.levels.includes(lvl)) group.levels.push(lvl);
    }
  }
  const out: ModelChoice[] = [];
  for (const [base, group] of groups) {
    const pickedId =
      (wantedLevel && group.byLevel.get(wantedLevel)) ||
      group.byLevel.get("high") ||
      group.byLevel.get("medium") ||
      group.byLevel.values().next().value ||
      group.id;
    out.push({
      id: pickedId,
      label: group.label,
      selected: Boolean(currentBase && currentBase === base),
      levels: group.levels,
    });
  }
  return out;
}

export function modelDisplayName(a: Agent) {
  if (!a.chatty) return a.label;
  const id = effectiveModelId(a);
  if (a.endpoint && id) return id.split("/").pop() || id;
  const list = modelsFor(a);
  const found = list.find((m) => m.id === id);
  if (found) return cleanModelLabel(found.label) || formatModelId(id, a.kind);
  return formatModelId(id, a.kind) || a.label;
}

export function modelSummary(a: Agent) {
  if (!a.chatty) return a.label;
  const name = modelDisplayName(a);
  const effort = effortOf(a);
  if (!effort) return name;
  return `${name} · ${effortName(effort)}`;
}
