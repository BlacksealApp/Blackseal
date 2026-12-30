import type { Keybind, Server, Settings, Tools } from "../model.js";
import type { Sheet } from "../overlay.js";
import { DEVICE, WINDOWS } from "../system.js";
import { $, $$, esc, icon, paint, settingRow as li } from "../dom.js";
import { act, placeThumb, seg } from "../app.js";
import { avatar } from "../avatar.js";
import { applyAccent, openAccentPicker, ownAccent } from "../color.js";
import { baseName, count, dots } from "../format.js";
import { comboOf, symbols } from "../keys.js";
import { attempt, confirm, menu, sheet, toast } from "../overlay.js";
import { PROVIDERS, agent, agents, call, checkLatestRelease, desk, on, releaseInfo, type Kind } from "../store.js";
import { connected, roleName } from "./agents.js";
import { short } from "./folders.js";

interface Form {
  find?: string;
  search?: string;
  key?: boolean;
  setup?: string | null;
  server?: string;
  recording?: string | null;
  update?: string;
  role?: boolean;
  bot?: boolean;
  resumeOpen?: boolean;
  remoteAddr?: string;
  remoteConnected?: boolean;
  remoteLoaded?: boolean;
  remoteTailscaleIp?: string;
  remoteTailscaleLoaded?: boolean;
  switchingHost?: boolean;
  access?: string | null;
  health?: {
    providers: { id: string; name: string; installed: boolean; status: string; detail: string; configPath?: string | null }[];
    servers: { provider: string; name: string; transport: string; status: string; detail: string }[];
    checkedAt: number;
  } | null;
  checkingHealth?: boolean;
  refreshingCatalog?: boolean;
  catalogNote?: string;
}

export const SECTIONS = ([
  ["general", "General", "settings", "gray"],
  ["appearance", "Appearance", "sun-moon", "blue"],
  ["accounts", "Connections", "key-round", "indigo"],
  ["team", "Team", "users-round", "green"],
  ["control", "Mac Control", "mouse-pointer-2", "orange"],
  ["tools", "Tools and Servers", "plug", "cyan"],
  ["keyboard", "Keyboard", "keyboard", "gray"],
  ["dictation", "Dictation", "mic", "red"],
  ["updates", "Software Update", "refresh-cw", "gray"],
] as [string, string, string, string][]).filter(([id]) => !WINDOWS || id !== "control");
const ACCENTS: [string, string, string][] = [["cobalt", "Cobalt", "#007AFF"], ["indigo", "Steel Indigo", "#5856D6"], ["teal", "Glacial Teal", "#00A3A3"], ["sage", "Forest Sage", "#22A858"], ["copper", "Amber Copper", "#E8711A"], ["obsidian", "Obsidian", "#3A4352"]];
const BUDGETS = [5, 10, 25, 50, 100];
const PERIODS: Record<string, string> = { daily: "day", weekly: "week", monthly: "month", total: "total" };
const KEY_GROUPS: [string, string][] = [["app", "Anywhere"], ["chat", "With an Agent Open"], ["pane", "With an Agent Open"], ["composer", "While Writing"]];
const ADDRESS = "Uses its own sign-in. Blackseal never sees the password.";
const SETUP: Record<string, { install: string; login: string; link: string }> = {
  claude: { install: WINDOWS ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash", login: "claude", link: "https://code.claude.com/docs/en/setup" },
  codex: { install: WINDOWS ? "irm https://chatgpt.com/codex/install.ps1 | iex" : "npm install -g @openai/codex", login: "codex login", link: "https://github.com/openai/codex" },
  gemini: { install: WINDOWS ? "irm https://antigravity.google/cli/install.ps1 | iex" : "curl -fsSL https://antigravity.google/cli/install.sh | bash", login: "agy login", link: "https://antigravity.google/docs/cli" },
  node: { install: WINDOWS ? "winget install -e --id OpenJS.NodeJS.LTS" : "brew install node", login: "", link: "https://nodejs.org/en/download" },
};
let win: Sheet | null = null,
  section = "general",
  form: Form = {};

const root = document.documentElement;
const toggle = (label: string, on: unknown, name: string, note = "") => li(label, `<button class="switch" role="switch" data-set="${name}" aria-label="${label}" aria-checked="${!!on}"></button>`, note);
const popup = (text: string, name: string, extra = "") => `<button class="popup" data-set="${name}" aria-haspopup="menu" ${extra}><span>${esc(text)}</span>${icon("chevrons-up-down")}</button>`;
const group = (rows: string, title = "") => `<div class="group">${title ? `<div class="group-title">${title}</div>` : ""}<div class="list">${rows}</div></div>`;
const field = (name: string, value: string | undefined, placeholder: string, extra = "") => `<div class="field"><input data-field="${name}" value="${esc(value || "")}" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}" spellcheck="false" autocomplete="off" ${extra}></div>`;
const secretField = (name: string, placeholder: string, extra = "") =>
  `<span class="field secret-field"><input name="${name}" type="password" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false" ${extra}><button type="button" class="secret-eye" data-toggle-secret aria-label="Show code" aria-pressed="false">${icon("eye")}</button></span>`;
function wireSecretToggles(rootEl: Element) {
  for (const btn of $$<HTMLButtonElement>("[data-toggle-secret]", rootEl)) {
    btn.addEventListener("click", () => {
      const input = $<HTMLInputElement>("input", btn.parentElement || rootEl);
      if (!input) return;
      const showText = input.type === "password";
      input.type = showText ? "text" : "password";
      btn.innerHTML = icon(showText ? "eye-off" : "eye");
      btn.setAttribute("aria-label", showText ? "Hide code" : "Show code");
      btn.setAttribute("aria-pressed", String(showText));
      input.focus();
    });
  }
}
const osLabel = (os?: string | null) => (os === "windows" ? "Windows" : os === "macos" ? "macOS" : os || "");
const square = (kind: Kind) => `<span class="sq-icon" style="--c:${PROVIDERS[kind].color}">${icon(PROVIDERS[kind].icon)}</span>`;

const PAGES = {
  general() {
    const { prefs, workspace } = desk;
    const s = desk.settings;
    if (!form.remoteLoaded) {
      form.remoteLoaded = true;
      call<{ connected: boolean; addr: string }>("remoteStatus").then((info) => {
        form.remoteConnected = !!info?.connected;
        form.remoteAddr = info?.addr || "";
        show();
      }).catch(() => {});
    }
    if ((s.remoteEnabled || s.mobile?.enabled) && !form.remoteTailscaleLoaded) {
      form.remoteTailscaleLoaded = true;
      call<{ connected?: boolean; ip?: string }>("tailscaleStatus").then((info) => {
        form.remoteTailscaleIp = info?.connected ? info.ip || "" : "";
        show();
      }).catch(() => {});
    }
    const rHost = s.remoteHost || "0.0.0.0";
    const rPort = s.remotePort || 48195;
    const rLocal = rHost === "127.0.0.1" || rHost === "::1";
    const rWild = rHost === "0.0.0.0" || rHost === "::";
    const rTs = form.remoteTailscaleIp && (rWild || rHost === form.remoteTailscaleIp) ? `${form.remoteTailscaleIp}:${rPort}` : "";
    const rWifi = s.remoteLanIp && (rWild || rHost === s.remoteLanIp) ? `${s.remoteLanIp}:${rPort}` : "";
    const rFallback = s.remoteRunning && !rLocal && !rWild ? s.remoteRunning : "";
    const rAddr = rTs || rWifi || rFallback || s.remoteRunning || "";
    const phoneTsUrl = s.tailscaleServeUrl || (s.mobile?.wifiOn && form.remoteTailscaleIp ? `http://${form.remoteTailscaleIp}:${s.mobile.port || 48196}` : "");
    const peer = s.peer;
    const peerRows = (peer?.peers || [])
      .map((p) => {
        const isWorker = p.mode === "worker";
        const isIsolated = !!p.isolated;
        const isOnline = p.online === true || isWorker;
        const dot = `<span class="peer-dot${isOnline ? " peer-dot--on" : ""}" aria-hidden="true"></span>`;
        const switchBtn = !form.remoteConnected && !isIsolated
          ? `<button type="button" class="btn btn--pill" data-act="switchHost" data-id="${esc(p.id)}" data-name="${esc(p.name)}"${form.switchingHost ? " disabled" : ""}>${form.switchingHost ? "Switching…" : "Make Host"}</button>`
          : "";
        const buttons = isWorker
          ? `<button type="button" class="btn btn--pill" data-act="testPeer" data-id="${esc(p.id)}">Test</button>${switchBtn}`
          : `<button type="button" class="btn btn--pill" data-act="testPeer" data-id="${esc(p.id)}">Test</button>${switchBtn}<button type="button" class="btn btn--pill btn--danger" data-act="removePeer" data-id="${esc(p.id)}" data-name="${esc(p.name)}">Remove</button>`;
        const status = isIsolated ? "Isolated worker" : isOnline ? "Connected" : "Paired";
        const hw = p.gpu || osLabel(p.os);
        const note = [hw, status].filter(Boolean).join(" · ");
        return li(`<span class="peer-name">${dot}${esc(p.name)}</span>`, `<span class="peer-row-end"><span class="value">${esc(p.addr)}</span>${buttons}</span>`, esc(note));
      })
      .join("");
    const hostName = peer?.computerName || "This Computer";
    const hostHw = peer?.gpu || osLabel(peer?.os);
    const hostNote = [hostHw, "Host"].filter(Boolean).join(" · ");
    const hostDot = `<span class="peer-dot peer-dot--on" aria-hidden="true"></span>`;
    const activeJobsRow = peer && peer.activeJobs > 0
      ? li("Running Jobs", `<span class="peer-row-end"><span class="value">${peer.activeJobs} active</span><button type="button" class="btn btn--pill btn--danger" data-act="stopAllPeerJobs">Stop All</button></span>`)
      : "";
    const hostCardRow = form.remoteConnected
      ? li(`<span class="peer-name">${hostDot}${esc(hostName)}</span>`, `<span class="peer-row-end"><span class="value">${esc(form.remoteAddr || "")}</span><button type="button" class="btn btn--pill btn--danger" data-set="remoteDisconnect">Disconnect</button></span>`, esc(hostNote))
      : li(`<span class="peer-name">${hostDot}${esc(hostName)}</span>`, `<span class="peer-row-end">${s.remoteEnabled && rAddr ? `<span class="value">${esc(rAddr)}</span>` : ""}${s.remoteEnabled && !rLocal ? `<button type="button" class="btn btn--pill btn--primary" data-act="createPairCode">Show 6-Digit Code…</button>` : ""}</span>`, esc(hostNote));
    const hostShareRows =
      toggle("Share This Computer", !!s.remoteEnabled, "remoteEnabled") +
      (s.remoteEnabled && rLocal
        ? li("Network", `<button type="button" class="btn btn--pill btn--primary" data-act="allowRemoteNetwork">Allow Other Computers</button>`, "Currently limited to this computer.")
        : "");
    const isolatedRow = WINDOWS
      ? li("Isolated Worker", `<button type="button" class="btn btn--pill" data-act="openIsolatedWorker">Set Up…</button>`, "Runs compute jobs under a locked-down Windows account.")
      : "";
    const advancedComputerRows =
      (form.remoteConnected ? hostShareRows : "") +
      (s.remoteEnabled && rWifi && rTs ? li("Same Wi-Fi", `<span class="peer-row-end"><span class="value">${esc(rWifi)}</span><button type="button" class="btn btn--pill" data-act="copyRaw" data-text="${esc(rWifi)}">Copy</button></span>`) : "") +
      toggle("Allow Remote Jobs", !!peer?.execEnabled, "peerExecEnabled") +
      (peer?.execEnabled
        ? li("Approval", seg("peerApproval", "peerApproval", [["ask", "Ask"], ["auto", "Auto"]], peer.approval || "ask", "", "Remote Job Approval")) +
          li("Work Folder", `<span class="peer-row-end"><span class="value">${esc(baseName(peer.workDir))}</span><button type="button" class="btn btn--pill" data-act="choosePeerFolder">Choose…</button></span>`, esc(short(peer.workDir)))
        : "") +
      li("Manual Pair", `<button type="button" class="btn btn--pill" data-act="openPairPeer">Pair…</button>`) +
      (s.remoteEnabled
        ? li("Connection Key", `<button type="button" class="btn btn--pill" data-act="rotateRemoteToken">${s.remoteHasToken ? "New Key…" : "Create Key…"}</button>`, s.remoteHasToken ? "Disconnects all devices." : "") +
          `<form class="bot-api-fields" data-save="remoteApi"><label class="field"><input name="host" value="${esc(rHost)}" placeholder="0.0.0.0" aria-label="Host IP"></label><label class="field bot-port"><input name="port" type="number" min="1024" max="65535" value="${esc(rPort)}" aria-label="Port"></label><button class="btn btn--pill btn--primary">Save</button></form>`
        : "") +
      li("Tailscale", `<button type="button" class="btn btn--pill" data-link="https://tailscale.com/download">Get Tailscale</button>`);
    const computerRows = form.remoteConnected
      ? hostCardRow +
        peerRows +
        activeJobsRow +
        isolatedRow +
        `<div class="li set-form"><details class="set-more"><summary>Advanced</summary><div class="set-more-list">${advancedComputerRows}</div></details></div>`
      : hostCardRow +
        peerRows +
        hostShareRows +
        activeJobsRow +
        li("Join Another Computer", `<button type="button" class="btn btn--pill" data-act="openRemoteJoin">Connect…</button>`, "Enter the 6-digit code from your host computer.") +
        isolatedRow +
        `<div class="li set-form"><details class="set-more"><summary>Advanced</summary><div class="set-more-list">${advancedComputerRows}</div></details></div>`;
    return group(
      li("Project Folder", `<button class="popup popup--plain" data-act="folderMenu" aria-haspopup="menu">${icon("folder")}<span>${esc(baseName(workspace.folder))}</span>${icon("chevrons-up-down")}</button>`, esc(short(workspace.folder))) +
        toggle("Open at Login", desk.login, "login"),
    ) +
      group(computerRows, "Other Computers") +
      group(
        toggle("Phone Access", !!s.mobile?.enabled, "mobileEnabled") +
          (s.mobile?.enabled
            ? li("Pair Phone", `<button type="button" class="btn btn--pill btn--primary" data-set="mobileToken">Connect…</button>`) +
              toggle("Same Wi-Fi", !!s.mobile.wifiOn, "mobileWifi", s.mobile.wifiOn && s.mobile.wifiUrl ? esc(s.mobile.wifiUrl) : "") +
              li("Away from Home", `<button type="button" class="btn btn--pill" data-set="${s.tailscaleServeUrl ? "serveStop" : "serveStart"}">${s.tailscaleServeUrl ? "Stop" : "Share"}</button>`, phoneTsUrl ? esc(phoneTsUrl) : "Via Tailscale") +
              (s.tailscaleServeUrl ? "" : `<div class="li set-form"><details class="set-more"><summary>Advanced</summary><div class="set-more-list">${li("Tailscale", `<button type="button" class="btn btn--pill" data-link="https://tailscale.com/download">Get Tailscale</button>`)}</div></details></div>`)
            : ""),
        "Phone",
      ) +
      group(
        toggle("Notify Me", prefs.notify !== false, "pref:notify") +
          toggle("Play Sounds", prefs.sounds !== false, "pref:sounds"),
        "Notifications",
      ) +
      group(
        toggle(`Keep This ${DEVICE} Awake`, prefs.keepAwake, "pref:keepAwake", "While agents work.") +
          li("Archived Mail", popup(s.retentionDays === 30 ? "30 days" : s.retentionDays === 90 ? "90 days" : "Forever", "retentionMenu")),
        "Long Runs",
      ) +
      `<p class="set-note">Agents keep working when you close the window.</p>`;
  },
  appearance() {
    const theme = localStorage.getItem("theme") || "auto",
      size = root.dataset.textSize || "default",
      accent = root.dataset.accent || "cobalt",
      own = ownAccent();
    const look = (id: string, name: string) => `<button class="look${theme === id ? " sel" : ""}" data-set="theme" data-v="${id}" aria-pressed="${theme === id}"><span class="look-pic look-${id}"><i></i><i></i><i></i></span><span>${name}</span></button>`;
    const swatches = `<div class="accent-swatches" role="group" aria-label="Accent Color">${ACCENTS.map(([id, name, hex]) => `<button class="swatch" data-set="accent" data-v="${id}" aria-pressed="${accent === id}" aria-label="${name}" title="${name}" style="background:${hex}"></button>`).join("")}<button class="swatch swatch--wheel${own ? " has-own" : ""}"${own ? ` style="--own:${own}"` : ""} data-set="ownAccent" data-accent-pick="custom" aria-pressed="${accent === "custom"}" aria-haspopup="dialog" aria-label="Custom Color" title="Custom Color"></button></div>`;
    return `<div class="group"><div class="list"><div class="li looks">${look("light", "Light")}${look("dark", "Dark")}${look("auto", "Automatic")}</div></div></div>` +
      group(
        li("Accent Color", swatches) +
          li("Text Size", seg("size", "textSize", [["small", "Small"], ["default", "Default"], ["large", "Large"]], size, "", "Text Size")) +
          toggle("Reduce Motion", root.dataset.motion === "reduce", "motion"),
      );
  },
  accounts() {
    const { installed = {} as Tools["installed"] } = desk.tools,
      key = !!desk.settings.keys?.openrouter,
      budget = desk.settings.openrouterBudget;
    const row = (kind: Kind) => {
      const p = PROVIDERS[kind],
        ready = !!installed[p.install!];
      const used = agents().filter((a) => a.kind === kind).length;
      const state = ready ? `<span class="chip chip--ok">${icon("check")}Installed</span>` : `<button class="btn btn--primary" data-set="setup" data-v="${kind}">Set Up…</button>`;
      if (WINDOWS && !ready) return `<div class="li with-icon">${square(kind)}<span class="label"><b>${p.name}</b><small>${esc(p.via)}</small></span><button class="btn btn--plain" data-link="${SETUP[kind]!.link}">Instructions</button></div>${commands(kind, true)}`;
      return `<div class="li with-icon">${square(kind)}<span class="label"><b>${p.name}</b><small>${esc(dots(p.via, used ? count(used, "agent") : ""))}</small></span>${state}</div>${WINDOWS ? used ? "" : commands(kind, false) : form.setup === kind && !ready ? guide(kind) : ""}`;
    };
    const keyRow = form.key
      ? `<div class="li set-form"><form data-save="key">${field("openrouter", "", "Paste your key, sk-or-…", 'type="password"')}<button class="btn btn--primary">Save</button><button type="button" class="btn" data-set="closeForm">Cancel</button></form></div>`
      : "";
    const server = `<div class="li with-icon">${square("local")}<span class="label"><b>Local Model</b><small>Ollama or OpenAI-compatible server</small></span><span class="value">${connected("local") ? "Ready" : "Needs Claude Code or Codex"}</span></div>`;
    const s = desk.settings;
    const botApiRows =
      toggle("HTTP API", !!s.botApiEnabled, "botApiEnabled") +
      (s.botApiEnabled
        ? li("Listen Address", `<span class="value">${esc(s.botApiRunning ? "http://" + s.botApiRunning : "Not running")}</span>`, s.botApiHost && s.botApiHost !== "127.0.0.1" ? "Exposed — keep behind Tailscale or TLS." : "Loopback only.") +
          `<form class="bot-api-fields" data-save="botApi"><label class="field"><input name="host" value="${esc(s.botApiHost || "127.0.0.1")}" placeholder="127.0.0.1" aria-label="Bot API host"></label><label class="field bot-port"><input name="port" type="number" min="1024" max="65535" value="${esc(s.botApiPort || 48190)}" aria-label="Bot API port"></label><button class="btn btn--pill btn--primary">Apply</button></form>`
        : "");
    return `${desk.agents.length ? "" : `<p class="set-intro">Connect an account to add your first agent. ${ADDRESS}</p>`}` +
      (WINDOWS && (["claude", "codex", "gemini"] as Kind[]).some((kind) => !installed[PROVIDERS[kind].install!]) ? steps() : "") +
      group((["claude", "codex", "gemini"] as Kind[]).map(row).join("")) +
      group(
        `<div class="li with-icon">${square("openrouter")}<span class="label"><b>OpenRouter</b><small>${key ? "Key saved" : "One key, pay as you go"}</small></span>${key ? `<span class="chip chip--ok">${icon("check")}Connected</span>` : ""}<button class="btn" data-set="openKey">${key ? "Change…" : "Add Key…"}</button></div>${keyRow}` +
          (key ? li("Spending Limit", popup(budget ? `$${budget.amount} a ${PERIODS[budget.period] || budget.period}` : "None", "budget")) + li("Remove Key", `<button class="btn btn--danger" data-set="removeKey">Remove</button>`) : "") +
          server,
        "Other Models",
      ) +
      group(
        (form.bot ? `<div class="li set-form"><form data-save="bot">${field("botName", "", "Bot name, e.g. Grok-Notion", 'maxlength="40"')}<button class="btn btn--primary">Create</button><button type="button" class="btn" data-set="closeForm">Cancel</button></form></div>` : `<div class="li"><button class="btn btn--plain" data-set="addBot">${icon("plus")}Add External Bot</button></div>`) +
          `<div class="li set-form"><details class="set-more"${s.botApiEnabled ? " open" : ""}><summary>Advanced</summary><div class="set-more-list">${botApiRows}</div></details></div>`,
        "External Bots",
      ) +
      group(
        `<div class="li"><span class="label"><b>Connections &amp; Models</b>${form.catalogNote ? `<small>${esc(form.catalogNote)}</small>` : ""}</span><button class="btn" data-set="checkHealth"${form.checkingHealth ? " disabled" : ""}>${form.checkingHealth ? "Checking…" : "Check"}</button><button class="btn" data-set="refreshCatalog"${form.refreshingCatalog ? " disabled" : ""}>${form.refreshingCatalog ? "Refreshing…" : "Refresh Models"}</button></div>` +
          (form.health
            ? form.health.providers.map((p) => li(esc(p.name), `<span class="chip ${p.status === "connected" ? "chip--ok" : p.status === "configured" ? "" : "chip--warn"}">${esc(p.status)}</span>`, esc(p.detail))).join("") +
              form.health.servers.map((sv) => li(esc(`${sv.name} (${sv.provider} · ${sv.transport})`), `<span class="chip ${sv.status === "connected" ? "chip--ok" : sv.status === "configured" ? "" : "chip--warn"}">${esc(sv.status)}</span>`, esc(sv.detail))).join("")
            : ""),
        "Diagnostics",
      );
  },
  team() {
    const s = desk.settings,
      { concurrent, plan } = s.wakeLimits;
    const chatty = agents().filter((a) => a.chatty);
    const resuming = chatty.filter((a) => a.resumes).length;
    const number = (name: string, value: number | undefined, min: number, max: number, unit: string) => `<span class="set-number"><input type="number" data-limit="${name}" value="${value}" min="${min}" max="${max}" aria-label="${unit}"><span>${unit}</span></span>`;
    const advancedTeamRows =
      toggle("Task Modes Pilot", s.usagePilot, "usagePilot") +
      toggle("Claude Coding Tools", s.claudeCodingTools, "claudeCodingTools") +
      li("Default Subagent Cap", popup(s.defaultMaxSubagents === "max" ? "Uncapped" : s.defaultMaxSubagents ? String(s.defaultMaxSubagents) : "CLI Default", "defaultSubagentLimit")) +
      toggle("Auto-Isolate Parallel Writers", s.autoWorktree !== false, "autoWorktree");
    return group(
      toggle("Agents Work on Their Own", s.autoWake, "autoWake") +
        (s.autoWake
          ? li("At the Same Time", number("concurrent", concurrent, 1, 2147483647, "agents")) +
            li("Keep for You", number("plan", 100 - plan!, 0, 90, "% of plan")) +
            li("Start Fresh At", number("handoff", s.handoffPercent, 40, 95, "% full"), s.handoffTokens ? `Fixed at ${Math.round(s.handoffTokens / 1000)}K tokens.` : "")
          : "") +
        toggle("Continue After Usage Resets", s.resumeAfterReset, "resumeAfterReset") +
        (chatty.length
          ? `<button type="button" class="li link" data-set="toggleResumeList" aria-expanded="${!!form.resumeOpen}"><span class="label"><b>Per-Agent Overrides</b><small>${resuming} of ${chatty.length} enabled</small></span>${icon(form.resumeOpen ? "chevron-down" : "chevron-right", "chev")}</button>` +
            (form.resumeOpen ? chatty.map((a) => li(esc(a.name), `<button class="switch" role="switch" data-set="resumeFor" data-v="${a.id}" aria-label="Continue ${esc(a.name)} after usage resets" aria-checked="${!!a.resumes}"></button>`)).join("") : "")
          : "") +
        toggle("Second Opinions", s.consults, "consults"),
    ) +
      group(
        li("Auto-Close Finished Agents", popup(s.autoCloseIdleMinutes ? `After ${s.autoCloseIdleMinutes} minutes` : "Off", "autoCloseIdleMenu")) +
          toggle("Auto-Close After Delegation", !!s.autoCloseDelegated, "autoCloseDelegated") +
          `<div class="li set-form"><details class="set-more"><summary>Advanced</summary><div class="set-more-list">${advancedTeamRows}</div></details></div>`,
        "Workspace",
      ) +
      group(
        desk.roles!.map((r) => li(esc(roleName(r)), `<span class="value">${count(agents().filter((a) => a.roles.includes(r)).length, "agent")}</span><button class="btn" data-set="editRole" data-v="${esc(r)}">Edit…</button>`)).join("") +
          (form.role ? `<div class="li set-form"><form data-save="role">${field("role", "", "Role name, such as designer", 'maxlength="32"')}<button class="btn btn--primary">Add</button><button type="button" class="btn" data-set="closeForm">Cancel</button></form></div>` : `<div class="li"><button class="btn btn--plain" data-set="addRole">${icon("plus")}Add Role</button></div>`),
        "Roles",
      );
  },
  control() {
    const { trusted, shortcut } = desk.allowed || {};
    return `<div class="group"><div class="ctl-hero"><span class="privacy-icon">${icon("mouse-pointer-2")}</span><div><b>Mac Control</b><p>Lets one agent click and type in other apps for 10 minutes.</p></div></div></div>` +
      group(
        li("Accessibility", trusted ? `<span class="chip chip--ok">${icon("check")}Allowed</span>` : `<button class="btn btn--primary" data-set="accessibility">Allow…</button>`, trusted ? "" : "Re-add Blackseal in System Settings if already on.") +
          li("Stop at Any Time", `<kbd>⇧⌘Esc</kbd>`, shortcut === false ? "Shortcut in use by another app." : ""),
      ) +
      group(
        agents().filter((a) => a.chatty).map((a) => {
          const on = desk.control && (desk.control.agent === a.id || desk.control.scope === "organization");
          return `<div class="li with-icon">${avatar(a, "avatar--sm", { still: true })}<span class="label"><b>${esc(a.name)}</b></span>${on ? `<button class="btn" data-act="stopControl">Stop</button>` : `<button class="btn" data-act="allowControlFor" data-id="${a.id}"${trusted ? "" : " disabled"}>Allow for 10 Minutes</button>`}</div>`;
        }).join("") || li("No agents yet", ""),
        "Agents",
      );
  },
  tools() {
    const { servers = [], available = [], installed = {} as Tools["installed"] } = desk.tools,
      taken = new Set(servers.map((s) => s.source + ":" + (s.original || s.name))),
      free = available.filter((a) => !taken.has(a.source + ":" + a.name));
    const who = agents().filter((a) => a.chatty);
    const access = (s: Server) => `<div class="li set-access"><div class="set-grid">${who.map((a) => `<div class="mcp-agent-row">${avatar(a, "avatar--xs", { still: true })}<span>${esc(a.name)}</span><button class="switch" role="switch" data-set="serverFor" data-v="${esc(s.name)}" data-agent-id="${a.id}" aria-label="${esc(s.name)} for ${esc(a.name)}" aria-checked="${a.enabled.includes(s.name)}"></button></div>`).join("")}</div></div>`;
    const list = servers.map((s) => {
      const chosen = who.filter((a) => a.enabled.includes(s.name)).map((a) => a.name);
      const users = !chosen.length ? "No agents yet" : chosen.length === who.length ? "All agents" : chosen.slice(0, 3).join(", ") + (chosen.length > 3 ? ` and ${chosen.length - 3} more` : "");
      return `<div class="li with-icon"><span class="sq-icon" style="--c:var(--cyan)">${icon("plug")}</span><span class="label"><b>${esc(s.name)}${s.source ? `<span class="mcp-prov-badge">${esc(PROVIDERS[s.source as Kind]?.via || s.source)}</span>` : ""}</b><small>${esc(dots(s.kind === "HTTP" ? "Web address" : "Runs on this " + DEVICE, users))}</small></span><button class="btn" data-set="serverAccess" data-v="${esc(s.name)}" aria-expanded="${form.access === s.name}">${form.access === s.name ? "Done" : "Agents…"}</button><button class="btn" data-set="removeServer" data-v="${esc(s.name)}" aria-label="Remove ${esc(s.name)}">Remove</button></div>${form.access === s.name ? access(s) : ""}`;
    }).join("");
    const json = form.server === "json";
    const add = form.server
      ? `<div class="li mcp-add"><form data-save="server"><div class="mcp-add-head"><span class="label"><b>Add Server</b><small>${json ? "Paste the JSON from the server’s setup page." : "Enter a name and a command or web address."}</small></span>${seg("mcp-mode", "serverMode", [["form", "Form"], ["json", "JSON"]], form.server, "", "How to add")}</div>
        ${json ? `<textarea class="mcp-json" rows="6" aria-label="Server JSON" spellcheck="false" placeholder='{ "mcpServers": { "linear": { "command": "npx", "args": ["-y", "@linear/mcp"] } } }'></textarea>` : `<div class="mcp-add-fields">${field("serverName", "", "Name, e.g. linear")}${field("serverWhere", "", "Command or address, e.g. npx @linear/mcp")}</div>`}
        <div class="mcp-add-foot"><button type="button" class="btn" data-set="closeForm">Cancel</button><button class="btn btn--primary">Add Server</button></div></form></div>`
      : "";
    const actions = form.server ? "" : `<div class="set-actions"><button class="btn btn--primary" data-set="addServer">${icon("plus")}Add Server…</button>${free.length ? `<button class="btn" data-set="importMenu" aria-haspopup="menu">Import…</button>` : ""}</div>`;
    const empty = servers.length || form.server ? "" : li("No servers yet", "");
    const node = `<div class="li with-icon"><span class="sq-icon" style="--c:var(--green)">${icon("square-terminal")}</span><span class="label"><b>Node.js</b><small>Needed for npx servers</small></span>${installed.node ? `<span class="chip chip--ok">${icon("check")}Installed</span>` : `<button class="btn" data-set="setup" data-v="node">Set Up…</button>`}</div>${form.setup === "node" && !installed.node ? guide("node") : ""}`;
    return `<p class="set-intro">Connect extra tools via MCP.</p>${group(empty + list + add)}${actions}${group(node)}`;
  },
  keyboard() {
    const { keybinds = {}, keybindDefs = [] } = desk.settings,
      q = (form.find || "").toLowerCase(),
      groups = new Map();
    for (const [scope, title] of KEY_GROUPS) groups.set(title, [...(groups.get(title) || []), ...keybindDefs.filter((d) => d.scope === scope)]);
    const rows = (defs: Keybind[]) => defs.filter((d) => (d.label + " " + symbols(keybinds[d.id])).toLowerCase().includes(q)).map((d) => li(esc(d.label), `<button class="kbd-rec${form.recording === d.id ? " rec" : ""}" data-set="record" data-v="${d.id}"${form.recording === d.id ? " data-recording" : ""} aria-label="Shortcut for ${esc(d.label)}">${form.recording === d.id ? "Press keys…" : esc(symbols(keybinds[d.id]) || "Not set")}</button>${keybinds[d.id] ? `<button class="ib" data-set="clearKey" data-v="${d.id}" aria-label="Clear shortcut for ${esc(d.label)}" data-tip="Clear">${icon("x")}</button>` : ""}`, "", " kb-row")).join("");
    const shown = [...groups].map(([title, defs]) => [title, rows(defs)]).filter(([, html]) => html);
    return `${group(toggle("Esc Stops Replies", desk.settings.escStops, "escStops", "Keep agents running on Esc when off."))}<div class="field kb-search">${icon("search")}<input type="search" data-field="find" value="${esc(form.find || "")}" placeholder="Search shortcuts" aria-label="Search shortcuts"></div>${shown.map(([title, html]) => group(html, title)).join("") || `<p class="set-note">No matching shortcuts.</p>`}${group(li("Switch to an agent", `<kbd>${symbols("Cmd+1")}</kbd> to <kbd>${symbols("Cmd+9")}</kbd>`) + li("Close panel", `<kbd>${symbols("Cmd+W")}</kbd>`), "Fixed")}<button class="btn" data-set="resetKeys">Restore Defaults</button>`;
  },
  dictation: () =>
    group(
      li("Shortcut", `<kbd class="shortcut-key">${esc(symbols(desk.settings.keybinds?.dictate) || "Not set")}</kbd>`, "Change in Keyboard.") +
        toggle("Send After Speaking", desk.prefs.sendAfterDictation, "pref:sendAfterDictation", "Review text first when off."),
    ) + `<p class="set-note">${WINDOWS ? "Uses Windows Speech Recognition." : "Uses built-in macOS dictation."}</p>`,
  updates() {
    const r = releaseInfo;
    const status = form.update
      ? form.update
      : r?.available
        ? `Update available: ${r.latest}${r.prerelease ? " (beta)" : ""}.`
        : r?.error
          ? r.error
          : r?.checked
            ? `Up to date${r.latest ? " (" + r.latest + ")" : ""}.`
            : "Check GitHub for updates.";
    const download = r?.available && r.assetUrl
      ? `<button type="button" class="btn btn--pill btn--primary" data-link="${esc(r.assetUrl)}">Download ${esc(r.assetName || "Installer")}</button>`
      : "";
    const notes = r?.url
      ? `<button type="button" class="btn btn--pill" data-link="${esc(r.url)}">Release Notes</button>`
      : "";
    const sourceBtn = !WINDOWS
      ? `<button type="button" class="btn btn--pill" data-set="update">Build from Source</button>`
      : "";
    return `<div class="group"><div class="upd card"><span class="app-icon-sm"></span><div><b>Blackseal ${esc(desk.version || "")}</b><p>${esc(status)}</p></div><button type="button" class="btn btn--pill" data-set="checkGithub">Check Now</button></div></div>` +
      `<div class="set-actions">${download}${notes}${sourceBtn}</div>`;
  },
};
const steps = () => group(`<div class="li set-guide set-steps"><ol>
  <li><b>Open PowerShell.</b> Press the Windows key, type PowerShell and press Enter.</li>
  <li><b>Install the ones you use.</b> Copy an Install line below, paste it into PowerShell and press Enter. You don’t need Node.js.</li>
  <li><b>Sign in.</b> Close PowerShell, open it again and run the Sign in line.</li>
  <li><b>Come back here</b> and choose Check Again.</li></ol><button class="btn btn--primary" data-set="recheck">Check Again</button></div>`);
const commands = (kind: Kind, install: boolean) => {
  const line = (name: string, code: string) => `<span>${name}</span><code class="selectable">${esc(code)}</code><button class="btn" data-set="copyText" data-v="${esc(code)}" aria-label="Copy ${name} command for ${esc(PROVIDERS[kind].name)}">Copy</button>`;
  return `<div class="li set-commands">${install ? line("Install", SETUP[kind]!.install) : ""}${line("Sign in", SETUP[kind]!.login)}</div>`;
};
const guide = (kind: string) => {
  const s = SETUP[kind]!;
  const step = (n: number, text: string, code?: string) => `<li><span>${text}</span>${code ? `<code class="selectable">${esc(code)}</code><button class="btn" data-set="copyText" data-v="${esc(code)}">Copy</button>` : ""}</li>`;
  return `<div class="li set-guide"><ol>${step(1, WINDOWS ? "Open PowerShell from the Start menu and run" : "In Terminal, run", s.install)}${s.login ? step(2, "Open a new window and sign in with", s.login) : ""}${step(s.login ? 3 : 2, "Come back here and choose Check Again.")}</ol><button class="btn btn--primary" data-set="recheck" data-v="${kind}">Check Again</button><button class="btn btn--plain" data-link="${s.link}">Open instructions</button></div>`;
};

function show() {
  if (!win) return;
  paint($(".sw-nav", win), SECTIONS.filter(matches).map(([id, label, art, color]) => `<button class="row${id === section ? " sel" : ""}" data-set="section" data-v="${id}"${id === section ? ' aria-current="page"' : ""}><span class="sq-icon" style="--c:var(--${color})">${icon(art)}</span><span class="name">${label}</span>${id === "updates" && releaseInfo?.available ? `<span class="upd-dot" aria-label="Update available"></span>` : ""}</button>`).join(""));
  $(".sw-head h1", win!)!.textContent = SECTIONS.find(([id]) => id === section)![1];
  paint($(".sw-body", win), `<div data-key="${section}">${PAGES[section as keyof typeof PAGES]()}</div>`);
  $$(".seg", win).forEach(placeThumb);
}
const matches = ([id, label]: [string, string, string, string]) => {
  const q = (form.search || "").toLowerCase();
  return !q || label.toLowerCase().includes(q) || PAGES[id as keyof typeof PAGES]().replace(/<[^>]+>/g, " ").toLowerCase().includes(q);
};
export function openSettings(to = "general") {
  section = to;
  if (win) return show();
  form = {};
  win = sheet(
    `<nav class="sw-side"><div class="sw-top"><button class="ib sw-close" data-close aria-label="Close Settings" data-tip="Close">${icon("x")}</button></div><div class="field sw-search">${icon("search")}<input type="search" data-field="search" placeholder="Search" aria-label="Search settings"></div><div class="sw-nav"></div></nav>
    <section class="sw-main"><header class="sw-head"><h1></h1></header><div class="sw-body scroll"></div></section>`,
    { cls: "=settings-window glass--strong", label: "Settings", recording: () => !!form.recording, onClose: () => (win = null) },
  );
  show();
  win.addEventListener("click", clicked);
  win.addEventListener("input", typed);
  win.addEventListener("change", changed);
  win.addEventListener("submit", (e) => {
    e.preventDefault();
    e.stopPropagation();
    attempt(() => SAVE[(e.target as HTMLFormElement).dataset.save!]?.(e.target as HTMLFormElement));
  });
  checkControl();
}
async function checkControl() {
  desk.allowed = await call<typeof desk.allowed>("controlReady");
  show();
}
addEventListener("focus", () => win && attempt(checkControl));
on("change", () => win && !form.recording && requestAnimationFrame(show));
on("update", (u: { step?: string } | null) => {
  form.update = u?.step || "";
  show();
  if (!win && u?.step) toast(u.step, { icon: "refresh-cw" });
});
on("navigate", (to: { page?: string }) => to.page === "settings" && openSettings());

function typed(e: Event) {
  const { field: name } = (e.target as HTMLInputElement).dataset;
  if (!["find", "search"].includes(name!)) return;
  form[name as "find"] = (e.target as HTMLInputElement).value;
  show();
}
function changed(e: Event): Promise<unknown> | void {
  const { limit } = (e.target as HTMLInputElement).dataset;
  if (!limit) return;
  const value = Number((e.target as HTMLInputElement).value);
  if (limit === "handoff") return attempt(() => call("setting", { handoffPercent: value }));
  attempt(() => call("setting", { wakeLimits: { ...desk.settings.wakeLimits, [limit]: limit === "plan" ? 100 - value : value } }));
}
const put = (patch: Form) => {
  form = { find: form.find, search: form.search, ...patch };
  show();
  $(".set-form input, .mcp-add input, .mcp-add textarea", win!)?.focus();
};
function attribute(name: string, value: string) {
  if (value) root.dataset[name] = value;
  else delete root.dataset[name];
  localStorage.setItem(name, value || "");
  show();
}
export function setTheme(to: string) {
  localStorage.setItem("theme", to);
  call("theme", { mode: to }).catch(() => {});
  applyTheme();
}
const dark = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  const theme = localStorage.getItem("theme") || "auto",
    next = theme === "dark" || (theme === "auto" && dark.matches) ? "dark" : "light";
  if (root.dataset.theme !== next) {
    root.classList.add("theme-shift");
    root.dataset.theme = next;
    setTimeout(() => root.classList.remove("theme-shift"), 320);
  }
  show();
}
dark.addEventListener("change", applyTheme);

const SAVE: Record<string, (f: HTMLFormElement) => Promise<void>> = {
  async key(f) {
    const key = $<HTMLInputElement>("input", f)!.value.trim();
    if (!key) return;
    const r = await call<{ error?: string } | null>("saveKey", { key });
    put({});
    toast(r?.error || "OpenRouter connected", { icon: r?.error ? "triangle-alert" : "circle-check" });
  },
  async role(f) {
    const name = $<HTMLInputElement>("input", f)!.value.trim().toLowerCase().replace(/\s+/g, "-");
    if (!name) return;
    await call("createRole", { name });
    put({});
    editRole(name);
  },
  async botApi(f) {
    const host = $<HTMLInputElement>("input[name='host']", f)!.value.trim() || "127.0.0.1";
    const port = Number($<HTMLInputElement>("input[name='port']", f)!.value || 48190);
    await call("setting", { botApiHost: host, botApiPort: port });
    toast("Updated Bot API settings", { icon: "check" });
  },
  async remoteApi(f) {
    const host = $<HTMLInputElement>("input[name='host']", f)!.value.trim() || "0.0.0.0";
    const port = Number($<HTMLInputElement>("input[name='port']", f)!.value || 48195);
    await call("setting", { remoteHost: host, remotePort: port });
    toast("Updated Remote Daemon settings", { icon: "check" });
  },
  async bot(f) {
    const name = $<HTMLInputElement>("input", f)!.value.trim();
    if (!name) return;
    const made = await call<{ id: string; name: string; token: string; apiUrl: string; apiEnabled: boolean }>("createBot", { name });
    put({});
    showBotToken(made);
  },
  async server(f) {
    const raw = $<HTMLTextAreaElement>("textarea", f)?.value.trim();
    const found = raw === undefined ? fromFields($$<HTMLInputElement>("input", f).map((i) => i.value.trim())) : fromJson(raw);
    for (const [name, config] of found) await call("addServer", { name, config });
    if (found.length) put({ access: found[0]![0] });
  },
};
function fromFields([name, where]: string[]): [string, unknown][] {
  if (!name || !where) throw Error("Enter a name and a command or address.");
  const [command, ...args] = where.match(/"[^"]*"|\S+/g)!.map((x) => x.replace(/^"|"$/g, ""));
  return [[name, /^https?:/.test(where) ? { url: where } : { command, args }]];
}
function fromJson(text: string): [string, unknown][] {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Error("That isn’t valid JSON. Copy the whole block, including the outer braces.");
  }
  const found = Object.entries<Record<string, unknown>>(parsed?.mcpServers || parsed || {}).filter(([, config]) => config?.command || config?.url);
  if (!found.length) throw Error("No server found. Each one needs a name with a command or url.");
  return found.map(([name, { command, args, env, url, headers }]) => [name, JSON.parse(JSON.stringify(url ? { url, headers } : { command, args, env }))]);
}
const setting = (name: keyof Settings) => call("setting", { [name]: !desk.settings[name] });
const SET: Record<string, (t: HTMLElement) => unknown> = {
  usagePilot: () => setting("usagePilot"),
  claudeCodingTools: () => setting("claudeCodingTools"),
  section: (t) => {
    section = t.dataset.v!;
    form = { search: form.search };
    show();
    $(".sw-body", win!)!.scrollTop = 0;
  },
  closeForm: () => put({}),
  login: async () => {
    desk.login = await call<boolean>("openAtLogin", { on: !desk.login });
    show();
  },
  theme: (t) => setTheme(t.dataset.v!),
  accent: (t) => (applyAccent(t.dataset.v!), show()),
  ownAccent: (t) => openAccentPicker(t, show),
  transparency: () => attribute("transparency", root.dataset.transparency === "reduce" ? "" : "reduce"),
  motion: () => attribute("motion", root.dataset.motion === "reduce" ? "" : "reduce"),
  recheck: async (t) => {
    const { installed } = await call<Tools>("findTools");
    if (!t.dataset.v) {
      const ready = (["claude", "codex", "gemini"] as Kind[]).filter((kind) => installed[PROVIDERS[kind].install!]).map((kind) => PROVIDERS[kind].name);
      return toast(ready.length ? "Found " + ready.join(", ") : "Nothing found yet. Finish an install, then check again.", { icon: ready.length ? "check" : "search" });
    }
    const tool = t.dataset.v === "gemini" ? "antigravity" : t.dataset.v;
    if (installed[tool as keyof Tools["installed"]]) return toast((PROVIDERS[t.dataset.v as Kind]?.name || "Node.js") + " is ready", { icon: "check" });
    toast("Not found yet. Finish the install, then check again.", { icon: "search" });
  },
  setup: (t) => put({ setup: form.setup === t.dataset.v ? null : t.dataset.v }),
  copyText: (t) => navigator.clipboard.writeText(t.dataset.v!).then(() => toast("Copied", { icon: "copy" })),
  openKey: () => put({ key: true }),
  removeKey: () =>
    confirm({
      title: "Remove the OpenRouter key?",
      text: "Agents that use OpenRouter stop working until you add a key again.",
      actions: [{ label: "Remove", style: "btn--danger btn--filled", run: () => call("saveKey", { key: "" }) }, { label: "Cancel" }],
    }),
  budget: (t) => {
    const now = desk.settings.openrouterBudget,
      period = now?.period || "monthly";
    menu(t, [
      { label: "None", check: !now, run: () => call("openrouterBudget", { amount: null, period }) },
      "-",
      ...BUDGETS.map((amount) => ({ label: `$${amount} a ${PERIODS[period]}`, check: now?.amount === amount, run: () => call("openrouterBudget", { amount, period }) })),
      "-",
      ...["daily", "weekly", "monthly"].map((p) => ({ label: "Count by " + PERIODS[p], check: period === p, run: () => call("openrouterBudget", { amount: now?.amount || 10, period: p }) })),
    ], "end");
  },
  escStops: () => setting("escStops"),
  autoWake: () => setting("autoWake"),
  resumeAfterReset: () => setting("resumeAfterReset"),
  toggleResumeList: () => {
    form.resumeOpen = !form.resumeOpen;
    show();
  },
  resumeFor: (t) => call("resumeRule", { id: t.dataset.v, on: !agent(t.dataset.v)!.resumes }),
  consults: () => setting("consults"),
  defaultSubagentLimit: (t) => {
    const now = desk.settings.defaultMaxSubagents;
    const pick = (value: number | "max" | null) => () => call("setting", { defaultMaxSubagents: value });
    menu(t, [
      { label: "CLI Default", check: !now, run: pick(null) },
      "-",
      ...[16, 32, 64, 128, 256].map((n) => ({ label: String(n), check: now === n, run: pick(n) })),
      { label: "Uncapped", check: now === "max", run: pick("max") },
    ], "end");
  },
  autoWorktree: () => call("setting", { autoWorktree: desk.settings.autoWorktree === false }),
  autoCloseIdleMenu: (t) => {
    const now = desk.settings.autoCloseIdleMinutes || 0;
    const pick = (mins: number) => () => call("setting", { autoCloseIdleMinutes: mins });
    menu(t, [
      { label: "Off", check: !now, run: pick(0) },
      "-",
      { label: "After 15 minutes", check: now === 15, run: pick(15) },
      { label: "After 20 minutes", check: now === 20, run: pick(20) },
      { label: "After 30 minutes", check: now === 30, run: pick(30) },
    ], "end");
  },
  autoCloseDelegated: () => call("setting", { autoCloseDelegated: !desk.settings.autoCloseDelegated }),
  botApiEnabled: () => call("setting", { botApiEnabled: !desk.settings.botApiEnabled }),
  remoteEnabled: () => call("setting", { remoteEnabled: !desk.settings.remoteEnabled }),
  peerExecEnabled: () => call("setting", { peerExecEnabled: !desk.settings.peer?.execEnabled }),
  mobileEnabled: () => call("mobileSet", { enabled: !desk.settings.mobile?.enabled, bind: desk.settings.mobile?.bind || "127.0.0.1", port: desk.settings.mobile?.port || 48196 }),
  mobileWifi: () => call("mobileSet", { enabled: true, bind: desk.settings.mobile?.wifiOn ? "127.0.0.1" : "0.0.0.0", port: desk.settings.mobile?.port || 48196 }),
  mobileToken: async () => {
    const info = await call<{ token: string; addr?: string; url?: string; wifiOn?: boolean; wifiUrl?: string | null; pairQr?: string | null; status?: { url?: string; serveUrl?: string } }>("mobileRotateToken");
    const port = desk.settings.mobile?.port || 48196;
    const displayUrl = info.wifiOn && info.wifiUrl ? info.wifiUrl : (info.url || info.status?.url || (info.addr ? `http://${info.addr}` : `http://${desk.settings.mobile?.bind || "127.0.0.1"}:${port}`));
    const serveUrl = info.status?.serveUrl || desk.settings.tailscaleServeUrl || "";
    const directTsUrl = !serveUrl && info.wifiOn && form.remoteTailscaleIp ? `http://${form.remoteTailscaleIp}:${port}` : "";
    const tailscaleUrl = serveUrl || directTsUrl;
    const tailscaleHref = tailscaleUrl ? `${tailscaleUrl.replace(/\/$/, "")}/#token=${info.token}` : "";
    const qrBlock = info.pairQr
      ? `<div class="qr-pair"><div class="qr-frame">${info.pairQr}</div><p>Scan with your phone camera on the same Wi-Fi.</p></div>`
      : `<p class="lead">${info.wifiOn ? "Couldn’t find your Wi-Fi address. Copy the link and token below." : "Copy this token, or turn on Same Wi-Fi for a QR code."}</p>`;
    const tailscaleBlock = tailscaleUrl
      ? `<div class="bot-snippet"><div class="bot-snippet-head"><b>Tailscale Link</b><button type="button" class="btn btn--pill rv-mini" data-act="copyRaw" data-text="${esc(tailscaleHref)}">${icon("copy")}<span>Copy</span></button></div><pre class="selectable"><code>${esc(tailscaleUrl)}</code></pre><span class="bot-note">Works over cellular with Tailscale on. Copy includes your token.</span></div>`
      : form.remoteTailscaleIp && !info.wifiOn
        ? `<div class="bot-snippet"><div class="bot-snippet-head"><b>Tailscale</b></div><span class="bot-note">Turn on Same Wi-Fi or click Share to reach your phone over cellular.</span></div>`
        : "";
    sheet(
      `<div class="sheet-body bot-sheet">
        <h2>${info.pairQr ? "Connect Phone" : "Phone Token"}</h2>
        ${qrBlock}
        ${tailscaleBlock}
        <div class="bot-snippet"><div class="bot-snippet-head"><b>${info.wifiOn && info.wifiUrl ? "Wi-Fi Link" : "Link"}</b><button type="button" class="btn btn--pill rv-mini" data-act="copyRaw" data-text="${esc(displayUrl)}">${icon("copy")}<span>Copy</span></button></div><pre class="selectable"><code>${esc(displayUrl)}</code></pre></div>
        <div class="bot-snippet"><div class="bot-snippet-head"><b>Token</b><button type="button" class="btn btn--pill rv-mini" data-act="copyRaw" data-text="${esc(info.token)}">${icon("copy")}<span>Copy</span></button></div><div class="bot-secret selectable"><code>${esc(info.token)}</code></div><span class="bot-note">Clicking Connect creates a new token and signs out older ones.</span></div>
      </div><div class="sheet-foot"><button type="button" class="btn btn--pill btn--primary" data-close>Done</button></div>`,
      { cls: "glass", label: info.pairQr ? "Connect Phone" : "Phone Token" },
    );
  },
  serveStart: async () => {
    const port = desk.settings.mobile?.port || 48196;
    const res = await call<{ url: string; port: number }>("tailscaleServeStart", { port });
    toast("Sharing privately at " + res.url, { icon: "globe" });
  },
  serveStop: async () => {
    await call("tailscaleServeStop");
    toast("Stopped Tailscale preview link", { icon: "check" });
  },
  retentionMenu: (t) => {
    const now = desk.settings.retentionDays || 0;
    const pick = (days: number) => () => call("setting", { retentionDays: days });
    menu(t, [
      { label: "30 days", check: now === 30, run: pick(30) },
      { label: "90 days", check: now === 90, run: pick(90) },
      { label: "Forever", check: !now, run: pick(0) },
    ], "end");
  },
  checkHealth: () => {
    form.checkingHealth = true;
    show();
    call<NonNullable<Form["health"]>>("checkConnections")
      .then((res) => { form.health = res; })
      .catch((err) => { toast(String(err)); })
      .finally(() => { form.checkingHealth = false; show(); });
  },
  refreshCatalog: () => {
    form.refreshingCatalog = true;
    show();
    call<{ codex: unknown[]; claude: unknown[]; antigravity: unknown[]; errors: { provider: string; message: string }[] }>("refreshCatalog")
      .then((res) => {
        const counts = `Catalog: ${res.claude.length} Claude · ${res.codex.length} Codex · ${res.antigravity.length} Gemini models`;
        form.catalogNote = res.errors.length ? `${counts} (${res.errors.map((e) => `${e.provider}: ${e.message}`).join("; ")})` : counts;
      })
      .catch((err) => { toast(String(err)); })
      .finally(() => { form.refreshingCatalog = false; show(); });
  },
  remoteDisconnect: async () => {
    await call("remoteDisconnect");
    form.remoteConnected = false;
    form.remoteAddr = "";
    confirm({
      title: "Switch back to local daemon?",
      text: "Restart Blackseal to reconnect to this computer's local workspace.",
      actions: [{ label: "Restart Now", style: "btn--primary", run: () => call("restartApp") }, { label: "Later" }],
    });
  },
  addBot: () => put({ bot: true }),
  addRole: () => put({ role: true }),
  editRole: (t) => editRole(t.dataset.v!),
  accessibility: () => call("allowControl"),
  addServer: () => put({ server: "form" }),
  importMenu: (t) => {
    const taken = new Set(desk.tools.servers.map((s) => s.source + ":" + (s.original || s.name)));
    const free = desk.tools.available.filter((a) => !taken.has(a.source + ":" + a.name));
    menu(t, free.map((a) => ({ icon: "plug", label: a.name, sub: PROVIDERS[a.source as Kind]?.via || a.source, run: () => call("addServer", { name: a.name, source: a.source }) })));
  },
  serverAccess: (t) => put({ access: form.access === t.dataset.v ? null : t.dataset.v }),
  serverFor: (t) => call("toggleServer", { id: t.dataset.agentId, name: t.dataset.v }),
  removeServer: (t) =>
    confirm({
      title: `Remove ${t.dataset.v}?`,
      text: "Agents lose access to it. The original setup in other apps stays.",
      actions: [{ label: "Remove", style: "btn--danger btn--filled", run: () => call("removeServer", { name: t.dataset.v }) }, { label: "Cancel" }],
    }),
  record: (t) => {
    form.recording = form.recording === t.dataset.v ? null : t.dataset.v;
    show();
  },
  clearKey: (t) => call("setKeybind", { id: t.dataset.v, combo: "" }),
  resetKeys: () => call("resetKeybinds", {}),
  update: () => call("checkForUpdates"),
  checkGithub: async () => {
    form.update = "Checking GitHub…";
    show();
    await checkLatestRelease(true);
    form.update = undefined;
    show();
  },
};
function clicked(e: Event): Promise<unknown> | void {
  const t = (e.target as Element).closest<HTMLElement>("[data-set]");
  if (!t) return;
  const { set } = t.dataset;
  if (set === "peerExecEnabled" && !desk.settings.peer) {
    return toast("Quit and Stop All Agents, then reopen Blackseal to finish updating.", { icon: "refresh-cw" });
  }
  const isSwitch = t.getAttribute("role") === "switch";
  const was = isSwitch ? t.getAttribute("aria-checked") === "true" : false;
  if (isSwitch) t.setAttribute("aria-checked", String(!was));
  const revert = () => {
    if (isSwitch && t.isConnected) t.setAttribute("aria-checked", String(was));
  };
  if (set!.startsWith("pref:")) {
    const key = set!.slice(5);
    return attempt(() => Promise.resolve(call("pref", { key, value: !was })).catch((err) => { revert(); throw err; }));
  }
  return attempt(() => Promise.resolve(SET[set!]?.(t)).catch((err) => { revert(); throw err; }));
}
act({
  settings: () => openSettings(),
  "key:settings": () => openSettings(),
  serverMode: (t) => put({ server: t.dataset.v }),
  textSize: (t) => attribute("textSize", t.dataset.v === "default" ? "" : t.dataset.v!),
});
const MODIFIERS = new Set(["Meta", "Control", "Alt", "Shift"]);
document.addEventListener(
  "keydown",
  (e) => {
    if (!form.recording || !win) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (MODIFIERS.has(e.key)) return;
    const id = form.recording;
    form.recording = null;
    show();
    if (e.key !== "Escape") attempt(() => call("setKeybind", { id, combo: comboOf(e) }));
  },
  true,
);

export function showBotToken(info: { name: string; token: string; apiUrl: string; apiEnabled: boolean }) {
  const curl = `curl -H "Authorization: Bearer ${info.token}" ${info.apiUrl}/v1/inbox`;
  const cli = `blackseal bot --token ${info.token} inbox`;
  sheet(`<div class="sheet-body bot-sheet">
      <h2>Connect ${esc(info.name)}</h2>
      <p class="lead">Copy this token now — it won’t be shown again.</p>
      <div class="bot-secret selectable"><code>${esc(info.token)}</code><button type="button" class="btn btn--pill" data-act="copyRaw" data-text="${esc(info.token)}">${icon("copy")}<span>Copy</span></button></div>
      <div class="bot-snippet"><div class="bot-snippet-head"><b>HTTP URL</b><button type="button" class="btn btn--pill rv-mini" data-act="copyRaw" data-text="${esc(curl)}">${icon("copy")}<span>Copy</span></button></div><pre class="selectable"><code>${esc(curl)}</code></pre></div>
      <div class="bot-snippet"><div class="bot-snippet-head"><b>CLI</b><button type="button" class="btn btn--pill rv-mini" data-act="copyRaw" data-text="${esc(cli)}">${icon("copy")}<span>Copy</span></button></div><pre class="selectable"><code>${esc(cli)}</code></pre></div>
    </div><div class="sheet-foot"><button type="button" class="btn btn--pill btn--primary" data-close>Done</button></div>`);
}
export function showRemoteToken(info: { token: string; addr: string; wifiAddr?: string | null; host?: string; port?: number; enabled: boolean }) {
  const ssh = `ssh -N -L 48195:127.0.0.1:48195 <user>@<host-ip>`;
  const host = info.host || "";
  const wild = host === "0.0.0.0" || host === "::";
  const tsAddr = form.remoteTailscaleIp && info.port && (wild || host === form.remoteTailscaleIp) ? `${form.remoteTailscaleIp}:${info.port}` : "";
  const bestAddr = tsAddr || info.addr;
  const local = bestAddr.startsWith("127.0.0.1") || bestAddr.startsWith("::1") || bestAddr.startsWith("[::1]");
  const wifiNote = tsAddr && info.wifiAddr && info.wifiAddr !== tsAddr ? `<span class="bot-note">Same Wi-Fi: ${esc(info.wifiAddr)}</span>` : "";
  sheet(`<div class="sheet-body bot-sheet">
      <h2>Connection Token</h2>
      <p class="lead">Paste both values into Blackseal on your other computer. Previous tokens stop working.</p>
      <div class="bot-snippet"><div class="bot-snippet-head"><b>${tsAddr ? "Address (Tailscale)" : "Address"}</b><button type="button" class="btn btn--pill rv-mini" data-act="copyRaw" data-text="${esc(bestAddr)}">${icon("copy")}<span>Copy</span></button></div><pre class="selectable"><code>${esc(bestAddr)}</code></pre>${wifiNote}${info.enabled && local ? `<span class="bot-note">Click Allow Other Computers first so other devices can connect.</span>` : ""}</div>
      <div class="bot-snippet"><div class="bot-snippet-head"><b>Token</b><button type="button" class="btn btn--pill rv-mini" data-act="copyRaw" data-text="${esc(info.token)}">${icon("copy")}<span>Copy</span></button></div><div class="bot-secret selectable"><code>${esc(info.token)}</code></div></div>
      <details class="set-more"><summary>Using SSH instead of Tailscale?</summary><div class="bot-snippet"><div class="bot-snippet-head"><b>Run on the other computer</b><button type="button" class="btn btn--pill rv-mini" data-act="copyRaw" data-text="${esc(ssh)}">${icon("copy")}<span>Copy</span></button></div><pre class="selectable"><code>${esc(ssh)}</code></pre></div></details>
    </div><div class="sheet-foot"><button type="button" class="btn btn--pill btn--primary" data-close>Done</button></div>`);
}
export function showPairCode(info: { code: string; expiresIn: number; addr: string; wifiAddr?: string | null; host?: string; port?: number; enabled: boolean }) {
  const host = info.host || "";
  const wild = host === "0.0.0.0" || host === "::";
  const tsAddr = form.remoteTailscaleIp && info.port && (wild || host === form.remoteTailscaleIp) ? `${form.remoteTailscaleIp}:${info.port}` : "";
  const bestAddr = tsAddr || info.addr;
  const wifiNote = tsAddr && info.wifiAddr && info.wifiAddr !== tsAddr ? `<span class="bot-note">Same Wi-Fi: ${esc(info.wifiAddr)}</span>` : "";
  const winCmd = `.\\scripts\\setup-worker-account.ps1 -HostAddr "${bestAddr}" -Code "${info.code}"`;
  const s = sheet(`<div class="sheet-body bot-sheet">
      <h2>Pair Another Computer</h2>
      <p class="lead">Open Blackseal on the other computer, click <b>Join Another Computer → Connect…</b>, and enter this address and 6-digit code.</p>
      <div class="bot-snippet"><div class="bot-snippet-head"><b>${tsAddr ? "Address (Tailscale)" : "Address"}</b><button type="button" class="btn btn--pill rv-mini" data-act="copyRaw" data-text="${esc(bestAddr)}">${icon("copy")}<span>Copy</span></button></div><pre class="selectable"><code>${esc(bestAddr)}</code></pre>${wifiNote}</div>
      <div class="bot-snippet"><div class="bot-snippet-head"><b>One-Time Code</b><span class="bot-note" data-pair-timer>Expires in 2:00</span></div><div class="pair-code selectable"><code>${esc(info.code)}</code></div></div>
      <details class="set-more"><summary>Optional: Isolated Windows Worker</summary><div class="bot-snippet"><div class="bot-snippet-head"><b>Run in Admin PowerShell inside your Blackseal folder</b><button type="button" class="btn btn--pill rv-mini" data-act="copyRaw" data-text="${esc(winCmd)}">${icon("copy")}<span>Copy</span></button></div><pre class="selectable"><code>${esc(winCmd)}</code></pre></div></details>
    </div><div class="sheet-foot"><button type="button" class="btn" data-pair-refresh>New Code</button><button type="button" class="btn btn--pill btn--primary" data-close>Done</button></div>`);
  let left = Math.max(0, Math.round(info.expiresIn || 120));
  const timerEl = $<HTMLElement>("[data-pair-timer]", s);
  const tick = () => {
    if (!timerEl || !s.isConnected) { clearInterval(iv); return; }
    if (left <= 0) { timerEl.textContent = "Expired — click New Code"; clearInterval(iv); return; }
    const m = Math.floor(left / 60);
    const sec = String(left % 60).padStart(2, "0");
    timerEl.textContent = `Expires in ${m}:${sec}`;
    left -= 1;
  };
  const iv = setInterval(tick, 1000);
  tick();
  const refresh = $<HTMLButtonElement>("[data-pair-refresh]", s);
  refresh?.addEventListener("click", () => attempt(async () => {
    clearInterval(iv);
    const next = await call<{ code: string; expiresIn: number; addr: string; wifiAddr?: string | null; host?: string; port?: number; enabled: boolean }>("createPairCode");
    s.close();
    showPairCode(next);
  }));
}
act({
  copyRaw: (t) => navigator.clipboard.writeText(t.dataset.text || "").then(() => toast("Copied", { icon: "copy" })),
  createPairCode: async () => {
    const info = await call<{ code: string; expiresIn: number; addr: string; wifiAddr?: string | null; host?: string; port?: number; enabled: boolean }>("createPairCode");
    showPairCode(info);
  },
  allowRemoteNetwork: async () => {
    await call("setting", { remoteHost: "0.0.0.0", remotePort: desk.settings.remotePort || 48195 });
    form.remoteTailscaleLoaded = false;
    toast("Now accepting other computers", { icon: "check" });
    show();
  },
  rotateBotToken: async (t) => {
    const info = await call<{ name: string; token: string; apiUrl: string; apiEnabled: boolean }>("rotateBotToken", { id: t.dataset.id });
    showBotToken(info);
  },
  peerApproval: (t) => call("setting", { peerApproval: t.dataset.v === "auto" ? "auto" : "ask" }),
  openPairPeer: () => openPairPeer(),
  openRemoteJoin: () => openRemoteJoin(),
  openIsolatedWorker: () => openIsolatedWorker(),
  rotateRemoteToken: async () => {
    const info = await call<{ token: string; addr: string; wifiAddr?: string | null; host?: string; port?: number; enabled: boolean }>("rotateRemoteToken");
    showRemoteToken(info);
  },
  choosePeerFolder: async () => {
    const chosen = await call<string | null>("chooseFolder", { title: "Choose Remote Work Folder", start: desk.settings.peer?.workDir });
    if (!chosen) return;
    await call("setPeerWorkDir", { path: chosen });
    toast("Updated remote work folder", { icon: "check" });
    show();
  },
  stopAllPeerJobs: async () => {
    const res = await call<{ stopped: number }>("stopAllPeerJobs");
    toast(res.stopped ? `Stopped ${res.stopped} job${res.stopped === 1 ? "" : "s"}` : "No running jobs", { icon: "check" });
    show();
  },
  testPeer: async (t) => {
    const info = await call<{ name?: string; os?: string; cpus?: number; gpu?: string; tools?: Record<string, string>; execEnabled?: boolean; activeJobs?: number; isolated?: boolean }>("testPeer", { id: t.dataset.id });
    const tools = Object.keys(info.tools || {});
    const parts = [info.os, info.cpus ? `${info.cpus} cores` : "", info.gpu, info.isolated ? "isolated" : "", tools.length ? tools.join(", ") : "", info.execEnabled ? (info.activeJobs ? `${info.activeJobs} running` : "jobs ready") : "jobs off"].filter(Boolean);
    toast(`${info.name || "Computer"}: ${parts.join(" · ")}`, { icon: "check" });
  },
  switchHost: async (t) => {
    if (form.switchingHost) return;
    const id = t.dataset.id || "";
    const name = t.dataset.name || "that computer";
    const runSwitch = async (force: boolean) => {
      if (form.switchingHost) return;
      form.switchingHost = true;
      show();
      try {
        if (force) toast(`Moving workspace to ${name}…`);
        const res = await call<{ needsConfirm?: boolean; running?: string[]; switched?: boolean; remoteEnabledChanged?: boolean; remoteHost?: string; remotePort?: number; newHost?: { name: string; addr: string; token: string } }>("switchHost", { peer: id, force });
        if (res.needsConfirm) {
          const who = (res.running || []).join(", ") || "One or more agents";
          confirm({
            title: "Agents are still working",
            text: `${who} ${res.running && res.running.length === 1 ? "is" : "are"} working right now. Switching host to ${name} will interrupt active work on this computer.`,
            actions: [
              { label: "Switch Anyway", style: "btn--danger btn--filled", run: () => runSwitch(true) },
              { label: "Cancel" },
            ],
          });
          return;
        }
        if (res.switched && res.newHost?.addr && res.newHost?.token) {
          await call("remoteConnect", { addr: res.newHost.addr, token: res.newHost.token, skipTest: true });
          form.remoteConnected = true;
          form.remoteAddr = res.newHost.addr;
          show();
          const hostNote = res.remoteEnabledChanged
            ? ` Remote sharing was turned on for ${res.newHost.name || name} (${res.remoteHost || "0.0.0.0"}:${res.remotePort || 48195}) so this computer can reconnect.`
            : "";
          confirm({
            title: `Moved workspace to ${res.newHost.name || name}`,
            text: `Restart Blackseal to reconnect to the new host. Make sure the new host is also restarted if it was viewing this computer.${hostNote}`,
            actions: [{ label: "Restart Now", style: "btn--primary", run: () => call("restartApp") }, { label: "Later" }],
          });
        }
      } finally {
        form.switchingHost = false;
        show();
      }
    };
    await runSwitch(false);
  },
  removePeer: (t) => {
    const id = t.dataset.id || "";
    const name = t.dataset.name || "this computer";
    confirm({
      title: `Remove ${name}?`,
      text: "Agents will no longer be able to send files or jobs to it.",
      actions: [{ label: "Remove", style: "btn--danger btn--filled", run: async () => {
        await call("removePeer", { id });
        show();
      } }, { label: "Cancel" }],
    });
  },
});
async function editRole(name: string) {
  const { text } = await call<{ text: string }>("role", { name });
  const s = sheet(
    `<div class="sheet-body"><h2>${esc(roleName(name))}</h2><p class="lead">What an agent with this role is told about its job.</p><textarea class="role-text" spellcheck="true" aria-label="Instructions">${esc(text)}</textarea></div><div class="sheet-foot"><button class="btn btn--plain btn--danger" data-remove>Delete Role…</button><span class="flex"></span><button class="btn" data-close>Cancel</button><button class="btn btn--primary" data-save>Save</button></div>`,
    { cls: "role-sheet" },
  );
  $("[data-save]", s)!.addEventListener("click", () =>
    attempt(async () => {
      await call("saveRole", { name, text: $<HTMLTextAreaElement>("textarea", s)!.value });
      s.close();
    }),
  );
  $("[data-remove]", s)!.addEventListener("click", () =>
    confirm({
      title: `Delete ${roleName(name)}?`,
      text: "Agents with this role keep working without it.",
      actions: [{ label: "Delete", style: "btn--danger btn--filled", run: async () => {
        await call("removeRole", { name });
        s.close();
      } }, { label: "Cancel" }],
    }),
  );
}
function openPairPeer() {
  const s = sheet(
    `<form class="sheet-body bot-sheet peer-form" data-peer-pair>
      <h2>Pair Computer</h2>
      <p class="lead">Let your agents copy files and run jobs on another Blackseal computer without SSH.</p>
      <label>Tailscale or Wi-Fi Address<span class="field"><input name="addr" placeholder="100.x.x.x or dashpc.ts.net" required></span></label>
      <label>6-Digit Code or Token${secretField("token", "482-917 or bsr_…", "required")}</label>
      <label>Name <small>(optional — filled automatically)</small><span class="field"><input name="name" placeholder="PC"></span></label>
      <span class="bot-note">On the other computer, click Show 6-Digit Code under Share This Computer (or paste a long bsr_ token).</span>
    </form>
    <div class="sheet-foot"><button type="button" class="btn" data-close>Cancel</button><button type="button" class="btn btn--primary" data-submit>Pair</button></div>`,
  );
  wireSecretToggles(s);
  const f = $<HTMLFormElement>("[data-peer-pair]", s)!;
  const go = $<HTMLButtonElement>("[data-submit]", s)!;
  const submit = () => {
    if (!f.reportValidity()) return;
    attempt(async () => {
      const name = $<HTMLInputElement>("input[name='name']", f)!.value.trim();
      const addr = $<HTMLInputElement>("input[name='addr']", f)!.value.trim();
      const token = $<HTMLInputElement>("input[name='token']", f)!.value.trim();
      go.disabled = true;
      try {
        const res = await call<{ peer: { name: string }; info: { os?: string; gpu?: string; tools?: Record<string, string>; execEnabled?: boolean } }>("addPeer", { name, addr, token });
        const tools = Object.keys(res.info?.tools || {});
        const note = [res.info?.os, res.info?.gpu, tools.length ? tools.join(", ") : ""].filter(Boolean).join(" · ");
        s.close();
        toast(`Paired ${res.peer.name}${note ? ` (${note})` : ""}`, { icon: "check" });
        if (!res.info?.execEnabled) toast(`Turn on Allow Remote Jobs on ${res.peer.name} to run jobs there.`);
        show();
      } finally {
        go.disabled = false;
      }
    });
  };
  go.addEventListener("click", submit);
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    submit();
  });
}
export function openRemoteJoin(presetAddr = "") {
  const s = sheet(
    `<form class="sheet-body bot-sheet peer-form" data-remote-connect>
      <h2>View Another Computer</h2>
      <p class="lead">Switch this Blackseal window to your host computer’s team, Docket, and Brain.</p>
      <label>Host Address (Tailscale or Wi-Fi)<span class="field"><input name="addr" value="${esc(presetAddr || form.remoteAddr || "")}" placeholder="100.x.x.x:48195 or mac.ts.net" required></span></label>
      <label>6-Digit Code from Host${secretField("token", "482-917 or bsr_…", "required")}</label>
      <span class="bot-note">On your host computer, turn on Share This Computer and click Show 6-Digit Code…</span>
    </form>
    <div class="sheet-foot"><button type="button" class="btn" data-close>Cancel</button><button type="button" class="btn btn--primary" data-submit>Connect</button></div>`,
  );
  wireSecretToggles(s);
  const f = $<HTMLFormElement>("[data-remote-connect]", s)!;
  const go = $<HTMLButtonElement>("[data-submit]", s)!;
  const submit = () => {
    if (!f.reportValidity()) return;
    attempt(async () => {
      const addr = $<HTMLInputElement>("input[name='addr']", f)!.value.trim();
      const token = $<HTMLInputElement>("input[name='token']", f)!.value.trim();
      go.disabled = true;
      try {
        const res = await call<{ addr?: string }>("remoteConnect", { addr, token });
        form.remoteConnected = true;
        form.remoteAddr = res?.addr || addr;
        s.close();
        show();
        confirm({
          title: "Connected — restart to switch?",
          text: `Blackseal will reconnect to ${addr} using your shared team, Docket, and Brain.`,
          actions: [{ label: "Restart Now", style: "btn--primary", run: () => call("restartApp") }, { label: "Later" }],
        });
      } finally {
        go.disabled = false;
      }
    });
  };
  go.addEventListener("click", submit);
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    submit();
  });
}

function openIsolatedWorker(presetAddr = "") {
  const s = sheet(
    `<form class="sheet-body bot-sheet peer-form" data-isolated-worker>
      <h2>Set Up Isolated Windows Worker</h2>
      <p class="lead">Creates a locked-down background account on this PC that runs compute jobs for your host without accessing your personal files.</p>
      <label>Host Address (Tailscale or Wi-Fi)<span class="field"><input name="addr" value="${esc(presetAddr || form.remoteAddr || "")}" placeholder="100.x.x.x:48195 or mac.ts.net" required></span></label>
      <label>6-Digit Code from Host${secretField("code", "482-917", "required")}</label>
      <span class="bot-note">Click Set Up Worker, then click Yes on the Windows Admin prompt. If anything fails, the setup window stays open and saves a log in your temp folder (blackseal-worker-setup.log).</span>
    </form>
    <div class="sheet-foot"><button type="button" class="btn" data-close>Cancel</button><button type="button" class="btn btn--primary" data-submit>Set Up Worker</button></div>`,
  );
  wireSecretToggles(s);
  const f = $<HTMLFormElement>("[data-isolated-worker]", s)!;
  const go = $<HTMLButtonElement>("[data-submit]", s)!;
  const submit = () => {
    if (!f.reportValidity()) return;
    attempt(async () => {
      const addr = $<HTMLInputElement>("input[name='addr']", f)!.value.trim();
      const code = $<HTMLInputElement>("input[name='code']", f)!.value.trim();
      go.disabled = true;
      try {
        await call("setupIsolatedWorker", { addr, code });
        s.close();
        toast("Approve the Windows prompt to finish isolated worker setup.", { icon: "check", stay: 8000 });
      } finally {
        go.disabled = false;
      }
    });
  };
  go.addEventListener("click", submit);
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    submit();
  });
}
