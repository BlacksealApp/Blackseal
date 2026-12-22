const crypto = require("node:crypto"),
  fs = require("node:fs"),
  path = require("node:path");
const { computerNote } = require("./platform.cjs");
const POOL = [
  "Vega", "Lyra", "Rigel", "Deneb", "Altair", "Sirius", "Orion", "Draco", "Cygnus",
  "Carina", "Mira", "Nova", "Atlas", "Juno", "Io", "Titan", "Rhea", "Phoebe", "Calypso",
  "Pallas", "Ceres", "Vesta", "Electra", "Maia", "Kepler", "Halley", "Cassini", "Voyager",
  "Castor", "Pollux", "Antares", "Spica", "Capella", "Arcturus", "Luna", "Europa",
  "Triton", "Oberon", "Ariel", "Tethys",
];
const RESERVED = /^(user|you|all|everyone|team|blackseal|agent \d+|\d+)$/i;
const MAX_ROLE_CHARS = 1500;

const newId = () => "a" + crypto.randomBytes(4).toString("hex");
const key = (s) => String(s || "").trim().toLowerCase();

function taken(state, except) {
  return new Set(
    state.panes.filter((p) => p.id !== except && !p.removed).map((p) => key(p.name)),
  );
}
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

function adoptShelf(state) {
  if (!state.shelf) return;
  for (const p of state.shelf) delete p.closedAt;
  state.panes.push(...state.shelf);
  delete state.shelf;
}
function moveGeminiCli(state) {
  for (const p of state.panes)
    if (p.provider === "gemini") {
      p.provider = "antigravity";
      p.model = /neon/i.test(p.model || "") ? "gemini-4-neon-high" : "";
    }
}
function completeAgents(state) {
  for (const p of state.panes) p.id ||= newId();
  for (const p of state.panes) {
    if (!p.name || taken(state, p.id).has(key(p.name)) || RESERVED.test(p.name.trim()))
      p.name = suggest(state, p.id);
    if (!Array.isArray(p.roles)) p.roles = [];
    if (!Array.isArray(p.enabled)) p.enabled = [];
    p.cwd ??= "";
    p.model ??= "";
  }
}
function pointMailAtIds(state) {
  const idAt = (i) => (Number.isInteger(i) ? state.panes[i]?.id : undefined);
  for (const m of state.mail || []) {
    if (!m.toId && idAt(m.to)) m.toId = idAt(m.to);
    if (!m.fromId && idAt(m.fromAgent)) m.fromId = idAt(m.fromAgent);
    if (m.toId && !m.toName) m.toName = find(state, m.toId)?.name;
    delete m.to;
    delete m.fromAgent;
  }
}
function pointSessionsAtIds(state) {
  state.lastSessionById ??= {};
  for (const [i, v] of Object.entries(state.lastSession || {}))
    if (state.panes[i]) state.lastSessionById[state.panes[i].id] ??= v;
  delete state.lastSession;
  for (const v of Object.values(state.sessions || {}))
    if (!v.agentId && Number.isInteger(v.number) && state.panes[v.number - 1]?.name === v.agent)
      v.agentId = state.panes[v.number - 1].id;
}
function pointThreadsAtIds(state) {
  for (const k of Object.keys(state.threads || {}))
    try {
      const a = JSON.parse(k);
      if (!Array.isArray(a) || !Number.isInteger(a[0]) || !state.panes[a[0]]) continue;
      state.threads[JSON.stringify([state.panes[a[0]].id, ...a.slice(1)])] = state.threads[k];
      delete state.threads[k];
    } catch {}
}
function migrate(state) {
  adoptShelf(state);
  moveGeminiCli(state);
  completeAgents(state);
  pointMailAtIds(state);
  pointSessionsAtIds(state);
  pointThreadsAtIds(state);
  state.panes = state.panes.filter((p) => !p.removed);
}

const find = (state, id) => state.panes.find((p) => p.id === id);

function resolve(state, jobs, to, senderId, inline = false) {
  const t = key(to);
  const others = state.panes.filter((p) => p.id !== senderId);
  const named = others.find((p) => key(p.name) === t);
  if (named) return named.id;
  const tagged = others.filter((p) => p.roles?.includes(t));
  if (tagged.length) return (tagged.find((p) => !jobs.has(p.id)) || tagged[0]).id;
  if (inline && /^(haiku|sonnet|opus)$/.test(t)) {
    const matching = others.filter(p => p.provider === "claude" && !p.endpoint &&
      String(p.model || "").toLowerCase().split(/[^a-z]+/).includes(t));
    if (matching.length === 1) return matching[0].id;
    if (matching.length > 1) throw Error("Choose a teammate by name: " + matching.map(p => p.name).join(", "));
  }
  const names = others.map((p) => p.name + (p.roles?.length ? " (" + p.roles.join(", ") + ")" : ""));
  throw Error(
    'No other agent is called or tagged "' + to + '". Agents: ' + (names.join(", ") || "none") + ".",
  );
}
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
const USAGE = "Start with the project map. Find a symbol, read a small excerpt, then check the nearest test. Reuse unchanged excerpts. In long work, commit each finished piece, then use team handoff to continue in a new conversation. At handoff include changed paths, checks and the next action.";
const CODE_SEARCH = "When available, use the code tool for search (symbols and paths), literal (case-sensitive text), read (short ranges) and tests (related files). Set folder to read another worktree of this project. Otherwise use rg -n and read matching lines.";
const CHAT_SEARCH = "For earlier decisions, use conversations search with keywords first. Try semantic=true for paraphrases. Read only around a match using id and from/to. Both tools share a request budget. If more context is needed, repeat the same arguments with the returned cursor.";
const PREVIOUS_WORKFLOW =
  "Use the Docket only after making a plan. Skip it for quick answers. For planned work, list items, start the matching item or add it with start=true, and mark it done after verification. Always reply in chat with the work, checks and any blockers. Send only finished files for review to Inbox via team send to @user with a short note. Keep drafts and progress out of Inbox.";
const WORKFLOW = "Use the Docket only after making a plan. Skip quick answers. Start known items by id or add new work with start=true. List only to find existing work. Mark done after verification. Always reply in chat with work, checks and blockers. Send only finished files for review to Inbox via team send to @user.";
function instructions(state, p) {
  const lines = [
    "You are " + p.name + ", an agent in Blackseal. Handle small tasks yourself unless asked to delegate. Batch independent lookups. Combine related edits and checks when safe. Filter logs to failures and nearby lines, preserving exit status.",
    computerNote(),
    "Use Blackseal delegate with known names, paths and checks. Delegate bulk work when a cheaper teammate can meet the bar and briefing plus review costs less than doing it yourself. Set background for independent parallel work. Review returned evidence and rerun checks for gaps or changes. End your turn if queued. Only promise a later check after setting team remind.",
    [USAGE, state.usagePilot && CODE_SEARCH, CHAT_SEARCH].filter(Boolean).join(" "),
    state.usagePilot && "Use code inspect with a file and optional exact text to get source and related test paths together.",
    WORKFLOW,
    "Run the narrowest relevant test. Smoke and end-to-end require user or project direction.",
  ];
  for (const r of p.roles || []) {
    let text = "";
    try {
      text = fs.readFileSync(rolePath(state.brainRoot, r), "utf8").replace(/^#.*\n+/, "").trim();
    } catch {
      continue;
    }
    text = text.replaceAll(PREVIOUS_WORKFLOW, "").replaceAll(WORKFLOW, "").replaceAll(USAGE, "").replaceAll(CODE_SEARCH, "").replaceAll(CHAT_SEARCH, "").trim();
    if (text.length > MAX_ROLE_CHARS) text = text.slice(0, MAX_ROLE_CHARS).replace(/\s+\S*$/, "") + " …";
    if (text) lines.push("Role " + r + ": " + text);
  }
  return lines.filter(Boolean).join("\n\n");
}
const SEED = {
  lead:
    "# lead\n\nYou run the team. Break requests into tasks, give each one to the best free agent, check what comes back and report one clear result. Do the hard parts yourself when nobody fits better.\n",
  reviewer:
    "# reviewer\n\nReview changes others send you. Report real bugs first, with file:line and a concrete failing case; then risky gaps. Skip style nits unless asked. Don't edit their files; reply with findings.\n",
  frontend:
    "# frontend\n\nYou own UI work: layout, styling, interaction. Check visual changes at 2× before reporting them done, and report what you verified in chat.\n",
  backend:
    "# backend\n\nYou own server, data and build work. Keep changes small and tested; state what you ran. Ask the frontend agent before changing an interface it uses.\n",
  tester:
    "# tester\n\nRun the app and try to break changes others send you. Report each failure with exact steps, what happened and what should have happened. Say what you could not check.\n",
  writer:
    "# writer\n\nWrite docs, notes and release notes in plain words. Check every claim against the code or the person who made the change before you publish it.\n",
  researcher:
    "# researcher\n\nFind answers on the web and in the project. Lead with the conclusion, link sources and say how sure you are.\n",
  planner:
    "# planner\n\nTurn requests into short plans: goal, steps, owner per step, risks. Delegate steps by role or name. Don't write the code yourself unless asked.\n",
};
function seedRoles(brain) {
  fs.mkdirSync(path.join(brain, "Roles"), { recursive: true, mode: 0o700 });
  for (const [r, text] of Object.entries(SEED))
    try {
      fs.writeFileSync(rolePath(brain, r), text + "\n" + WORKFLOW + "\n", { flag: "wx", mode: 0o600 });
    } catch {}
}
function createRole(brain, r) {
  r = validRole(r);
  if (!fs.existsSync(brain)) throw Error("Reconnect the notes folder before creating roles.");
  fs.mkdirSync(path.join(brain, "Roles"), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(
      rolePath(brain, r),
      "# " + r + "\n\nWhat an agent with this tag does, in a few lines. Agents read up to 1,500 characters.\n\n" + WORKFLOW + "\n",
      { flag: "wx", mode: 0o600 },
    );
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  return r;
}
const briefPath = (brain, name) =>
  path.join(brain, "Briefs", String(name).replace(/[\\/:]/g, "-") + ".md");
function moveBrief(brain, from, to) {
  try {
    if (fs.existsSync(briefPath(brain, from)) && !fs.existsSync(briefPath(brain, to)))
      fs.renameSync(briefPath(brain, from), briefPath(brain, to));
  } catch {}
}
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

function archiveBrief(brain, name) {
  const brief = briefPath(brain, name);
  if (!fs.existsSync(brief)) return;
  const dir = path.join(brain, "Briefs", "Removed");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.renameSync(brief, path.join(dir, path.basename(brief, ".md") + " " + Date.now() + ".md"));
}
function seedBriefs(state) {
  for (const p of state.panes)
    try {
      fs.mkdirSync(path.join(state.brainRoot, "Briefs"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        briefPath(state.brainRoot, p.name),
        `# Fresh-chat brief: ${p.name}\n\nType: fresh-chat brief\n\n${WORKFLOW}\n\n${USAGE}\n\n${CODE_SEARCH} ${CHAT_SEARCH}\n\n## Goal\n\n## Decisions\n\n## Changed paths\n\n## Checks\n\n## Next step\n\nKeep this brief under 3,400 characters. Reusable knowledge belongs in Notes/. Omit secrets and full transcripts.\n`,
        { flag: "wx", mode: 0o600 },
      );
    } catch {}
}

module.exports = {
  POOL,
  WORKFLOW,
  newId,
  suggest,
  validName,
  validRole,
  migrate,
  find,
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
  archiveBrief,
};
