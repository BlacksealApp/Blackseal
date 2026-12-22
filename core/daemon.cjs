const fs = require("node:fs"),
  net = require("node:net"),
  path = require("node:path"),
  crypto = require("node:crypto");
const { createDesk } = require("./desk.cjs"),
  { frames, send } = require("./wire.cjs"),
  { writeAtomic } = require("./store.cjs"),
  { WINDOWS, socketAddress, socketsIn, tempRoot } = require("./platform.cjs"),
  { PROTOCOL, fingerprint } = require("./fingerprint.cjs");

const IDLE_EXIT_MS = 10 * 60 * 1000;
const CHECK_MS = 15000;
const HELLO_MS = 5000;
const ASK_MS = 5 * 60 * 1000;
const MAX_TOOL_CALL = 2 * 1024 * 1024;
const TEMP_KEPT_MS = 7 * 86400000;
const TAKEOVER_MS = 10000;
const RETRY_MS = 50;
const O_EXLOCK = 0x20;
const TEMP = /^bs-[\w-]+$/;

const same = (a, b) => {
  const x = crypto.createHash("sha256").update(String(a)).digest(),
    y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

function answers(file) {
  return new Promise((resolve) => {
    const s = net.connect(file);
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });
}
function listen(server, file) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(file, () => {
      server.off("error", reject);
      if (!WINDOWS) fs.chmodSync(file, 0o600);
      resolve();
    });
  });
}
async function own(data, socketFile) {
  if (process.platform !== "darwin") return null;
  const { O_RDWR, O_CREAT, O_NONBLOCK } = fs.constants,
    until = Date.now() + TAKEOVER_MS;
  for (;;) {
    try {
      return fs.openSync(path.join(data, "daemon.lock"), O_RDWR | O_CREAT | O_NONBLOCK | O_EXLOCK, 0o600);
    } catch (e) {
      if (e.code !== "EAGAIN") throw e;
    }
    if (Date.now() > until || (await answers(socketFile))) return false;
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
}
async function claim(server, file) {
  try {
    await listen(server, file);
  } catch (e) {
    if (e.code !== "EADDRINUSE") throw e;
    if (await answers(file)) return false;
    if (!WINDOWS) fs.rmSync(file, { force: true });
    await listen(server, file);
  }
  return true;
}

async function serve({ data, token, base = path.join(__dirname, ".."), version, home, env, idleMs = IDLE_EXIT_MS, onExit = () => {} }) {
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const socketFile = path.join(data, "daemon.sock"),
    infoFile = path.join(data, "daemon.json"),
    build = fingerprint(base);
  const clients = new Set(),
    asks = new Map();
  let desk = null,
    retiring = false,
    closed = false,
    quietSince = Date.now();

  const emit = (event, value) => {
    for (const c of clients) send(c, { event, value });
  };
  const desktop = () => [...clients].at(-1);
  function ask(kind, details) {
    const c = desktop();
    if (!c) return Promise.reject(Error("Open Blackseal on this computer first."));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(id, { error: "No answer from Blackseal." }), ASK_MS);
      asks.set(id, { client: c, resolve, reject, timer });
      send(c, { ask: id, kind, details });
    });
  }
  function settle(id, { value, error }) {
    const a = asks.get(id);
    if (!a) return;
    asks.delete(id);
    clearTimeout(a.timer);
    if (error) a.reject(Error(error));
    else a.resolve(value);
  }

  const working = () => desk.jobs.size > 0 || desk.wakes.waiting() > 0;
  const status = () => ({
    pid: process.pid,
    protocol: PROTOCOL,
    build,
    version,
    running: [...desk.jobs.keys()].map((id) => desk.agent(id).name),
    waiting: desk.wakes.waiting(),
    timers: (desk.state.timers || []).length,
    clients: clients.size,
  });

  const direct = {
    status,
    shutdown: () => void setTimeout(close, 20),
    retire: () => {
      retiring = true;
      if (!working()) setTimeout(close, 20);
      return { now: !working() };
    },
    secrets: (pairs) => desk.secrets.learn(pairs),
    write: ({ id, text }) => void desk.terminals.write(id, String(text)),
    resize: ({ id, cols, rows }) => void desk.terminals.resize(id, cols, rows),
  };
  async function perform(client, { id, op, args }) {
    try {
      const run = Object.hasOwn(direct, op) ? direct[op](args || {}) : desk.ops.run(op, args);
      const result = await run;
      desk.settle();
      if (id !== undefined) send(client, { id, result: result ?? null });
    } catch (e) {
      if (id !== undefined) send(client, { id, error: String(e.message || e) });
      else console.error(op + ": " + (e.message || e));
    }
  }

  const server = net.createServer((client) => {
    let known = false;
    const timer = setTimeout(() => !known && client.destroy(), HELLO_MS);
    client.on("error", () => {});
    client.on("close", () => {
      clearTimeout(timer);
      if (!clients.delete(client)) return;
      for (const [id, a] of asks) if (a.client === client) settle(id, { error: "Blackseal was closed." });
      quietSince = Date.now();
      if (!clients.size) {
        desk.control.revoke();
        desk.previews.closeAll();
      }
    });
    frames(client, (message) => {
      if (known) {
        if (message.answer) return settle(message.answer, message);
        return void perform(client, message);
      }
      if (!message.hello || !same(message.hello.token, token)) {
        send(client, { refused: "This window isn't allowed to use Blackseal's background service." });
        return client.end();
      }
      known = true;
      desk.publish();
      clients.add(client);
      send(client, {
        welcome: {
          protocol: PROTOCOL,
          build,
          pid: process.pid,
          sealed: desk.secrets.missing(desk.state),
          state: desk.snapshot(),
        },
      });
    });
  });

  const lock = await own(data, socketFile);
  if (lock === false) return null;
  const release = () => lock !== null && fs.closeSync(lock);
  const temp = fs.mkdtempSync(path.join(tempRoot(), "bs-"));
  if (!(await claim(server, socketAddress(socketFile)))) {
    fs.rmSync(temp, { recursive: true, force: true });
    release();
    return null;
  }
  try {
    desk = createDesk({ data, temp, base, emit, ask, home, env, version });
  } catch (e) {
    server.close();
    fs.rmSync(socketFile, { force: true });
    release();
    throw e;
  }

  const tools = net.createServer((socket) => {
    socket.on("error", () => {});
    frames(
      socket,
      async (call) => {
        let reply;
        try {
          const value = await desk.tools.call(call);
          desk.settle();
          reply = { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] };
        } catch (e) {
          reply = { isError: true, content: [{ type: "text", text: String(e.message || e) }] };
        }
        socket.end(JSON.stringify(reply));
      },
      MAX_TOOL_CALL,
    );
  });
  await listen(tools, desk.bridgeSocket);
  writeAtomic(infoFile, JSON.stringify({ pid: process.pid, build, protocol: PROTOCOL, at: Date.now() }));

  const watch = setInterval(() => {
    const busy = working();
    if (retiring && !busy) return close();
    if (clients.size || busy || desk.state.timers?.length) quietSince = Date.now();
    else if (Date.now() - quietSince > idleMs) close();
  }, Math.min(CHECK_MS, idleMs));

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(watch);
    try {
      desk.close();
    } catch (e) {
      console.error("Could not close cleanly: " + e.message);
    }
    tools.close();
    server.close();
    for (const c of clients) c.end();
    fs.rmSync(socketFile, { force: true });
    fs.rmSync(infoFile, { force: true });
    fs.rmSync(temp, { recursive: true, force: true });
    release();
    onExit();
  }
  desk.begin();
  return { desk, status, close };
}

async function sweepTemp() {
  for (const n of fs.readdirSync(tempRoot())) {
    if (!TEMP.test(n)) continue;
    const dir = path.join(tempRoot(), n);
    try {
      const st = fs.statSync(dir);
      if ((!WINDOWS && st.uid !== process.getuid()) || Date.now() - st.mtimeMs < TEMP_KEPT_MS) continue;
      const alive = await Promise.all(socketsIn(dir).map(answers));
      if (!alive.some(Boolean)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

function readToken() {
  return new Promise((resolve, reject) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (text += d));
    process.stdin.on("end", () => {
      const token = text.trim();
      if (token.length >= 32) resolve(token);
      else reject(Error("Blackseal's background service is started by the Blackseal app."));
    });
  });
}

async function main() {
  const data = process.argv[2];
  if (!data) throw Error("No data folder given.");
  process.title = "Blackseal agents";
  process.on("uncaughtException", (e) => console.error(new Date().toISOString(), e.stack || e));
  process.on("unhandledRejection", (e) => console.error(new Date().toISOString(), e?.stack || e));
  const token = await readToken();
  const { version } = require("../package.json");
  const running = await serve({ data, token, version, onExit: () => setTimeout(() => process.exit(0), 300) });
  if (!running) return process.exit(0);
  sweepTemp().catch(() => {});
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, running.close);
}

if (require.main === module)
  main().catch((e) => {
    console.error(new Date().toISOString(), e.stack || e);
    process.exit(1);
  });

module.exports = { serve };
