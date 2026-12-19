const path = require("node:path");
const { run } = require("./chat.cjs"),
  { tier } = require("./team.cjs"),
  { folder } = require("./workspace.cjs");

const SKILLS = {
  planner: /\b(plan|roadmap|architect\w*|coordinate|break (it |this )?down|scope|prioriti[sz]e|strategy)\b/i,
  engineer: /\b(fix|bug|build|implement|code|refactor|crash\w*|patch|feature|wire up|migrate)\b/i,
  frontend: /\b(ui|css|layout|design|page|button|animation|style|screen)\b/i,
  backend: /\b(server|api|database|data|build|backend|daemon|endpoint|query)\b/i,
  reviewer: /\b(review|audit|security|approve|diff|double.?check|look over)\b/i,
  tester: /\b(test|tests|smoke|verify|reproduce|qa|regression)\b/i,
  writer: /\b(write|docs?|readme|release notes?|changelog|copy|draft|rewrite)\b/i,
  researcher: /\b(research|look up|compare|sources?|investigate|find out|summari[sz]e)\b/i,
};
SKILLS.lead = SKILLS.planner;
const LEADS = ["lead", "planner"];
const ROUTER_TIMEOUT_MS = 20000;
const escaped = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const label = (role) => role.charAt(0).toUpperCase() + role.slice(1).replace(/-/g, " ");

function rank({ text, candidates }) {
  return candidates
    .map((c) => {
      const role = (c.roles || []).find((r) =>
        SKILLS[r] ? SKILLS[r].test(text) : new RegExp("\\b" + escaped(r) + "\\b", "i").test(text),
      );
      return { ...c, role, fit: role ? 1 : 0, lead: (c.roles || []).some((r) => LEADS.includes(r)) };
    })
    .sort(
      (a, b) => b.fit - a.fit || a.busy - b.busy || a.tier - b.tier || b.near - a.near || a.order - b.order,
    );
}
function choose({ text, candidates }) {
  if (!candidates.length) return null;
  const named = candidates.find((c) =>
    new RegExp("(^|\\s)@?" + escaped(c.name) + "\\s*[,:]", "i").test(text.slice(0, 60)),
  );
  if (named) return { id: named.id, why: "You named " + named.name, sure: true };
  const ranked = rank({ text, candidates }),
    open = ranked.filter((c) => !c.full),
    wanted = ranked[0];
  const availability = (c) => (c.busy ? "busy, takes it next" : "free now");
  const fit = open.find((c) => c.fit);
  if (fit) {
    const skipped = wanted.full && wanted.fit ? wanted.name + " is at its limit" : "";
    return {
      id: fit.id,
      why: [skipped, label(fit.role) + " work", availability(fit)].filter(Boolean).join(" · "),
      sure: true,
    };
  }
  const field = open.length ? open : ranked,
    lead = field.find((c) => c.lead);
  if (lead) return { id: lead.id, why: "The lead can plan it · " + availability(lead), sure: false };
  const best = [...field].sort(
    (a, b) => a.busy - b.busy || b.near - a.near || b.tier - a.tier || a.order - b.order,
  )[0];
  return { id: best.id, why: "Strongest available · " + availability(best), sure: false };
}

function parseReply(reply, count) {
  const m = /^\s*(\d{1,2})\b\s*[-:.·]?\s*([^\n]*)/.exec(reply || "");
  const n = m ? Number(m[1]) - 1 : -1;
  return m && n >= 0 && n < count ? { index: n, why: m[2].trim().slice(0, 120) } : null;
}
function askRouter({ exe, env, cwd, text, candidates, spawn }) {
  const roster = candidates
    .map(
      (c, n) =>
        n +
        1 +
        ". " +
        [c.name, (c.roles || []).join(", ") || "no role", c.model || c.provider, "tier " + c.tier, "folder " + c.folder, c.busy ? "busy" : "idle"].join(" · "),
    )
    .join("\n");
  return new Promise((resolve) => {
    let out = "";
    const child = run(
      {
        exe,
        provider: "claude",
        args: [
          "--tools",
          "",
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
          "--no-session-persistence",
          "--model",
          "haiku",
        ],
        cwd,
        env,
        text:
          "Pick the best agent for this task. Prefer an idle agent, the smallest tier that can do it well, and one already in the right folder. Reply with one line: the agent number, a space, then a reason under 12 words.\n\nAgents:\n" +
          roster +
          "\n\nTask:\n" +
          text.slice(0, 4000),
        notify(kind, value) {
          if (kind === "reply") out = value;
        },
        finish() {
          clearTimeout(timer);
          resolve(parseReply(out, candidates.length));
        },
      },
      spawn,
    );
    const timer = setTimeout(() => child.kill(), ROUTER_TIMEOUT_MS);
  });
}

function candidatesFor(desk) {
  const { state, jobs } = desk;
  const here = state.focusProject ? state.cwd : state.brainRoot;
  return state.panes
    .filter((p) => desk.launch.chatty(p))
    .map((p, order) => {
      const where = folder(state, p).path;
      return {
        id: p.id,
        name: p.name,
        roles: p.roles || [],
        provider: p.provider,
        model: p.model,
        tier: tier(p),
        folder: path.basename(where),
        near: where === here ? 1 : 0,
        busy: jobs.has(p.id) ? 1 : 0,
        full: desk.usage.planUsed(p) >= 100 || desk.usage.overBudget(p),
        order,
      };
    });
}
async function pick(desk, text) {
  const candidates = candidatesFor(desk);
  if (!candidates.length) throw Error("Add a Claude, Codex or Gemini agent first.");
  const quick = choose({ text, candidates });
  const exe = desk.env.binary("claude");
  if (quick.sure || candidates.length === 1 || !exe || desk.usage.claudeFull()) return quick;
  const open = candidates.filter((c) => !c.full);
  const field = open.length ? open : candidates;
  const answer = await askRouter({
    exe,
    env: desk.env.agent(),
    cwd: desk.advisorFolder,
    text,
    candidates: field,
    spawn: require("node:child_process").spawn,
  }).catch(() => null);
  return answer ? { id: field[answer.index].id, why: answer.why || quick.why } : quick;
}

module.exports = { pick, choose, parseReply };
