// Claude Code background sessions: which one is running a conversation, so Blackseal
// can attach to it instead of resuming it twice, and the launch files each one rereads
// when it respawns, so an update or cleanup never leaves one unable to start.
const fs = require("node:fs"),
  path = require("node:path"),
  cp = require("node:child_process");

const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The background session running this conversation, or null:
// { id: "49af0281", busy: true while a turn runs, cwd }.
function owner(exe, sessionId, env) {
  return new Promise((resolve) => {
    if (!exe || !SESSION.test(sessionId || "")) return resolve(null);
    cp.execFile(
      exe,
      ["agents", "--json"],
      { timeout: 8000, env, maxBuffer: 4 * 1024 * 1024 },
      (error, out) => resolve(error ? null : ownerIn(out, sessionId)),
    );
  });
}
function ownerIn(json, sessionId) {
  try {
    const hit = JSON.parse(json).find(
      (a) =>
        a?.kind === "background" &&
        a.sessionId === sessionId &&
        /^[0-9a-f]{6,64}$/i.test(a.id || ""),
    );
    return hit
      ? {
          id: hit.id,
          busy: hit.status === "busy",
          cwd: typeof hit.cwd === "string" ? hit.cwd : null,
        }
      : null;
  } catch {
    return null;
  }
}

// Stops a background session; its conversation is kept and can be resumed.
function stop(exe, id, env) {
  return new Promise((resolve) => {
    if (!exe || !/^[0-9a-f]{6,64}$/i.test(id || "")) return resolve(false);
    cp.execFile(exe, ["stop", id], { timeout: 15000, env }, (error) =>
      resolve(!error),
    );
  });
}

// Every --settings and --mcp-config file a background session will read again.
function launchPaths(jobsDir) {
  const found = new Set();
  let names = [];
  try {
    names = fs.readdirSync(jobsDir);
  } catch {
    return found;
  }
  for (const n of names) {
    let flags;
    try {
      flags = JSON.parse(
        fs.readFileSync(path.join(jobsDir, n, "state.json"), "utf8"),
      ).respawnFlags;
    } catch {
      continue;
    }
    if (!Array.isArray(flags)) continue;
    flags.forEach((f, k) => {
      const next = flags[k + 1];
      if ((f === "--settings" || f === "--mcp-config") && typeof next === "string")
        found.add(path.normalize(next));
    });
  }
  return found;
}

// Recreates missing launch files under Blackseal's own folders as empty configs, so the
// session starts. Its Blackseal tools belonged to an earlier run and don't come back.
function restore(paths, roots) {
  const restored = [];
  for (const raw of paths) {
    const p = path.normalize(String(raw));
    if (!path.isAbsolute(p) || p.includes("\0")) continue;
    if (!roots.some((r) => p.startsWith(r)) || fs.existsSync(p)) continue;
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        p,
        p.endsWith(".settings.json") ? "{}" : '{"mcpServers":{}}',
        { mode: 0o600, flag: "wx" },
      );
      restored.push(p);
    } catch {}
  }
  return restored;
}

module.exports = { owner, ownerIn, stop, launchPaths, restore };
