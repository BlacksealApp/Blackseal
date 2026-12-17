// Agent identity. Each agent has a permanent id (a surrogate key) that everything stored
// points to: mail, chats, plan mode, sessions. Its name is a unique, human label the user
// picks or gets from the pool below; agents address each other by name. Its position in
// the grid is layout only. Roles are optional tags backed by short Brain files.
const crypto = require("node:crypto"),
  fs = require("node:fs"),
  path = require("node:path");

// Stars, moons and probes. Never a provider or model word, so a name says who, not what.
const POOL = [
  "Vega", "Lyra", "Rigel", "Deneb", "Altair", "Sirius", "Orion", "Draco", "Cygnus",
  "Carina", "Mira", "Nova", "Atlas", "Juno", "Io", "Titan", "Rhea", "Phoebe", "Calypso",
  "Pallas", "Ceres", "Vesta", "Electra", "Maia", "Kepler", "Halley", "Cassini", "Voyager",
  "Castor", "Pollux", "Antares", "Spica", "Capella", "Arcturus", "Luna", "Europa",
  "Triton", "Oberon", "Ariel", "Tethys",
];
const RESERVED = /^(user|you|all|everyone|team|blackseal|agent \d+|\d+)$/i;
const MAX_ROLE = 1500; // characters of a role file put in the agent's instructions

const newId = () => "a" + crypto.randomBytes(4).toString("hex");
const key = (s) => String(s || "").trim().toLowerCase();

function taken(state, except) {
  return new Set(
    state.panes.filter((p) => p.id !== except && !p.removed).map((p) => key(p.name)),
  );
}
// A free name from the pool, in a random order so new installs don't all start at Vega.
function suggest(state, except) {
  const used = taken(state, except);
  const free = POOL.filter((n) => !used.has(key(n)));
  if (free.length) return free[crypto.randomInt(free.length)];
  for (let n = 2; ; n++) {
    const name = POOL[0] + " " + n;
    if (!used.has(key(name))) return name;
  }
}
function validName(state, name, except) {
  const n = String(name || "").trim().replace(/\s+/g, " ");
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,23}$/u.test(n))
    throw Error("Use 1–24 letters, numbers, spaces, dots, dashes or apostrophes.");
  if (RESERVED.test(n)) throw Error('"' + n + '" is reserved. Choose another name.');
  if (taken(state, except).has(key(n))) throw Error('Another agent is called "' + n + '".');
  return n;
}
const validRole = (r) => {
  const n = key(r).replace(/\s+/g, "-");
  if (!/^[a-z][a-z0-9-]{0,23}$/.test(n))
    throw Error("Role tags are 1–24 lowercase letters, numbers or dashes.");
  return n;
};

// One pass on launch: ids for every agent, names frozen as they are now (they used to be
// derived from the model), mail pointing at ids, briefs named after agents.
function migrate(state) {
  let changed = false;
  // Deleted agents are compacted while nothing runs, which is always true at launch.
  if (state.panes.some((p) => p.removed)) {
    state.panes = state.panes.filter((p) => !p.removed);
    changed = true;
  }
  // A short-lived build kept closed agents on a shelf; they rejoin the roster.
  if (state.shelf) {
    for (const p of state.shelf) delete p.closedAt;
    state.panes.push(...state.shelf);
    delete state.shelf;
    changed = true;
  }
  // Google retired Gemini CLI for personal accounts; its agents move to Antigravity.
  for (const p of state.panes)
    if (p.provider === "gemini") {
      p.provider = "antigravity";
      p.model = /neon/i.test(p.model || "") ? "gemini-4-neon-high" : "";
      changed = true;
    }
  for (const p of state.panes)
    if (!p.id) {
      p.id = newId();
      changed = true;
    }
  for (const p of state.panes) {
    if (!p.name || taken(state, p.id).has(key(p.name)) || RESERVED.test(p.name.trim())) {
      p.name = suggest(state, p.id);
      changed = true;
    }
    if (!Array.isArray(p.roles)) {
      p.roles = [];
      changed = true;
    }
  }
  const idAt = (i) => (Number.isInteger(i) ? state.panes[i]?.id : undefined);
  for (const m of state.mail || []) {
    if (Number.isInteger(m.to) && !m.toId) {
      m.toId = idAt(m.to);
      m.toName ??= state.panes[m.to]?.name;
      changed = true;
    }
    if (Number.isInteger(m.fromAgent) && !m.fromId) {
      m.fromId = idAt(m.fromAgent);
      changed = true;
    }
  }
  // Last sessions and plan mode were kept by position; key them by id.
  if (state.lastSession && !state.lastSessionById) {
    state.lastSessionById = {};
    for (const [i, v] of Object.entries(state.lastSession))
      if (state.panes[i]) state.lastSessionById[state.panes[i].id] = v;
    delete state.lastSession;
    changed = true;
  }
  for (const v of Object.values(state.sessions || {}))
    if (!v.agentId && Number.isInteger(v.number) && state.panes[v.number - 1]?.name === v.agent) {
      v.agentId = state.panes[v.number - 1].id;
      changed = true;
    }
  // Chat lists were keyed by position; key them by id.
  for (const k of Object.keys(state.threads || {}))
    try {
      const a = JSON.parse(k);
      if (Array.isArray(a) && Number.isInteger(a[0]) && state.panes[a[0]]) {
        state.threads[JSON.stringify([state.panes[a[0]].id, ...a.slice(1)])] = state.threads[k];
        delete state.threads[k];
        changed = true;
      }
    } catch {}
  return changed;
}

// Positions are derived from ids: after a removal, mail follows its agents, and mail for
// a removed agent keeps its name but no longer reaches anyone.
function reindex(state) {
  const at = new Map(
    state.panes.map((p, i) => [p.id, i]).filter(([id], i) => !state.panes[i].removed),
  );
  for (const m of state.mail) {
    if (m.toId) m.to = at.has(m.toId) ? at.get(m.toId) : "removed";
    if (m.fromId) m.fromAgent = at.has(m.fromId) ? at.get(m.fromId) : null;
  }
}

// Who `to` means: a name, a role tag, or a grid number. Role tags pick the first of their
// agents that is between turns, so work spreads across agents with the same role.
function resolve(state, jobs, to, sender) {
  const t = key(to);
  const others = state.panes
    .map((p, i) => ({ p, i }))
    .filter(({ p, i }) => i !== sender && !p.removed);
  const byName = others.find(({ p }) => key(p.name) === t);
  if (byName) return byName.i;
  const role = others.filter(({ p }) => p.roles?.includes(t));
  if (role.length) return (role.find(({ i }) => !jobs.has(i)) || role[0]).i;
  if (/^\d+$/.test(t) && others.some(({ i }) => i === Number(t) - 1)) return Number(t) - 1;
  const names = others.map(({ p }) => p.name + (p.roles?.length ? " (" + p.roles.join(", ") + ")" : ""));
  throw Error(
    "No other agent is called or tagged \"" + to + "\". Agents: " + (names.join(", ") || "none") + ".",
  );
}

// Role files live in the Brain at Roles/<tag>.md. Only the agent's own roles are read, and
// only their first 1,500 characters, so a role costs a few hundred tokens, once per chat.
const rolePath = (brain, r) => path.join(brain, "Roles", r + ".md");
function roles(brain) {
  try {
    return fs
      .readdirSync(path.join(brain, "Roles"))
      .filter((f) => /^[a-z][a-z0-9-]{0,23}\.md$/.test(f))
      .map((f) => f.slice(0, -3))
      .sort();
  } catch {
    return [];
  }
}
function instructions(state, p) {
  const lines = [
    "You are " + p.name + ", an agent in Blackseal. Address teammates by name (team list).",
    "You only run when a message arrives. Nothing wakes you on its own: background sleeps and timers stop when your turn ends. To come back to something later, use team remind; to wait on a teammate, end your turn and their reply wakes you. Never promise to check back unless you set a reminder.",
  ];
  for (const r of p.roles || []) {
    let text = "";
    try {
      text = fs.readFileSync(rolePath(state.brainRoot, r), "utf8").replace(/^#.*\n+/, "").trim();
    } catch {
      continue;
    }
    if (text.length > MAX_ROLE) text = text.slice(0, MAX_ROLE).replace(/\s+\S*$/, "") + " …";
    lines.push("Role " + r + ": " + text);
  }
  return lines.join("\n\n");
}
const SEED = {
  reviewer:
    "# reviewer\n\nReview changes others send you. Report real bugs first, with file:line and a concrete failing case; then risky gaps. Skip style nits unless asked. Don't edit their files; reply with findings.\n",
  frontend:
    "# frontend\n\nYou own UI work: layout, styling, interaction. Check visual changes at 2× before reporting them done, and send screenshots or files with blackseal.deliver.\n",
  backend:
    "# backend\n\nYou own server, data and build work. Keep changes small and tested; state what you ran. Ask the frontend agent before changing an interface it uses.\n",
  planner:
    "# planner\n\nTurn requests into short plans: goal, steps, owner per step, risks. Delegate steps by role or name. Don't write the code yourself unless asked.\n",
};
function seedRoles(brain) {
  fs.mkdirSync(path.join(brain, "Roles"), { recursive: true, mode: 0o700 });
  for (const [r, text] of Object.entries(SEED))
    try {
      fs.writeFileSync(rolePath(brain, r), text, { flag: "wx", mode: 0o600 });
    } catch {}
}
function createRole(brain, r) {
  r = validRole(r);
  fs.mkdirSync(path.join(brain, "Roles"), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(
      rolePath(brain, r),
      "# " + r + "\n\nWhat an agent with this tag does, in a few lines. Agents read up to 1,500 characters.\n",
      { flag: "wx", mode: 0o600 },
    );
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  return r;
}

// Briefs are named after their agent and follow renames.
const briefPath = (brain, name) =>
  path.join(brain, "Briefs", String(name).replace(/[\\/:]/g, "-") + ".md");
function moveBrief(brain, from, to) {
  try {
    if (fs.existsSync(briefPath(brain, from)) && !fs.existsSync(briefPath(brain, to)))
      fs.renameSync(briefPath(brain, from), briefPath(brain, to));
  } catch {}
}
// Old installs kept briefs as Briefs/Agent N.md; rename them once, after their agent.
function migrateBriefs(state) {
  state.panes.forEach((p, i) => moveBrief(state.brainRoot, "Agent " + (i + 1), p.name));
  for (const f of ["CLAUDE.md", "AGENTS.md", "Welcome.md"]) {
    const file = path.join(state.brainRoot, f);
    try {
      const text = fs.readFileSync(file, "utf8");
      const next = text
        .replace(/Briefs\/Agent (1–4|N)\.md/g, "Briefs/<agent name>.md")
        .replace(/\[\[Briefs\/Agent \d\]\](?: · )?/g, "")
        .replace(/your own Briefs\/<agent name>\.md/g, "your own brief (Briefs/<your name>.md)");
      if (next !== text) fs.writeFileSync(file, next);
    } catch {}
  }
}

function seedBriefs(state) {
  for (const p of state.panes)
    try {
      fs.mkdirSync(path.join(state.brainRoot, "Briefs"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        briefPath(state.brainRoot, p.name),
        `# Fresh-chat brief: ${p.name}\n\nType: fresh-chat brief\n\n## Goal\n\n## Decisions\n\n## Files and commands\n\n## Next step\n\nKeep this brief under 3,400 characters. Reusable knowledge belongs in Notes/. Omit secrets and full transcripts.\n`,
        { flag: "wx", mode: 0o600 },
      );
    } catch {}
}

module.exports = {
  POOL,
  newId,
  suggest,
  validName,
  validRole,
  migrate,
  reindex,
  resolve,
  roles,
  instructions,
  seedRoles,
  createRole,
  rolePath,
  briefPath,
  moveBrief,
  migrateBriefs,
  seedBriefs,
};
