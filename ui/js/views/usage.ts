import { estimate, estimatedPrice, modelCosts, type Costs } from "../estimates.js";
import type { ResetWindow } from "../format.js";
import { taskUsage } from "../task-usage.js";
import { DEVICE } from "../system.js";
import { esc, icon, shimmer } from "../dom.js";
import { act, draw, page, seg } from "../app.js";
import { avatar } from "../avatar.js";
import { compact, count, dots, money, resetLabel } from "../format.js";
import { PROVIDERS, agents, call, desk, on, ui, type Kind } from "../store.js";
import { modelSummary } from "../models.js";
import { toolbarFor } from "./toolbar.js";

interface Trend {
  start: number;
  days: number;
  costs?: Costs;
  hours: Record<string, number[]>;
  claudeUsage?: Record<string, number[]>;
  reread?: Record<string, number[]>;
}
interface Credit {
  summary?: { cap?: number; remaining: number; spent: number; [key: string]: unknown } | null;
  error?: string;
}
interface LimitWindow extends ResetWindow {
  used_percent: number;
  window_minutes: number;
}
interface Bar {
  title: string;
  values: Record<string, number>;
}

const PLANS: Kind[] = ["claude", "codex", "gemini"];
const providers = (): Kind[] => trend?.hours.openrouter ? [...PLANS, "openrouter"] : PLANS;
const DAY_MS = 86400000;
const RANGES: Record<string, [string, number]> = { today: ["Today", 1], week: ["Last 7 Days", 7], month: ["Last 28 Days", 28] };
const WAKES: Record<string, string> = { task: "Tasks", result: "Results", message: "Messages", answer: "Your answers", continue: "Continued turns", remind: "Reminders", handoff: "Handoffs", wrapup: "Handoff requests" };
let trend: Trend | null = null,
  credit: Credit | null = null,
  asked = 0;

async function refresh(force?: boolean) {
  if (!force && Date.now() - asked < 60000) return;
  asked = Date.now();
  const [t, c] = await Promise.all([call<Trend>("usage"), call<Credit>("openrouter", { force: false }).catch(() => null)]);
  trend = t;
  credit = c;
  if (ui.page === "usage") draw();
}
const hourLabel = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: "numeric" });
const dayLabel = (at: number, options: Intl.DateTimeFormatOptions) => new Date(at).toLocaleDateString(undefined, options);
function slots(range: string) {
  const total = trend!.days * 24,
    { hours, start } = trend!;
  const sum = (kind: string, from: number, to: number) => hours[kind]!.slice(Math.max(0, from), to).reduce((a, b) => a + b, 0);
  const bar = (title: string, from: number, to: number) => ({ title, values: Object.fromEntries(providers().map((k) => [k, sum(k, from, to)])) });
  if (range === "today") {
    const day = Array.from({ length: 24 }, (_, h) => bar(hourLabel(h), total - 24 + h, total - 23 + h));
    return { bars: day, axis: [0, 6, 12, 18, 23].map((h) => hourLabel(h)) };
  }
  const days = RANGES[range]![1],
    per = range === "week" ? 2 : 1,
    size = 24 / per,
    first = total - days * 24;
  const bars = Array.from({ length: days * per }, (_, i) => {
    const day = trend!.days - days + Math.floor(i / per),
      name = dayLabel(start + day * DAY_MS + DAY_MS / 2, { weekday: "short", month: "short", day: "numeric" });
    return bar(per === 2 ? name + (i % 2 ? ", afternoon" : ", morning") : name, first + i * size, first + (i + 1) * size);
  });
  const marks = range === "week" ? Array.from({ length: 7 }, (_, d) => d) : [0, 7, 14, 21, 27];
  const axis = marks.map((d) => dayLabel(start + (trend!.days - days + d) * DAY_MS + DAY_MS / 2, range === "week" ? { weekday: "short" } : { month: "short", day: "numeric" }));
  return { bars, axis };
}
const sumOf = (values: Record<string, number>, only?: string | null) => providers().reduce((n, k) => n + (only && only !== k ? 0 : values[k]!), 0);
function compare(range: string, only: string | null) {
  const n = RANGES[range]![1] * 24,
    total = trend!.days * 24;
  const span = (from: number, to: number) => providers().reduce((a, k) => a + (only && only !== k ? 0 : trend!.hours[k]!.slice(Math.max(0, from), to).reduce((x, y) => x + y, 0)), 0);
  if (range === "month") return count(trend!.days, "day") + " on this " + DEVICE;
  const now = range === "today" ? new Date().getHours() + 1 : n,
    current = span(total - n, total - n + now),
    before = span(total - 2 * n, total - 2 * n + now);
  if (!before) return range === "today" ? "Nothing by this time yesterday" : "Nothing in the week before";
  const change = Math.round((current / before - 1) * 100);
  const against = range === "today" ? "by this time yesterday" : "the week before";
  if (!change) return "Same as " + against;
  return `${icon(change > 0 ? "arrow-up-right" : "arrow-down-right")}<span>${Math.abs(change)}% ${change > 0 ? "more" : "less"} than ${against}</span>`;
}
function claudeBreakdown(range: string, only: string | null) {
  if (!trend!.claudeUsage || (only && only !== "claude")) return "";
  const hours = RANGES[range]![1] * 24;
  const total = (key: string) => trend!.claudeUsage![key]!.slice(-hours).reduce((sum, value) => sum + value, 0);
  const parts: [string, string][] = [["input", "input"], ["writes", "cache writes"], ["reads", "cache reads"], ["output", "output"]];
  if (!parts.some(([key]) => total(key))) return "";
  return `<div class="u-claude-usage">${dots("Claude", ...parts.map(([key, label]) => compact(total(key)) + " " + label))}</div>`;
}
function split(range: string, only: string | null, total: number) {
  if (!trend!.reread || !total) return "";
  const from = trend!.days * 24 - RANGES[range]![1] * 24;
  const again = providers().reduce((n, k) => n + (only && only !== k ? 0 : (trend!.reread![k] ?? []).slice(from).reduce((a, b) => a + b, 0)), 0);
  return `<p class="u-split"><b>${compact(Math.max(0, total - again))}</b> new · <b>${compact(again)}</b> reread from cache (approximate where separate cache counters are absent). Each request resends the conversation so far, so this grows faster than what you type. Includes local provider transcripts on this ${DEVICE}.</p>`;
}
function costSummary(range: string, only: string | null) {
  const { days, costs } = trend!;
  if (!costs) return "";
  const selected = providers().filter(k => !only || only === k);
  const amounts = estimate(days, RANGES[range]![1], ...selected.map(k => costs.providers[k]));
  if (!amounts.tokens) return "";
  const models = modelCosts(costs, days, RANGES[range]![1], selected);
  const rows = models.map(row => `<tr><td>${esc(row.model)} · ${PROVIDERS[row.provider as Kind].name}</td><td>${compact(row.tokens)}</td><td>${esc(estimatedPrice(row))}</td></tr>`).join("");
  const parts = [["Input", amounts.input], ["Cache reads", amounts.reads], ["Cache writes", amounts.writes], ["Output", amounts.output]] as const;
  const drivers = parts.filter(([, usd]) => usd).map(([label, usd]) => label + " " + money(usd));
  const notes = ["Standard API rates in USD · Jan 1, 2027. Your bill may differ. Agent costs cover linked logs only."];
  if (amounts.missing) notes.push(count(amounts.missing, "unpriced request") + " excluded.");
  if (amounts.inferred) notes.push("Includes saved chat models or OpenRouter average prices.");
  return `<details class="u-estimate"><summary>Est. API ${only ? "cost" : "total"} ${esc(estimatedPrice(amounts))}</summary>
    ${rows ? `<table class="u-bg-table"><thead><tr><th>Model · source</th><th>Tokens</th><th>Est. cost</th></tr></thead><tbody>${rows}</tbody></table>` : ""}
    <p>${esc(drivers.join(" · "))}</p><p>${esc(notes.join(" "))}</p></details>`;
}
function chart() {
  const { range, provider: only } = ui.usage,
    { bars, axis } = slots(range),
    most = Math.max(1, ...bars.map((b) => sumOf(b.values))),
    total = bars.reduce((n, b) => n + sumOf(b.values, only), 0);
  const bar = (b: Bar) => {
    const all = sumOf(b.values);
    const tip = all ? dots(b.title, compact(all) + " tokens", ...providers().filter((k) => b.values[k]).map((k) => PROVIDERS[k].name + " " + compact(b.values[k]!))) : "";
    return `<div class="hb${all ? "" : " hb--empty"}"${tip ? ` data-bar-tip="${esc(tip)}"` : ""}>${providers().map((k) => (b.values[k] ? `<i class="${only ? (only === k ? "hot" : "dim") : ""}" style="height:${((b.values[k] / most) * 100).toFixed(2)}%;background:${PROVIDERS[k].color}"></i>` : "")).join("")}</div>`;
  };
  const whole = Math.max(1, bars.reduce((n, b) => n + sumOf(b.values), 0));
  const legend = providers().map((k) => {
    const v = bars.reduce((n, b) => n + b.values[k]!, 0);
    return `<button type="button" class="u-leg-btn${only === k ? " active" : only ? " dim" : ""}" data-act="usageOnly" data-v="${k}" style="--pc:${PROVIDERS[k].color}" aria-pressed="${only === k}"><i style="background:${PROVIDERS[k].color}"></i><span>${PROVIDERS[k].name}</span><b>${Math.round((v / whole) * 100)}%</b><small>${compact(v)}</small></button>`;
  }).join("");
  const pairs = range === "week" ? Array.from({ length: 7 }, (_, d) => `<div class="hb-pair">${bar(bars[d * 2]!)}${bar(bars[d * 2 + 1]!)}</div>`).join("") : bars.map(bar).join("");
  return `<div class="u-hero-v2 card"><div class="u-hero-top"><div class="u-big"><span class="u-label">${RANGES[range]![0]}</span><b>${compact(total)}</b><span class="u-unit">Recorded tokens processed</span><span class="u-delta">${compare(range, only)}</span></div>${split(range, only, total)}</div>
    <div class="u-chart" role="img" aria-label="${RANGES[range]![0]}: ${compact(total)} tokens"><div class="u-hbars-wrap"><span class="u-crosshair"></span><span class="u-tip"></span><div class="hbars hbars--${range}">${pairs}</div></div><div class="haxis haxis--${range}">${axis.map((x) => `<span>${esc(x)}</span>`).join("")}</div></div><div class="legend">${legend}</div>${costSummary(range, only)}${claudeBreakdown(range, only)}</div>`;
}
document.addEventListener("pointerover", e => {
  const bar = (e.target as Element).closest?.<HTMLElement>("[data-bar-tip]");
  if (!bar) return;
  const wrap = bar.closest(".u-hbars-wrap")!, cross = wrap.querySelector<HTMLElement>(".u-crosshair")!, tip = wrap.querySelector<HTMLElement>(".u-tip")!;
  const r = bar.getBoundingClientRect(), center = r.left + r.width / 2 - wrap.getBoundingClientRect().left;
  tip.textContent = bar.dataset.barTip!;
  tip.style.left = Math.max(0, Math.min(wrap.clientWidth - tip.offsetWidth, center - tip.offsetWidth / 2)) + "px";
  cross.style.left = center + "px";
  cross.classList.add("on");
  tip.classList.add("on");
});
document.addEventListener("pointerout", e => {
  const bar = (e.target as Element).closest?.<HTMLElement>("[data-bar-tip]");
  if (!bar || bar.contains(e.relatedTarget as Node | null)) return;
  for (const el of bar.closest(".u-hbars-wrap")!.querySelectorAll(".on")) el.classList.remove("on");
});
const meter = (label: string, w: LimitWindow | undefined, color: string, kind: string) => {
  if (!w) return "";
  const left = Math.round(Math.min(100, Math.max(0, 100 - w.used_percent)) * 10) / 10;
  return `<div class="ua-meter"><div class="ua-m-row"><span class="ua-m-lbl">${label}</span><span class="ua-m-val"><b>${left}%</b> left${w.resets_at || kind === "claude" ? " · " + esc(resetLabel(w)) : ""}</span></div><div class="bar bar--slim" role="progressbar" aria-valuenow="${left}" aria-valuemin="0" aria-valuemax="100" aria-label="${label} limit left"><i style="width:${left}%;--c:${left <= 10 ? "var(--warn)" : color}"></i></div></div>`;
};
function accountCard(kind: Kind, body: string, badge: string) {
  const { name, icon: art, color } = PROVIDERS[kind];
  const filter = providers().includes(kind), selected = ui.usage.provider === kind;
  return `<div class="card u-acc${filter ? " u-acc--btn" : ""}${selected ? " active" : ui.usage.provider ? " dim" : ""}" style="--pc:${color}">
    ${filter ? `<button type="button" class="ua-filter" data-act="usageOnly" data-v="${kind}" aria-pressed="${selected}" aria-label="Filter by ${name}"></button>` : ""}
    <div class="ua-top"><span class="sq-icon" style="--c:${color}">${icon(art)}</span><b>${name}</b>${badge}</div>${body}</div>`;
}
function hasWindows(kind: Kind) {
  const limits = desk.usage?.[kind as "claude"]?.limits as { primary?: LimitWindow; secondary?: LimitWindow } | undefined;
  return !!(limits?.primary || limits?.secondary);
}
function quietAccount(kind: Kind) {
  const { name, icon: art, color } = PROVIDERS[kind];
  const filter = providers().includes(kind), selected = ui.usage.provider === kind;
  return `<button type="button" class="u-acc-quiet${selected ? " active" : ui.usage.provider ? " dim" : ""}" style="--pc:${color}"${filter ? ` data-act="usageOnly" data-v="${kind}" aria-pressed="${selected}"` : " disabled"}><span class="sq-icon" style="--c:${color}">${icon(art)}</span><b>${name}</b><span>Limits show after first message</span></button>`;
}
function account(kind: Kind) {
  const { color } = PROVIDERS[kind],
    limits = desk.usage?.[kind as "claude"]?.limits as { primary?: LimitWindow; secondary?: LimitWindow } | undefined,
    windows = [limits?.primary, limits?.secondary].filter(Boolean) as LimitWindow[];
  const body = `<div class="ua-meters">${windows.map((w) => meter(w.window_minutes <= 300 ? "5-hour" : "Weekly", w, color, kind)).join("")}</div>`;
  const badge = windows.some(w => w.used_percent >= 100) ? '<span class="ua-limit-pill">At limit</span>' : '<span class="ua-sub-pill">Quota API</span>';
  return accountCard(kind, body, badge);
}
function openrouter() {
  const { color } = PROVIDERS.openrouter,
    s = credit?.summary;
  if (!desk.settings.keys?.openrouter && !(trend?.hours.openrouter && s)) return "";
  const left = s?.cap ? Math.max(0, Math.min(100, (s.remaining / s.cap) * 100)) : 0;
  const body = credit?.error
    ? `<p class="ua-none">${esc(credit.error)}</p>`
    : s
      ? `<div class="ua-meters"><div class="ua-or-bal"><b>${money(s.cap ? Math.max(0, s.remaining) : s.spent)}</b><span>${s.cap ? "left of " + money(s.cap) : "spent this month"}</span></div>${s.cap ? `<div class="ua-meter"><div class="ua-m-row"><span class="ua-m-lbl">${esc(s.label)}</span><span class="ua-m-val"><b>${Math.round(left)}%</b> left</span></div><div class="bar bar--slim" role="progressbar" aria-label="OpenRouter budget left" aria-valuenow="${Math.round(left)}" aria-valuemin="0" aria-valuemax="100"><i style="width:${left}%;--c:${left <= 10 ? "var(--warn)" : color}"></i></div></div>` : ""}</div>`
      : `<p class="ua-none">Checking…</p>`;
  const badge = s?.source === "credits" ? '<span class="ua-sub-pill">Credit</span>' : s ? '<span class="ua-sub-pill">Quota API</span>' : "";
  return accountCard("openrouter", body, badge);
}
const dayKey = (at: number) => {
  const d = new Date(at);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
};
function team() {
  const days = new Set(Array.from({ length: RANGES[ui.usage.range]![1] }, (_, i) => dayKey(Date.now() - i * DAY_MS)));
  const spent = new Map<string, { total: number; calls: number }>();
  for (const [day, list] of Object.entries(desk.spend || {}))
    if (days.has(day))
      for (const [id, v] of Object.entries(list)) {
        const s = spent.get(id) || { total: 0, calls: 0 };
        spent.set(id, { total: s.total + (v.total ?? v.fresh), calls: s.calls + v.calls });
      }
  const rows = agents().map((a) => {
    const linked = trend?.costs && estimate(trend.days, RANGES[ui.usage.range]![1], trend.costs.agents[a.id]);
    const saved = spent.get(a.id);
    const s = linked?.tokens ? { total: linked.tokens, calls: linked.priced + linked.missing } : saved || { total: 0, calls: 0 };
    const price = linked?.tokens ? " · " + (linked.priced ? "est. " : "") + estimatedPrice(linked) : "";
    return { a, s, price };
  }).sort((x, y) => y.s.total - x.s.total);
  if (!rows.length) return "";
  const row = ({ a, s, price }: (typeof rows)[number]) => `<button class="li link with-icon u-agent-row${ui.usage.provider && ui.usage.provider !== a.kind ? " u-agent-dim" : ""}" data-key="${a.id}" data-agent="${a.id}">${avatar(a, "avatar--sm", { still: true })}<span class="label"><b>${esc(a.name)}</b><small class="u-agent-sub">${esc(dots(a.role, modelSummary(a)))}</small></span><span class="value u-agent-val"><b class="u-agent-tok">${compact(s.total)} tokens</b><small class="u-agent-turns">${s.calls ? count(s.calls, "request") : "Not used"}${esc(price)}</small></span></button>`;
  return `<h2 class="list-h">Agents</h2><div class="list u-agents">${rows.map(row).join("")}${elsewhere(rows.reduce((n, { s }) => n + s.total, 0))}</div>`;
}
function elsewhere(counted: number) {
  if (!trend) return "";
  const all = slots(ui.usage.range).bars.reduce((n, b) => n + sumOf(b.values), 0),
    rest = all - counted;
  if (rest < Math.max(1000, all * 0.01)) return "";
  return `<div class="li with-icon u-agent-row" data-key="elsewhere"><span class="sq-icon" style="--c:var(--gray)">${icon("monitor")}</span><span class="label"><b>Everything else</b><small class="u-agent-sub">Terminals, apps outside Blackseal, deleted agents and work before this update</small></span><span class="value u-agent-val"><b class="u-agent-tok">${compact(rest)} tokens</b></span></div>`;
}
function background() {
  const week = (desk.wakeLog || []).filter((w) => w.at > Date.now() - 7 * DAY_MS);
  if (!week.length) return "";
  const kinds = new Map();
  for (const w of week) {
    const k = kinds.get(w.kind) || { turns: 0, fresh: 0, most: 0 };
    kinds.set(w.kind, { turns: k.turns + 1, fresh: k.fresh + w.fresh, most: Math.max(k.most, w.fresh) });
  }
  const rows = [...kinds].sort((a, b) => b[1].fresh - a[1].fresh).map(([kind, k]) => `<tr><td><b>${WAKES[kind] || esc(kind)}</b></td><td>${k.turns}</td><td>${compact(k.fresh / k.turns)}</td><td>${compact(k.most)}</td></tr>`);
  return `<details class="card u-bg-details"><summary><span>Background work this week</span><span class="u-bg-sum">${count(week.length, "turn")} · ${compact(week.reduce((n, w) => n + w.fresh, 0))} tokens</span></summary><table class="u-bg-table"><thead><tr><th>Started by</th><th>Turns</th><th>Average</th><th>Largest</th></tr></thead><tbody>${rows.join("")}</tbody></table></details>`;
}
page("usage", {
  html: () => {
    const live = PLANS.filter(hasWindows),
      quiet = PLANS.filter((k) => !hasWindows(k)),
      liveCards = live.map(account).join("") + openrouter(),
      quietList = quiet.length ? `<div class="u-acc-quiet-list">${quiet.map(quietAccount).join("")}</div>` : "";
    return `<div class="narrow usage">${trend ? chart() : `<div class="u-hero-v2 card u-loading">${shimmer(`Reading usage on this ${DEVICE}…`)}</div>`}
    <h2 class="list-h">Accounts</h2>${liveCards ? `<div class="u-accounts-v2">${liveCards}</div>` : ""}${quietList}${team()}${taskUsage()}${background()}</div>`;
  },
  enter: () => refresh(true),
});
on("finished", () => ui.page === "usage" && refresh());
toolbarFor("usage", () => seg("usage", "usageRange", [["today", "Today"], ["week", "Week"], ["month", "Month"]], ui.usage.range, "seg--glass glass", "Period"));
act({
  usageRange: (t) => {
    ui.usage.range = t.dataset.v!;
    draw();
  },
  usageOnly: (t) => {
    ui.usage.provider = ui.usage.provider === t.dataset.v ? null : t.dataset.v!;
    draw();
  },
});
