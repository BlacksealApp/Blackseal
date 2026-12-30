import type { Agent, Look, Models, Tools } from "../model.js";
import type { Align, MenuEntry } from "../overlay.js";
import type { Kind } from "../store.js";

import { glyphGroups, randomGlyph } from "../glyphs.js";

interface Form {
  id?: string;
  name: string;
  kind: Kind;
  provider: string;
  harness: string;
  model: string;
  custom?: boolean;
  effort: string;
  preset: string;
  url: string;
  serve: string;
  command: string;
  roles: string[];
  folder?: string | null;
  tier: number | null;
  assign: string | null;
  look: Look | null;
  copy?: boolean;
  glyphGroup?: number;
}
import { WINDOWS, primary } from "../system.js";
import { $, esc, icon, paint, settingRow as li } from "../dom.js";
import { act, draw, go } from "../app.js";
import { SIGILS, SWATCHES, avatar, colorOf, sigilOf } from "../avatar.js";
import { isHex, openColorPicker } from "../color.js";
import { capital, count } from "../format.js";
import { kbd } from "../keys.js";
import { at, attempt, complain, confirm, menu, sheet, toast } from "../overlay.js";
import { ENGINE, PROVIDERS, agent, agents, call, createAgentFolder, desk, folderOfAgent, moveAgentToFolder, on, questions, remember, ui } from "../store.js";
import { effortName, effortOf, levelsOf, modelLevel, setEffort } from "./compose.js";
import { cleanModelLabel, formatModelId, modelChoices, modelSummary } from "../models.js";
import { chooseFolderMenu, folderName } from "./folders.js";
import { promptFolder } from "./sidebar.js";

export const RULES: [id: string, name: string, about: string][] = [
  ["any", "Any Agent", "All levels, including higher ones"],
  ["same", "Same or Lower", "Peers and agents below this level"],
  ["below", "Agents Below", "Only lower levels"],
  ["solo", "Works Solo", "Doesn’t assign tasks to other agents"],
];
export const LEVELS: [level: number, name: string, about: string][] = [
  [3, "Top", "Plans and hard work"],
  [2, "Middle", "Everyday work"],
  [1, "Bottom", "Quick tasks"],
];
const PRESETS: [id: string, name: string, url: string][] = [
  ["ollama", "Ollama", "http://127.0.0.1:11434"],
  ["llamacpp", "llama.cpp", "http://127.0.0.1:8080"],
  ["other", "Another Server", "http://127.0.0.1:8080"],
];
const ORDER = Object.keys(PROVIDERS) as Kind[];
export const ruleName = (rule: string | null | undefined) => RULES.find(([id]) => id === rule)?.[1] || "Team Setting";
export const roleName = (role: string) => capital(role).replace(/-/g, " ");
export function connected(kind: Kind) {
  const { installed = {} as Partial<Tools["installed"]> } = desk.tools;
  if (kind === "openrouter") return !!desk.settings.keys?.openrouter && (installed.claude || installed.codex);
  if (kind === "local") return installed.claude || installed.codex;
  const tool = PROVIDERS[kind].install;
  return !tool || !!installed[tool as keyof Tools["installed"]];
}
function rolesMenu(t: HTMLElement, now: () => string[], save: (roles: string[]) => unknown) {
  const item = (label: string, sub: string, on: () => boolean, next: () => string[]) => ({ label, sub, check: on(), keep: on, run: () => save(next()) });
  const toggled = (r: string) => (now().includes(r) ? now().filter((x) => x !== r) : [...now(), r]);
  const listed = [...desk.roles!].sort((a, b) => ((b === "lead") as unknown as number) - ((a === "lead") as unknown as number));
  menu(t, [{ header: "Choose one or more" }, ...listed.map((r) => item(roleName(r), r === "lead" ? "Plans and hands out work" : "", () => now().includes(r), () => toggled(r))), "-", item("No Role", "Takes any kind of work", () => !now().length, () => [])], "end");
}
const isChat = (kind: string) => !["command", "shell"].includes(kind);
const popup = (field: string, text: string, plain = "") =>
  `<button type="button" class="popup${plain ? " popup--plain" : ""}" data-field="${field}" aria-haspopup="menu">${plain}<span>${esc(text)}</span>${plain ? "" : icon("chevrons-up-down")}</button>`;
const textRow = (label: string, field: string, value: string, placeholder: string, note = "") =>
  li(label, `<input class="na-custom-inp" data-text="${field}" value="${esc(value)}" placeholder="${esc(placeholder)}" spellcheck="false" autocomplete="off" aria-label="${label}">`, note);

function badgeRows(draft: Form) {
  const color = colorOf(draft),
    sigil = sigilOf(draft),
    own = isHex(color);
  return `<div class="li na-color-li"><span class="label"><b>Color</b><small>${esc(own ? "Custom" : SWATCHES.find(([id]) => id === color)?.[1] || "")}</small></span>
      <div class="na-swatches" role="radiogroup" aria-label="Color">${SWATCHES.map(([id, name, hex]) => `<button type="button" role="radio" class="na-swatch" data-color="${id}" style="background:${hex};--swatch-c:${hex}" aria-checked="${id === color}" aria-pressed="${id === color}" aria-label="${name}" title="${name}"></button>`).join("")}<button type="button" class="na-swatch swatch--wheel${own ? " has-own" : ""}" data-field="ownColor"${own ? ` style="--own:${color};--swatch-c:${color}"` : ""} aria-pressed="${own}" aria-haspopup="dialog" aria-label="Custom Color" title="Custom Color"></button></div></div>
    ${glyphPicker(sigil, draft.glyphGroup)}
    ${iconRow("Classic icons", SIGILS, sigil)}`;
}

function iconButton(key: string, label: string, art: string, sigil: string) {
  return `<button type="button" class="na-icon-btn" data-icon="${key}" aria-pressed="${key === sigil}" aria-label="${label}" title="${label}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${art}</svg></button>`;
}

function glyphPicker(sigil: string, selected?: number) {
  const index = selected ?? Math.max(0, glyphGroups.findIndex(group => group.items.some(g => g.key === sigil)));
  const group = glyphGroups[index]!;
  return `<div class="li na-glyph-picker">
    <div class="na-glyph-head"><span class="label"><b>Glyphs</b></span>
      <div class="na-glyph-groups" role="group" aria-label="Glyph layers">${glyphGroups.map(({ title }, i) => `<button type="button" data-group="${i}" aria-pressed="${i === index}">${title}</button>`).join("")}</div>
    </div>
    <div class="na-icon-grid" role="group" aria-label="${group.title}">${group.items.map(g => iconButton(g.key, g.title, g.art, sigil)).join("")}</div>
  </div>`;
}

function iconRow(title: string, choices: Record<string, string>, sigil: string) {
  return `<div class="li na-color-li"><span class="label"><b>${title}</b></span>
      <div class="na-icon-grid" role="group" aria-label="${title}">${Object.entries(choices).map(([name, art]) => iconButton(name, name, art, sigil)).join("")}</div></div>`;
}
const modelList = (d: { kind: string }) => desk.models[(ENGINE[d.kind] || d.kind) as keyof Models] || [];
const modelLabel = (d: Form) => {
  if (d.custom) return "Custom";
  const found = modelList(d).find((m) => m.id === d.model);
  if (found) return d.kind === "gemini" ? cleanModelLabel(found.label) || formatModelId(d.model, d.kind) : found.label;
  return d.model ? formatModelId(d.model, d.kind) : "Default";
};
function providerRows(d: Form) {
  const rows = [li("Provider", popup("kind", PROVIDERS[d.kind].name), connected(d.kind) ? "" : "Not connected yet. Open Settings, Accounts.")];
  if (["claude", "codex", "gemini"].includes(d.kind)) {
    rows.push(li("Model", popup("model", modelLabel(d))));
    if (d.custom) rows.push(textRow("Model ID", "model", d.model, "Exact model ID"));
  }
  if (isChat(d.kind) && formLevels(d).length) {
    rows.push(li("Effort", popup("effort", effortName(formEffort(d)))));
  }
  if (d.kind === "openrouter") rows.push(textRow("Model ID", "model", d.model, "maker/model-name", "Copy it from the model’s page on OpenRouter"));
  if (d.kind === "local")
    rows.push(
      li("Server", popup("preset", PRESETS.find(([id]) => id === d.preset)?.[1] || "Another Server")),
      textRow("Address", "url", d.url, "http://127.0.0.1:8080"),
      textRow("Model", "model", d.model, "Model name on the server", "Optional"),
      textRow("Start command", "serve", d.serve, "ollama serve", "Optional. Runs if the server is off."),
    );
  if (["openrouter", "local"].includes(d.kind)) rows.push(li("Runs in", popup("harness", d.harness === "codex" ? "Codex" : "Claude Code")));
  if (d.kind === "command") rows.push(textRow("Command", "command", d.command, "aider --model sonnet", "Runs in the agent’s terminal"));
  return rows.join("");
}
const form = (d: Form, fresh: boolean | undefined) => `<div class="na-top"><div class="na-avatar">${avatar(d, "avatar--xxl", { still: true })}<button type="button" class="na-refresh" data-field="refreshGlyph" title="Random glyph" aria-label="Random glyph">${icon("refresh-cw")}</button></div>
    <div class="field field--lg na-name"><input data-text="name" value="${esc(d.name)}" aria-label="Agent name" maxlength="40" spellcheck="false">${fresh ? `<button type="button" class="ib" data-field="shuffle" data-tip="Suggest a Name" aria-label="Suggest a Name">${icon("dices")}</button>` : ""}</div></div>
  <div class="list">${providerRows(d)}</div>
  <div class="list">${li("Role", popup("role", d.roles.map(roleName).join(", ") || "None"), "Optional")}${fresh ? li("Folder", popup("folder", folderName(d.folder), icon("folder"))) : ""}</div>
  <details class="li-more"${fresh ? "" : " open"}><summary class="li link"><span class="label"><b>More Options</b></span>${icon("chevron-right", "chev")}</summary><div class="li-more-body">
    ${badgeRows(d)}
    ${isChat(d.kind) ? li("Team level", popup("tier", LEVELS.find(([n]) => n === d.tier)?.[1] || "From the Model"), "Affects which tasks this agent can give and receive") + li("Can assign to", popup("assign", ruleName(d.assign)), "Choose which teammates can receive tasks from this agent") : ""}
    ${fresh && isChat(d.kind) ? li("Work on a separate copy", `<button type="button" class="switch" role="switch" data-field="copy" aria-checked="${!!d.copy}" aria-label="Work on a separate copy"></button>`, "Needs a Git project. You review and merge the changes.") : ""}
  </div></details>`;

function openForm(d: Form, { fresh, save, label }: { fresh?: boolean; save: (form: Form) => Promise<unknown>; label: string }) {
  const s = sheet(`<div class="sheet-body na"></div><div class="sheet-foot"><button type="button" class="btn btn--pill btn--wide" data-close>Cancel</button><button type="button" class="btn btn--pill btn--primary btn--wide" data-save>${label}</button></div>`, { cls: "sheet--na glass", label: fresh ? "New Agent" : "Edit Agent" });
  const body = $(".sheet-body", s);
  const draw = () => {
    paint(body, form(d, fresh));
    const grid = $(".na-glyph-picker .na-icon-grid", s);
    const picked = grid?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (grid && picked) {
      if (picked.offsetTop < grid.scrollTop) grid.scrollTop = picked.offsetTop;
      if (picked.offsetTop + picked.offsetHeight > grid.scrollTop + grid.clientHeight)
        grid.scrollTop = picked.offsetTop + picked.offsetHeight - grid.clientHeight;
    }
  };
  const set = (patch: Partial<Form>) => (Object.assign(d, patch), draw());
  const choose = {
    kind: (t: HTMLElement) => menu(t, ORDER.map((k) => ({ icon: PROVIDERS[k].icon, label: PROVIDERS[k].name, sub: connected(k) ? PROVIDERS[k].via : "Not connected", check: d.kind === k, run: () => set({ kind: k, provider: ENGINE[k] || k, model: "", custom: false, effort: "", preset: d.preset || "ollama", url: d.url || PRESETS[0]![2], harness: desk.tools.installed.claude ? "claude" : "codex" }) })), "end"),
    model: (t: HTMLElement) => {
      const choices = modelChoices(modelList(d), d.kind, d.model, formEffort(d));
      menu(t, [
        { label: "Default", sub: "Follows the provider", check: !d.model && !d.custom, run: () => set({ model: "", custom: false, ...(d.kind === "gemini" ? { effort: "" } : {}) }) },
        ...choices.map((m) => ({ label: m.label, check: !d.custom && m.selected, run: () => set({ model: m.id, custom: false, ...(d.kind === "gemini" ? { effort: modelLevel(m.id) } : !d.effort || !m.levels.length || m.levels.includes(d.effort) ? {} : { effort: "" }) }) })),
        "-",
        { label: "Custom Model ID…", check: d.custom, run: () => (set({ custom: true, model: "" }), $('[data-text="model"]', s)!.focus()) },
      ], "end");
    },
    preset: (t: HTMLElement) => menu(t, PRESETS.map(([id, name, url]) => ({ label: name, sub: url, check: d.preset === id, run: () => set({ preset: id, url }) })), "end"),
    harness: (t: HTMLElement) => menu(t, [["claude", "Claude Code"], ["codex", "Codex"]].map(([id, name]) => ({ label: name, check: d.harness === id, disabled: !desk.tools.installed[id as "claude" | "codex"], run: () => set({ harness: id }) })), "end"),
    role: (t: HTMLElement) => rolesMenu(t, () => d.roles, (roles) => set({ roles })),
    folder: (t: HTMLElement) => chooseFolderMenu(t, d.folder, (folder: string | null) => set({ folder }), "end"),
    effort: (t: HTMLElement) => menu(t, ["", ...formLevels(d)].map((l) => ({ label: effortName(l), check: formEffort(d) === l, run: () => {
      if (d.kind === "gemini" && l) {
        const cur = d.model || "gemini-4-neon-high";
        const next = cur.replace(/-(low|medium|high|xhigh|max)$/, "") + "-" + l;
        if (modelList(d).some((m) => m.id === next)) return set({ model: next, effort: l });
      }
      set({ effort: l });
    } })), "end"),
    tier: (t: HTMLElement) => menu(t, [{ label: "From the Model", check: !d.tier, run: () => set({ tier: null }) }, "-", ...LEVELS.map(([n, name, sub]) => ({ label: name, sub, check: d.tier === n, run: () => set({ tier: n }) }))], "end"),
    assign: (t: HTMLElement) => menu(t, [{ label: "Team Setting", check: !d.assign, run: () => set({ assign: null }) }, "-", ...RULES.map(([id, name, sub]) => ({ label: name, sub, check: d.assign === id, run: () => set({ assign: id }) }))], "end"),
    copy: () => set({ copy: !d.copy }),
    refreshGlyph: () => set({ glyphGroup: undefined, look: { ...d.look, icon: randomGlyph(sigilOf(d)) } }),
    shuffle: async () => set({ name: await call("suggestName", {}) }),
    ownColor: (t: HTMLElement) => openColorPicker(t, { hex: isHex(d.look?.color) ? d.look!.color : SWATCHES.find(([id]) => id === colorOf(d))?.[2], onInput: (hex) => set({ look: { ...d.look, color: hex } }) }),
  };
  draw();
  body!.addEventListener("input", (e) => (e.target as HTMLInputElement).dataset.text && ((d as unknown as Record<string, string>)[(e.target as HTMLInputElement).dataset.text!] = (e.target as HTMLInputElement).value));
  body!.addEventListener("click", (e): boolean | void => {
    const t = (e.target as Element).closest<HTMLElement>("[data-field], [data-color], [data-icon], [data-group]");
    if (!t) return;
    if (t.dataset.group !== undefined) {
      set({ glyphGroup: Number(t.dataset.group) });
      $(".na-glyph-picker .na-icon-grid", s)?.scrollTo(0, 0);
      return;
    }
    if (t.dataset.color) return set({ look: { ...d.look, color: t.dataset.color } });
    if (t.dataset.icon) return set({ look: { ...d.look, icon: t.dataset.icon.toLowerCase() } });
    attempt(() => choose[t.dataset.field as keyof typeof choose](t));
  });
  const button = $<HTMLButtonElement>("[data-save]", s);
  async function submit() {
    if (button!.disabled) return;
    button!.disabled = true;
    try {
      await save({ ...d, name: d.name.trim() });
      s.close();
    } catch (e) {
      complain(e);
      button!.disabled = false;
    }
  }
  button!.addEventListener("click", submit);
  body!.addEventListener("keydown", (e) => e.key === "Enter" && (e.target as Element).matches("input") && submit());
  $<HTMLInputElement>(".na-name input", s)!.select();
}
const formLevels = (d: Form) => {
  const target = d.model || (d.kind === "gemini" ? "gemini-4-neon-high" : "");
  const found = modelList(d).find((m) => m.id === target);
  if (found && !found.levels.length) return [];
  return (found?.levels || ["low", "medium", "high", "xhigh", "max"]).filter((l) => effortName(l) !== "Default" && !["ultra", "persistent"].includes(l));
};
const formEffort = (d: Form) => d.effort || (d.kind === "gemini" ? modelLevel(d.model || "gemini-4-neon-high") : "");
const settingsOf = (d: Form) => ({ provider: ENGINE[d.kind] || d.kind, harness: d.harness, model: d.model, effort: d.effort, url: d.url, preset: d.preset, serve: d.serve, command: d.command });

export async function newAgent({ kind }: { kind?: Kind } = {}) {
  const first = kind || ORDER.find(connected) || "claude";
  const d: Form = { name: await call<string>("suggestName", {}), kind: first, provider: ENGINE[first] || first, harness: "claude", model: "", effort: "", preset: "ollama", url: PRESETS[0]![2], serve: "", command: "", roles: [], folder: null, tier: null, assign: null, look: { icon: randomGlyph() }, copy: false };
  return openForm(d, {
    fresh: true,
    label: "Create Agent",
    save: async (x) => {
      const { id } = await call<{ id: string }>("addAgent", { ...settingsOf(x), name: x.name, roles: x.roles, tier: x.tier, assign: x.assign, look: x.look, folder: x.folder });
      if (x.copy) await call("worktreeOn", { id }).catch(complain);
      const beside = ui.page === "workspace";
      go("agent", id);
      if (beside) go("workspace");
      toast(x.name + " joined the team", { icon: "user-round-check" });
    },
  });
}
function editAgent(a: Agent) {
  const known = modelList(a).some((m) => m.id === a.model);
  const d: Form = { id: a.id, name: a.name, kind: a.kind, provider: a.provider, harness: a.provider === "codex" ? "codex" : "claude", model: a.model || "", custom: !!a.model && !known, effort: a.effort || "", preset: a.endpoint?.preset || "other", url: a.endpoint?.url || PRESETS[1]![2], serve: a.endpoint?.serve || "", command: a.command || "", roles: a.roles, tier: a.tierSet ? a.tier : null, assign: a.assign, look: a.look };
  const before = settingsOf(d);
  return openForm(d, {
    label: "Save",
    save: async (x) => {
      const { id } = a;
      const settings = settingsOf(x);
      if (Object.keys(before).some(k => k !== "model" && k !== "effort" && (settings as Record<string, unknown>)[k] !== (before as Record<string, unknown>)[k]))
        await call("configure", { id, ...settings });
      else if (x.model !== before.model || x.effort !== before.effort)
        await call("model", { id, model: x.model, effort: x.effort });
      if (x.name !== a.name) await call("renameAgent", { id, name: x.name });
      if (JSON.stringify(x.look) !== JSON.stringify(a.look)) await call("look", { id, look: x.look });
      if (x.roles.join() !== a.roles.join()) await call("roles", { id, roles: x.roles });
      if (x.tier !== (a.tierSet ? a.tier : null)) await call("level", { id, tier: x.tier });
      if (x.assign !== a.assign) await call("assignRule", { id, rule: x.assign });
    },
  });
}
export function deleteAgent(a: Agent) {
  confirm({
    art: avatar(a, "avatar--lg", { still: true }),
    title: `Delete ${a.name}?`,
    text: `${a.status === "working" ? a.name + " is working and will stop. " : ""}Its Brief moves to the archive in Notes. Its conversations leave Blackseal.`,
    actions: [
      { label: "Delete", style: "btn--danger btn--filled", run: async () => {
        await call("removeAgent", { id: a.id });
        toast(a.name + " deleted", { icon: "trash-2" });
      } },
      { label: "Cancel" },
    ],
  });
}
function allowControl(id: string) {
  const a = agent(id);
  confirm({
    art: `<span class="privacy-icon">${icon("mouse-pointer-2")}</span>`,
    title: `Allow ${a!.name} to use your Mac?`,
    text: `${a!.name} can click and type in other apps for 10 minutes. Press ⌘⇧Esc at any time to stop it.`,
    actions: [{ label: "Allow for 10 Minutes", style: "btn--primary", run: () => call("grant", { id }) }, { label: "Don’t Allow" }],
  });
}
export function assignTask(to?: { id?: string } | null) {
  let target = to?.id || null;
  const s = sheet(
    `<form class="sheet-body"><h2>Assign a Task</h2><textarea class="task-text" rows="5" maxlength="12000" placeholder="What needs doing?" aria-label="Task"></textarea><div class="list"><div class="li"><span class="label"><b>To</b></span><button type="button" class="popup" data-who><span></span>${icon("chevrons-up-down")}</button></div></div></form><div class="sheet-foot"><button class="btn btn--wide" data-close>Cancel</button><button class="btn btn--primary btn--wide" data-send>Assign</button></div>`,
    { cls: "task-sheet" },
  );
  const who = $("[data-who]", s);
  const show = () => ($("span", who!)!.textContent = agent(target)?.name || "Assign automatically");
  show();
  who!.addEventListener("click", () =>
    menu(who!, [{ icon: "star", label: "Assign automatically", check: !target, run: () => ((target = null), show()) }, "-", ...agents().filter((a) => a.chatty).map((a) => ({ avatar: avatar(a, "avatar--xs", { still: true }), label: a.name, sub: a.role || modelSummary(a), check: a.id === target, run: () => ((target = a.id), show()) }))], "end"),
  );
  const send = async () => {
    const text = $<HTMLTextAreaElement>("textarea", s)!.value.trim();
    if (!text) return $("textarea", s)!.focus();
    const r = await call<{ to: string }>("assign", { text, to: target });
    s.close();
    toast("Assigned to " + agent(r.to)!.name, { icon: "arrow-up-right", action: { label: "Open", run: () => go("agent", r.to) } });
  };
  $("[data-send]", s)!.addEventListener("click", () => attempt(send));
  $("textarea", s)!.addEventListener("keydown", (e) => e.key === "Enter" && primary(e) && attempt(send));
}

const panelOpenedAt = new Map<string, number>();
const isIdleClosable = (a: Agent) =>
  ui.panels.includes(a.id) &&
  a.status === "idle" &&
  !questions(a.id).length &&
  !a.activeChildren?.some((c) => c.status === "working" || c.status === "needs-you") &&
  !(ui.page === "agent" && ui.agent === a.id);
export const idleOpenAgents = () => agents().filter(isIdleClosable);
const isAutoClosable = (a: Agent) => isIdleClosable(a) && a.last?.ended === "done";
function trackPanels() {
  const now = Date.now();
  const open = new Set(ui.panels);
  for (const id of open) if (!panelOpenedAt.has(id)) panelOpenedAt.set(id, now);
  for (const id of panelOpenedAt.keys()) if (!open.has(id)) panelOpenedAt.delete(id);
}
export function reopenAgent(id: string) {
  if (!ui.panels.includes(id)) ui.panels = [...ui.panels, id];
  panelOpenedAt.set(id, Date.now());
  remember();
  draw();
}
export function openBeside(id: string) {
  if (!ui.panels.includes(id)) ui.panels = [...ui.panels, id];
  panelOpenedAt.set(id, Date.now());
  remember();
  go("workspace");
}
export function closePanel(id: string) {
  ui.panels = ui.panels.filter((x) => x !== id);
  panelOpenedAt.delete(id);
  remember();
  if (ui.page === "workspace" || (ui.page === "agent" && ui.agent === id)) go(ui.panels.length ? "workspace" : "home");
  else draw();
  const a = agent(id);
  if (a) toast(a.status === "working" ? a.name + " keeps working" : a.name + " closed", { icon: a.status === "working" ? "moon" : "x", undo: () => reopenAgent(id) });
}
export function closeIdlePanels() {
  const idle = idleOpenAgents();
  if (!idle.length) return toast("No idle agents open", { icon: "moon" });
  const before = [...ui.panels];
  const drop = new Set(idle.map((a) => a.id));
  ui.panels = ui.panels.filter((id) => !drop.has(id));
  for (const id of drop) panelOpenedAt.delete(id);
  remember();
  if (ui.page === "workspace" && !ui.panels.length) go("home");
  else draw();
  toast(`Closed ${count(idle.length, "idle agent")}`, {
    icon: "moon",
    undo: () => {
      const now = Date.now();
      ui.panels = before.filter(agent);
      for (const id of drop) if (ui.panels.includes(id)) panelOpenedAt.set(id, now);
      remember();
      draw();
    },
  });
}
function autoClosePanel(id: string, reason: string) {
  const a = agent(id);
  if (!a || !isAutoClosable(a)) return;
  ui.panels = ui.panels.filter((x) => x !== id);
  panelOpenedAt.delete(id);
  remember();
  if (ui.page === "workspace" && !ui.panels.length) go("home");
  else draw();
  toast(`${a.name} closed (${reason})`, { icon: "moon", undo: () => reopenAgent(id) });
}
on("ready", trackPanels);
on("change", trackPanels);
on("finished", (info?: { agent?: string; ended?: string; automatic?: boolean }) => {
  if (!desk.settings.autoCloseDelegated || !info?.automatic || info.ended !== "done" || !info.agent) return;
  const id = info.agent;
  setTimeout(() => autoClosePanel(id, "delegation finished"), 1500);
});
setInterval(() => {
  const mins = desk.settings.autoCloseIdleMinutes || 0;
  if (!desk.connected || mins <= 0) return;
  trackPanels();
  const cutoff = Date.now() - mins * 60_000;
  for (const a of agents()) {
    if (!isAutoClosable(a)) continue;
    const idleSince = Math.max(a.last?.at || 0, panelOpenedAt.get(a.id) || 0);
    if (idleSince && idleSince <= cutoff) autoClosePanel(a.id, `idle ${mins}m`);
  }
}, 30_000);
const contextMenu = (a: Agent): MenuEntry[] => {
  const open = ui.panels.includes(a.id);
  const inFolder = folderOfAgent(a.id);
  const folderItems: MenuEntry[] = [
    { label: "None", check: !inFolder, run: () => (moveAgentToFolder(a.id, null), draw()) },
    ...ui.agentFolders.map((f) => ({ label: f.name, check: inFolder?.id === f.id, run: () => (moveAgentToFolder(a.id, f.id), draw()) })),
    "-",
    { icon: "folder-plus", label: "New Folder…", run: () => promptFolder("New Folder", "", (name) => {
      const made = createAgentFolder(name);
      if (made) moveAgentToFolder(a.id, made.id);
    }) },
  ];
  return [
    { icon: "maximize-2", label: "Open", run: () => go("agent", a.id) },
    { icon: open ? "x" : "plus", label: open ? "Close" : "Reopen in Sidebar", run: () => (open ? closePanel(a.id) : reopenAgent(a.id)) },
    { icon: "layout-grid", label: open ? "Show in Workspace" : "Open in Workspace", run: () => openBeside(a.id) },
    { icon: "folder", label: "Move to Folder", sub: inFolder?.name || "", run: () => menu(at(lastCtxX, lastCtxY), folderItems) },
    "-",
    a.chatty && { icon: "arrow-up-right", label: "Assign a Task…", run: () => assignTask(a) },
    !WINDOWS && a.chatty && { icon: "mouse-pointer-2", label: "Allow Mac Control…", run: () => allowControl(a.id) },
    "-",
    { icon: "info", label: "Agent Info", kbd: kbd("inspector"), run: () => ((ui.inspector = true), go("agent", a.id)) },
    { icon: "pencil", label: "Edit Agent…", run: () => editAgent(a) },
    { icon: "trash-2", label: "Delete Agent…", danger: true, run: () => deleteAgent(a) },
  ];
};
let lastCtxX = 0, lastCtxY = 0;
document.addEventListener("contextmenu", (e) => {
  const a = agent((e.target as Element).closest<HTMLElement>('[data-ctx="agent"]')?.dataset.agent);
  if (!a) return;
  e.preventDefault();
  lastCtxX = (e as MouseEvent).clientX;
  lastCtxY = (e as MouseEvent).clientY;
  menu(at(lastCtxX, lastCtxY), contextMenu(a));
});
function moreMenu(t: HTMLElement, align: Align) {
  const a = agent(t.dataset.id),
    asked = questions(a!.id);
  menu(t, [
    ...(asked.length ? [{ icon: "circle-help", label: `Answer ${a!.name}’s Question`, run: () => ((ui.mail.selected = asked[0]!.id), go("inbox")) }, "-"] : []) as MenuEntry[],
    ...contextMenu(a!).slice(1),
  ], align);
}
act({
  roleMenu: (t) => {
    const { id } = t.dataset;
    let roles = agent(id)!.roles;
    rolesMenu(t, () => roles, (next: string[]) => {
      roles = next;
      return call("roles", { id, roles });
    });
  },
  effortMenu: (t) => {
    const a = agent(t.dataset.id)!;
    menu(t, ["", ...levelsOf(a)].map((l) => ({ label: effortName(l), check: effortOf(a) === l, run: () => setEffort(a, l) })), "end");
  },
  assignMenu: (t) => {
    const a = agent(t.dataset.id);
    menu(t, [{ label: "Team Setting", check: !a!.assign, run: () => call("assignRule", { id: a!.id, rule: null }) }, "-", ...RULES.map(([id, name, sub]) => ({ label: name, sub, check: a!.assign === id, run: () => call("assignRule", { id: a!.id, rule: id }) }))], "end");
  },
  newAgent: () => newAgent(),
  "key:newAgent": () => newAgent(),
  editAgent: (t) => editAgent(agent(t.dataset.id)!),
  deleteAgent: (t) => deleteAgent(agent(t.dataset.id)!),
  agentMenu: (t) => moreMenu(t, "start"),
  agentMore: (t) => moreMenu(t, "end"),
  allowControlFor: (t) => allowControl(t.dataset.id!),
  openBeside: (t) => openBeside(t.dataset.id!),
  reopenAgent: (t) => reopenAgent(t.dataset.id!),
  closePanel: (t) => closePanel(t.dataset.id!),
  closeIdlePanels: () => closeIdlePanels(),
  addPanel: (t) => {
    const others = agents().filter((a) => !ui.panels.includes(a.id));
    menu(t, [{ header: "Open in Workspace" }, ...others.map((a) => ({ avatar: avatar(a, "avatar--xs", { still: true }), label: a.name, sub: a.role || modelSummary(a), run: () => openBeside(a.id) })), others.length && "-", { icon: "user-round-plus", label: "New Agent…", kbd: kbd("newAgent"), run: () => newAgent() }], "end");
  },
});
