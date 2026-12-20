import { WINDOWS, primary } from "../system.js";
import { $, esc, icon, paint } from "../dom.js";
import { act, go, run } from "../app.js";
import { chatOf } from "../chats.js";
import { SIGILS, SWATCHES, avatar, colorOf, sigilOf } from "../avatar.js";
import { isHex, openColorPicker } from "../color.js";
import { capital } from "../format.js";
import { kbd } from "../keys.js";
import { at, attempt, complain, confirm, menu, sheet, toast } from "../overlay.js";
import { ENGINE, PROVIDERS, agent, agents, call, desk, questions, remember, ui } from "../store.js";
import { canContinue, continueItem, effortName, levelsOf, startNew } from "./compose.js";
import { chooseFolderMenu, folderName } from "./folders.js";

export const RULES = [
  ["any", "Any Agent", "All levels, including higher ones"],
  ["same", "Same or Lower", "Peers and agents below this level"],
  ["below", "Agents Below", "Only lower levels"],
  ["solo", "Works Solo", "Doesn’t assign tasks to other agents"],
];
export const LEVELS = [
  [3, "Top", "Plans and hard work"],
  [2, "Middle", "Everyday work"],
  [1, "Bottom", "Quick tasks"],
];
const PRESETS = [
  ["ollama", "Ollama", "http://127.0.0.1:11434"],
  ["llamacpp", "llama.cpp", "http://127.0.0.1:8080"],
  ["other", "Another Server", "http://127.0.0.1:8080"],
];
const ORDER = Object.keys(PROVIDERS);
export const ruleName = (rule) => RULES.find(([id]) => id === rule)?.[1] || "Team Setting";
export const roleName = (role) => capital(role).replace(/-/g, " ");
export function connected(kind) {
  const { installed = {} } = desk.tools;
  if (kind === "openrouter") return !!desk.settings.keys?.openrouter && (installed.claude || installed.codex);
  if (kind === "local") return installed.claude || installed.codex;
  const tool = PROVIDERS[kind].install;
  return !tool || !!installed[tool];
}
function rolesMenu(t, now, save) {
  const item = (label, sub, on, next) => ({ label, sub, check: on(), keep: on, run: () => save(next()) });
  const toggled = (r) => (now().includes(r) ? now().filter((x) => x !== r) : [...now(), r]);
  const listed = [...desk.roles].sort((a, b) => (b === "lead") - (a === "lead"));
  menu(t, [{ header: "Choose one or more" }, ...listed.map((r) => item(roleName(r), r === "lead" ? "Plans and hands out work" : "", () => now().includes(r), () => toggled(r))), "-", item("No Role", "Takes any kind of work", () => !now().length, () => [])], "end");
}
const isChat = (kind) => !["command", "shell"].includes(kind);
const popup = (field, text, plain = "") =>
  `<button type="button" class="popup${plain ? " popup--plain" : ""}" data-field="${field}" aria-haspopup="menu">${plain}<span>${esc(text)}</span>${plain ? "" : icon("chevrons-up-down")}</button>`;
const li = (label, control, note = "") => `<div class="li"><span class="label"><b>${label}</b>${note ? `<small>${note}</small>` : ""}</span>${control}</div>`;
const textRow = (label, field, value, placeholder, note = "") =>
  li(label, `<input class="na-custom-inp" data-text="${field}" value="${esc(value)}" placeholder="${esc(placeholder)}" spellcheck="false" autocomplete="off" aria-label="${label}">`, note);

function badgeRows(draft) {
  const color = colorOf(draft),
    sigil = sigilOf(draft),
    own = isHex(color);
  return `<div class="li na-color-li"><span class="label"><b>Color</b><small>${esc(own ? "Custom" : SWATCHES.find(([id]) => id === color)?.[1] || "")}</small></span>
      <div class="na-swatches" role="radiogroup" aria-label="Color">${SWATCHES.map(([id, name, hex]) => `<button type="button" role="radio" class="na-swatch" data-color="${id}" style="background:${hex};--swatch-c:${hex}" aria-checked="${id === color}" aria-pressed="${id === color}" aria-label="${name}" title="${name}"></button>`).join("")}<button type="button" class="na-swatch swatch--wheel${own ? " has-own" : ""}" data-field="ownColor"${own ? ` style="--own:${color};--swatch-c:${color}"` : ""} aria-pressed="${own}" aria-haspopup="dialog" aria-label="Custom Color" title="Custom Color"></button></div></div>
    <div class="li na-color-li"><span class="label"><b>Icon</b><small>${sigil}</small></span>
      <div class="na-icon-grid" role="radiogroup" aria-label="Icon">${Object.entries(SIGILS).map(([name, art]) => `<button type="button" role="radio" class="na-icon-btn" data-icon="${name}" aria-checked="${name === sigil}" aria-pressed="${name === sigil}" aria-label="${name}" title="${name}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${art}</svg></button>`).join("")}</div></div>`;
}
const modelList = (d) => desk.models[ENGINE[d.kind] || d.kind] || [];
const modelLabel = (d) => (d.custom ? "Custom" : modelList(d).find((m) => m.id === d.model)?.label || (d.model ? d.model : "Default"));
function providerRows(d) {
  const rows = [li("Provider", popup("kind", PROVIDERS[d.kind].name), connected(d.kind) ? "" : "Not connected yet. Open Settings, Accounts.")];
  if (["claude", "codex", "gemini"].includes(d.kind)) {
    rows.push(li("Model", popup("model", modelLabel(d))));
    if (d.custom) rows.push(textRow("Model ID", "model", d.model, "Exact model ID"));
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
const form = (d, fresh) => `<div class="na-top"><div class="na-avatar">${avatar(d, "avatar--xxl", { still: true })}</div>
    <div class="field field--lg na-name"><input data-text="name" value="${esc(d.name)}" aria-label="Agent name" maxlength="40" spellcheck="false">${fresh ? `<button type="button" class="ib" data-field="shuffle" data-tip="Suggest a Name" aria-label="Suggest a Name">${icon("dices")}</button>` : ""}</div></div>
  <div class="list">${providerRows(d)}</div>
  <div class="list">${li("Role", popup("role", d.roles.map(roleName).join(", ") || "None"), "Optional")}${fresh ? li("Folder", popup("folder", folderName(d.folder), icon("folder"))) : ""}</div>
  <details class="li-more"${fresh ? "" : " open"}><summary class="li link"><span class="label"><b>More Options</b></span>${icon("chevron-right", "chev")}</summary><div class="li-more-body">
    ${badgeRows(d)}
    ${isChat(d.kind) && d.kind !== "gemini" ? li("Effort", popup("effort", effortName(d.effort))) : ""}
    ${isChat(d.kind) ? li("Team level", popup("tier", LEVELS.find(([n]) => n === d.tier)?.[1] || "From the Model"), "Affects which tasks this agent can give and receive") + li("Can assign to", popup("assign", ruleName(d.assign)), "Choose which teammates can receive tasks from this agent") : ""}
    ${fresh && isChat(d.kind) ? li("Work on a separate copy", `<button type="button" class="switch" role="switch" data-field="copy" aria-checked="${!!d.copy}" aria-label="Work on a separate copy"></button>`, "Needs a Git project. You review and merge the changes.") : ""}
  </div></details>`;

function openForm(d, { fresh, save, label }) {
  const s = sheet(`<div class="sheet-body na"></div><div class="sheet-foot"><button type="button" class="btn btn--pill btn--wide" data-close>Cancel</button><button type="button" class="btn btn--pill btn--primary btn--wide" data-save>${label}</button></div>`, { cls: "sheet--na glass", label: fresh ? "New Agent" : "Edit Agent" });
  const body = $(".sheet-body", s);
  const draw = () => paint(body, form(d, fresh));
  const set = (patch) => (Object.assign(d, patch), draw());
  const choose = {
    kind: (t) => menu(t, ORDER.map((k) => ({ icon: PROVIDERS[k].icon, label: PROVIDERS[k].name, sub: connected(k) ? PROVIDERS[k].via : "Not connected", check: d.kind === k, run: () => set({ kind: k, provider: ENGINE[k] || k, model: "", custom: false, effort: "", preset: d.preset || "ollama", url: d.url || PRESETS[0][2], harness: desk.tools.installed.claude ? "claude" : "codex" }) })), "end"),
    model: (t) => menu(t, [{ label: "Default", sub: "Follows the provider", check: !d.model && !d.custom, run: () => set({ model: "", custom: false }) }, ...modelList(d).map((m) => ({ label: m.label, check: !d.custom && d.model === m.id, run: () => set({ model: m.id, custom: false }) })), "-", { label: "Custom Model ID…", check: d.custom, run: () => (set({ custom: true, model: "" }), $('[data-text="model"]', s).focus()) }], "end"),
    preset: (t) => menu(t, PRESETS.map(([id, name, url]) => ({ label: name, sub: url, check: d.preset === id, run: () => set({ preset: id, url }) })), "end"),
    harness: (t) => menu(t, [["claude", "Claude Code"], ["codex", "Codex"]].map(([id, name]) => ({ label: name, check: d.harness === id, disabled: !desk.tools.installed[id], run: () => set({ harness: id }) })), "end"),
    role: (t) => rolesMenu(t, () => d.roles, (roles) => set({ roles })),
    folder: (t) => chooseFolderMenu(t, d.folder, (folder) => set({ folder }), "end"),
    effort: (t) => menu(t, ["", ...(modelList(d).find((m) => m.id === d.model)?.levels || ["low", "medium", "high", "xhigh", "max"]).filter((l) => effortName(l) !== "Default" && !["ultra", "persistent"].includes(l))].map((l) => ({ label: effortName(l), check: d.effort === l, run: () => set({ effort: l }) })), "end"),
    tier: (t) => menu(t, [{ label: "From the Model", check: !d.tier, run: () => set({ tier: null }) }, "-", ...LEVELS.map(([n, name, sub]) => ({ label: name, sub, check: d.tier === n, run: () => set({ tier: n }) }))], "end"),
    assign: (t) => menu(t, [{ label: "Team Setting", check: !d.assign, run: () => set({ assign: null }) }, "-", ...RULES.map(([id, name, sub]) => ({ label: name, sub, check: d.assign === id, run: () => set({ assign: id }) }))], "end"),
    copy: () => set({ copy: !d.copy }),
    shuffle: async () => set({ name: await call("suggestName", {}) }),
    ownColor: (t) => openColorPicker(t, { hex: isHex(d.look?.color) ? d.look.color : SWATCHES.find(([id]) => id === colorOf(d))?.[2], onInput: (hex) => set({ look: { ...d.look, color: hex } }) }),
  };
  draw();
  body.addEventListener("input", (e) => e.target.dataset.text && (d[e.target.dataset.text] = e.target.value));
  body.addEventListener("click", (e) => {
    const t = e.target.closest("[data-field], [data-color], [data-icon]");
    if (!t) return;
    if (t.dataset.color) return set({ look: { ...d.look, color: t.dataset.color } });
    if (t.dataset.icon) return set({ look: { ...d.look, icon: t.dataset.icon.toLowerCase() } });
    attempt(() => choose[t.dataset.field](t));
  });
  const button = $("[data-save]", s);
  async function submit() {
    if (button.disabled) return;
    button.disabled = true;
    try {
      await save({ ...d, name: d.name.trim() });
      s.close();
    } catch (e) {
      complain(e);
      button.disabled = false;
    }
  }
  button.addEventListener("click", submit);
  body.addEventListener("keydown", (e) => e.key === "Enter" && e.target.matches("input") && submit());
  $(".na-name input", s).select();
}
const settingsOf = (d) => ({ provider: ENGINE[d.kind] || d.kind, harness: d.harness, model: d.model, effort: d.effort, url: d.url, preset: d.preset, serve: d.serve, command: d.command });

export async function newAgent({ kind } = {}) {
  const first = kind || ORDER.find(connected) || "claude";
  const d = { name: await call("suggestName", {}), kind: first, provider: ENGINE[first] || first, harness: "claude", model: "", effort: "", preset: "ollama", url: PRESETS[0][2], serve: "", command: "", roles: [], folder: null, tier: null, assign: null, look: null, copy: false };
  return openForm(d, {
    fresh: true,
    label: "Create Agent",
    save: async (x) => {
      const { id } = await call("addAgent", { ...settingsOf(x), name: x.name, roles: x.roles, tier: x.tier, assign: x.assign, look: x.look, folder: x.folder });
      if (x.copy) await call("worktreeOn", { id }).catch(complain);
      const beside = ui.page === "workspace";
      go("agent", id);
      if (beside) go("workspace");
      toast(x.name + " joined the team", { icon: "user-round-check" });
    },
  });
}
function editAgent(a) {
  const known = modelList(a).some((m) => m.id === a.model);
  const d = { name: a.name, kind: a.kind, provider: a.provider, harness: a.provider === "codex" ? "codex" : "claude", model: a.model || "", custom: !!a.model && !known, effort: a.effort || "", preset: a.endpoint?.preset || "other", url: a.endpoint?.url || PRESETS[1][2], serve: a.endpoint?.serve || "", command: a.command || "", roles: a.roles, tier: a.tierSet ? a.tier : null, assign: a.assign, look: a.look };
  const before = settingsOf(d);
  return openForm(d, {
    label: "Save",
    save: async (x) => {
      const { id } = a;
      const settings = settingsOf(x);
      if (Object.keys(before).some(k => k !== "model" && k !== "effort" && settings[k] !== before[k]))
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
export function deleteAgent(a) {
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
function allowControl(id) {
  const a = agent(id);
  confirm({
    art: `<span class="privacy-icon">${icon("mouse-pointer-2")}</span>`,
    title: `Allow ${a.name} to use your Mac?`,
    text: `${a.name} can click and type in other apps for 10 minutes. Press ⌘⇧Esc at any time to stop it.`,
    actions: [{ label: "Allow for 10 Minutes", style: "btn--primary", run: () => call("grant", { id }) }, { label: "Don’t Allow" }],
  });
}
export function assignTask(to) {
  let target = to?.id || null;
  const s = sheet(
    `<form class="sheet-body"><h2>Assign a Task</h2><textarea class="task-text" rows="5" maxlength="12000" placeholder="What needs doing?" aria-label="Task"></textarea><div class="list"><div class="li"><span class="label"><b>To</b></span><button type="button" class="popup" data-who><span></span>${icon("chevrons-up-down")}</button></div></div></form><div class="sheet-foot"><button class="btn btn--wide" data-close>Cancel</button><button class="btn btn--primary btn--wide" data-send>Assign</button></div>`,
    { cls: "task-sheet" },
  );
  const who = $("[data-who]", s);
  const show = () => ($("span", who).textContent = agent(target)?.name || "Assign automatically");
  show();
  who.addEventListener("click", () =>
    menu(who, [{ icon: "star", label: "Assign automatically", check: !target, run: () => ((target = null), show()) }, "-", ...agents().filter((a) => a.chatty).map((a) => ({ avatar: avatar(a, "avatar--xs", { still: true }), label: a.name, sub: a.role || a.label, check: a.id === target, run: () => ((target = a.id), show()) }))], "end"),
  );
  const send = async () => {
    const text = $("textarea", s).value.trim();
    if (!text) return $("textarea", s).focus();
    const r = await call("assign", { text, to: target });
    s.close();
    toast("Assigned to " + agent(r.to).name, { icon: "arrow-up-right", action: { label: "Open", run: () => go("agent", r.to) } });
  };
  $("[data-send]", s).addEventListener("click", () => attempt(send));
  $("textarea", s).addEventListener("keydown", (e) => e.key === "Enter" && primary(e) && attempt(send));
}

export function openBeside(id) {
  if (!ui.panels.includes(id)) ui.panels = [...ui.panels, id];
  remember();
  go("workspace");
}
export function closePanel(id) {
  ui.panels = ui.panels.filter((x) => x !== id);
  remember();
  go(ui.panels.length ? "workspace" : "home");
  if (agent(id)?.status === "working") toast(agent(id).name + " keeps working", { icon: "moon", undo: () => openBeside(id) });
}
const contextMenu = (a, more) => {
  const open = ui.panels.includes(a.id);
  return [
    { icon: "maximize-2", label: "Open", run: () => go("agent", a.id) },
    { icon: "layout-grid", label: open ? "Close in Workspace" : "Open in Workspace", run: () => (open ? closePanel(a.id) : openBeside(a.id)) },
    "-",
    a.chatty && { icon: "square-pen", label: "New Conversation", kbd: kbd("newChat"), run: () => startNew(a.id) },
    canContinue(a) && !chatOf(a.id).chat.readOnly && continueItem(a),
    more && a.chatty && { icon: "clock", label: "Conversation History…", kbd: kbd("chats"), run: () => run("key:chats") },
    more && chatOf(a.id) && { icon: "trash-2", label: "Remove Conversation…", danger: true, run: () => run("removeConversation", { dataset: { id: a.id } }) },
    "-",
    a.chatty && { icon: "arrow-up-right", label: "Assign a Task…", run: () => assignTask(a) },
    !WINDOWS && a.chatty && { icon: "mouse-pointer-2", label: "Allow Mac Control…", run: () => allowControl(a.id) },
    "-",
    { icon: "info", label: "Agent Info", kbd: kbd("inspector"), run: () => ((ui.inspector = true), go("agent", a.id)) },
    { icon: "pencil", label: "Edit Agent…", run: () => editAgent(a) },
    { icon: "trash-2", label: "Delete Agent…", danger: true, run: () => deleteAgent(a) },
  ];
};
document.addEventListener("contextmenu", (e) => {
  const a = agent(e.target.closest('[data-ctx="agent"]')?.dataset.agent);
  if (!a) return;
  e.preventDefault();
  menu(at(e.clientX, e.clientY), contextMenu(a));
});
function moreMenu(t, align) {
  const a = agent(t.dataset.id),
    asked = questions(a.id);
  menu(t, [
    ...(asked.length ? [{ icon: "circle-help", label: `Answer ${a.name}’s Question`, run: () => ((ui.mail.selected = asked[0].id), go("inbox")) }, "-"] : []),
    ...contextMenu(a, true).slice(1),
  ], align);
}
act({
  roleMenu: (t) => {
    const { id } = t.dataset;
    let roles = agent(id).roles;
    rolesMenu(t, () => roles, (next) => {
      roles = next;
      return call("roles", { id, roles });
    });
  },
  effortMenu: (t) => {
    const a = agent(t.dataset.id);
    menu(t, ["", ...levelsOf(a)].map((l) => ({ label: effortName(l), check: (a.effort || "") === l, run: () => call("model", { id: a.id, effort: l }) })), "end");
  },
  assignMenu: (t) => {
    const a = agent(t.dataset.id);
    menu(t, [{ label: "Team Setting", check: !a.assign, run: () => call("assignRule", { id: a.id, rule: null }) }, "-", ...RULES.map(([id, name, sub]) => ({ label: name, sub, check: a.assign === id, run: () => call("assignRule", { id: a.id, rule: id }) }))], "end");
  },
  newAgent: () => newAgent(),
  "key:newAgent": () => newAgent(),
  editAgent: (t) => editAgent(agent(t.dataset.id)),
  deleteAgent: (t) => deleteAgent(agent(t.dataset.id)),
  agentMenu: (t) => moreMenu(t, "start"),
  agentMore: (t) => moreMenu(t, "end"),
  allowControlFor: (t) => allowControl(t.dataset.id),
  openBeside: (t) => openBeside(t.dataset.id),
  closePanel: (t) => closePanel(t.dataset.id),
  addPanel: (t) => {
    const others = agents().filter((a) => !ui.panels.includes(a.id));
    menu(t, [{ header: "Open in Workspace" }, ...others.map((a) => ({ avatar: avatar(a, "avatar--xs", { still: true }), label: a.name, sub: a.role || a.label, run: () => openBeside(a.id) })), others.length && "-", { icon: "user-round-plus", label: "New Agent…", kbd: kbd("newAgent"), run: () => newAgent() }], "end");
  },
});
