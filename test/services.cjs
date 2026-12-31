const fs = require("node:fs"),
  net = require("node:net"),
  path = require("node:path"),
  { spawn } = require("node:child_process");
const { fakeHome, fakeClaude, until } = require("./fakes.cjs"),
  { frames, send } = require("./wire.cjs");

const PROGRAM = path.join(__dirname, process.platform === "win32" ? "../build/blackseal.exe" : "../build/blackseal");
if (!fs.existsSync(PROGRAM)) throw Error("Build the service first: node scripts/prepare.cjs");

function launch(data, token) {
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const log = fs.openSync(path.join(data, "daemon.log"), "a", 0o600);
  const child = spawn(PROGRAM, ["daemon", data], { cwd: "/", detached: true, stdio: ["pipe", log, log] });
  child.stdin.on("error", () => {});
  child.stdin.end(token);
  child.unref();
  fs.closeSync(log);
  return child.pid;
}

const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const token = "c".repeat(64);

function apply(model, event, value) {
  if (event === "state") Object.assign(model, value);
  if (event === "live") {
    const { agent, ...now } = value;
    model.live = { ...model.live, [agent]: now };
  }
  if (event === "mail") {
    const gone = new Set([...value.drop, ...value.set.map((m) => m.id)]);
    model.mail = [...model.mail.filter((m) => !gone.has(m.id)), ...value.set];
  }
}

function service(t, { prepare = fakeClaude, state } = {}) {
  const open = new Set();
  let pid = null;
  const home = fakeHome(t, async () => {
    for (const socket of open) socket.destroy();
    if (pid) await api.kill("SIGTERM");
  });
  prepare(home);
  const data = path.join(home, "data"),
    address = path.join(data, "daemon.sock");
  if (state) {
    fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(data, "workspace.json"), JSON.stringify({ cwd: "", panes: [], servers: [], ...state }), { mode: 0o600 });
  }
  const dial = () =>
    new Promise((resolve) => {
      const socket = net.connect(address);
      socket.once("connect", () => resolve(socket)).once("error", () => resolve(null));
    });
  const api = {
    home,
    data,
    raw: dial,
    pid: () => pid,
    alive,
    race: async (count) => {
      const pids = Array.from({ length: count }, () => launch(data, token));
      t.after(() => pids.filter(alive).forEach((one) => process.kill(one, "SIGKILL")));
      const socket = await until(dial);
      socket.destroy();
      return pids;
    },
    async connect() {
      let socket = await dial();
      if (!socket) {
        launch(data, token);
        socket = await until(dial);
      }
      open.add(socket);
      socket.on("error", () => {});
      const replies = new Map(),
        waiting = new Map(),
        events = [];
      let next = 0,
        welcomed;
      const welcome = new Promise((done) => (welcomed = done));
      const closed = new Promise((done) => socket.once("close", done));
      const c = { socket, events, replies, closed, model: null, decide: () => true };
      frames(socket, (m) => {
        if (m.welcome) {
          pid = m.welcome.pid;
          c.model = structuredClone(m.welcome.state);
          return welcomed();
        }
        if (m.event) {
          events.push(m);
          return apply(c.model, m.event, structuredClone(m.value));
        }
        if (m.ask) return void Promise.resolve(c.decide(m)).then((value) => send(socket, { answer: m.ask, value }));
        replies.set(m.id, (replies.get(m.id) || 0) + 1);
        waiting.get(m.id)?.(m);
      });
      c.call = (op, args) =>
        new Promise((done) => {
          const id = ++next;
          waiting.set(id, done);
          closed.then(() => done({ id, lost: true }));
          send(socket, { id, op, args });
        });
      c.must = async (op, args) => {
        const reply = await c.call(op, args);
        if (reply.error || reply.lost) throw Error(op + ": " + (reply.error || "connection lost"));
        return reply.result;
      };
      send(socket, { hello: { token } });
      await Promise.race([welcome, closed.then(() => Promise.reject(Error("Refused")))]);
      return c;
    },
    async kill(signal = "SIGKILL") {
      const old = pid;
      pid = null;
      try {
        process.kill(old, signal);
      } catch {}
      await until(() => {
        try {
          process.kill(old, 0);
        } catch {
          return true;
        }
      });
    },
  };
  return api;
}

module.exports = { PROGRAM, service };
