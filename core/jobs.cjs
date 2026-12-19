const fs = require("node:fs"),
  path = require("node:path"),
  cp = require("node:child_process");

const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function owner(exe, sessionId, env) {
  return new Promise((resolve) => {
    if (!SESSION.test(sessionId || "")) return resolve(null);
    if (!exe) return resolve(undefined);
    cp.execFile(
      exe,
      ["agents", "--json"],
      { timeout: 8000, env, maxBuffer: 4 * 1024 * 1024 },
      (error, out) => resolve(error ? undefined : ownerIn(out, sessionId)),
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
    return undefined;
  }
}

function stop(exe, id, env) {
  return new Promise((resolve) => {
    if (!exe || !/^[0-9a-f]{6,64}$/i.test(id || "")) return resolve(false);
    cp.execFile(exe, ["stop", id], { timeout: 15000, env }, (error) =>
      resolve(!error),
    );
  });
}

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

function resolveReal(p) {
  let rest = "";
  let at = p;
  for (;;) {
    try {
      return path.join(fs.realpathSync(at), rest);
    } catch {
      const up = path.dirname(at);
      if (up === at) return null;
      rest = path.join(path.basename(at), rest);
      at = up;
    }
  }
}

function restore(paths, roots) {
  const real = roots
    .map((r) => resolveReal(path.resolve(String(r))))
    .filter(Boolean)
    .map((r) => (r.endsWith(path.sep) ? r : r + path.sep));
  const restored = [];
  for (const raw of paths) {
    const p = path.normalize(String(raw));
    if (!path.isAbsolute(p) || p.includes("\0")) continue;
    const target = resolveReal(p);
    if (!target || !real.some((r) => target.startsWith(r))) continue;
    try {
      if (fs.lstatSync(p, { throwIfNoEntry: false })) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        target,
        p.endsWith(".settings.json") ? "{}" : '{"mcpServers":{}}',
        { mode: 0o600, flag: "wx" },
      );
      restored.push(p);
    } catch {}
  }
  return restored;
}

module.exports = { owner, ownerIn, stop, launchPaths, restore };
