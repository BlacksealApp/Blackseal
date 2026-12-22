const fs = require("node:fs"),
  net = require("node:net"),
  path = require("node:path"),
  { spawn } = require("node:child_process");
const { frames, send } = require("./wire.cjs"),
  native = require("./native.cjs"),
  { PROTOCOL, fingerprint } = require("./fingerprint.cjs"),
  { socketAddress } = require("./platform.cjs");

const START_MS = 20000;
const POLL_MS = 60;
const RETRY_MS = [200, 500, 1500, 4000, 10000];
const LOG_BYTES = 2 * 1024 * 1024;
const REPLY_MS = 10 * 60 * 1000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function openLog(data) {
  const file = path.join(data, "daemon.log");
  try {
    if (fs.statSync(file).size > LOG_BYTES) fs.renameSync(file, file + ".old");
  } catch {}
  return fs.openSync(file, "a", 0o600);
}
function launch({ data, token, exe = process.helperExecPath || process.execPath, script = path.join(__dirname, "daemon.cjs"), failed = () => {} }) {
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const log = openLog(data);
  const child = spawn(exe, [script, data], {
    cwd: "/",
    detached: true,
    windowsHide: true,
    stdio: ["pipe", log, log],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  child.on("error", failed);
  child.on("exit", (code, signal) => (code || signal) && failed());
  child.stdin.on("error", () => {});
  child.stdin.end(token);
  child.unref();
  fs.closeSync(log);
  return child.pid;
}

function dial(file) {
  return new Promise((resolve, reject) => {
    const s = net.connect(socketAddress(file));
    s.once("connect", () => {
      s.off("error", reject);
      resolve(s);
    });
    s.once("error", reject);
  });
}

function createClient({ data, token, base = path.join(__dirname, ".."), onEvent, onAsk, unseal = () => ({}), start = launch }) {
  const file = path.join(data, "daemon.sock"),
    builds = new Map(),
    waiting = new Map();
  let socket = null,
    connecting = null,
    ended = false,
    next = 0,
    last = null,
    broken = false;

  const program = () => (broken ? null : native.service(data, path.join(base, "build/blackseal")));
  function expected() {
    const exe = program();
    if (!builds.has(exe)) builds.set(exe, fingerprint(base, exe));
    return builds.get(exe);
  }

  function failAll(message) {
    for (const w of waiting.values()) {
      clearTimeout(w.timer);
      w.reject(Error(message));
    }
    waiting.clear();
  }
  function greet(s, events) {
    return new Promise((resolve, reject) => {
      s.on("error", () => {});
      s.on("close", () => {
        reject(Error("Blackseal's background service closed the connection."));
        if (socket !== s) return;
        socket = null;
        failAll("Blackseal's background service restarted. Try again.");
        if (!ended) {
          onEvent("connection", { connected: false });
          connect().catch(() => {});
        }
      });
      frames(s, (m) => {
        if (m.refused) return reject(Object.assign(Error(m.refused), { refused: true }));
        if (m.welcome) return resolve(m.welcome);
        if (m.event) return events(m.event, m.value);
        if (m.ask)
          return void Promise.resolve()
            .then(() => onAsk(m.kind, m.details))
            .then(
              (value) => send(s, { answer: m.ask, value }),
              (e) => send(s, { answer: m.ask, error: String(e.message || e) }),
            );
        const w = waiting.get(m.id);
        if (!w) return;
        waiting.delete(m.id);
        clearTimeout(w.timer);
        if (m.error !== undefined) w.reject(Error(m.error));
        else w.resolve(m.result);
      });
      send(s, { hello: { token } });
    });
  }
  async function reach() {
    const until = Date.now() + START_MS;
    let started = false,
      waitingForStart = true;
    for (;;) {
      try {
        const s = await dial(file);
        waitingForStart = false;
        return s;
      } catch {
        if (!started) {
          const exe = program();
          const failed = () => {
            if (!waitingForStart || broken) return;
            broken = true;
            started = false;
          };
          start(exe ? { data, token, exe, script: "daemon", failed } : { data, token });
          started = true;
        }
      }
      if (ended) throw Error("Blackseal is closing.");
      if (Date.now() > until) throw Error("Blackseal's background service didn't start. See daemon.log.");
      await wait(POLL_MS);
    }
  }
  const request = (s, op, args) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(Error("Blackseal's background service didn't answer."));
      }, REPLY_MS);
      waiting.set(id, { resolve, reject, timer });
      send(s, { id, op, args });
    });
  async function once() {
    const s = await reach();
    try {
      return await handshake(s);
    } catch (error) {
      if (socket === s) socket = null;
      s.destroy();
      throw error;
    }
  }
  async function handshake(s) {
    let buffered = [];
    const welcome = await greet(s, (event, value) => {
      if (buffered) buffered.push([event, value]);
      else if (socket === s) onEvent(event, value);
    });
    if (ended || s.destroyed) throw Error("Blackseal disconnected during startup.");
    socket = s;
    if (welcome.build !== expected()) {
      const replaced =
        welcome.protocol !== PROTOCOL
          ? await request(s, "shutdown").then(() => true)
          : (await request(s, "retire")).now;
      if (replaced) {
        socket = null;
        await new Promise((done) => (s.destroyed ? done() : s.once("close", done)));
        return once();
      }
    }
    if (welcome.sealed.length) {
      const pairs = await unseal(welcome.sealed);
      if (socket !== s) throw Error("Blackseal disconnected during startup.");
      await request(s, "secrets", pairs);
    }
    if (socket !== s) throw Error("Blackseal disconnected during startup.");
    last = welcome;
    onEvent("connection", { connected: true, state: welcome.state });
    for (const [event, value] of buffered) onEvent(event, value);
    buffered = null;
    return welcome;
  }
  async function keepTrying() {
    for (let n = 0; ; n++) {
      if (ended) throw Error("Blackseal is closing.");
      try {
        return await once();
      } catch (e) {
        if (e.refused || n >= RETRY_MS.length) {
          onEvent("connection", { connected: false, error: e.message, refused: !!e.refused });
          throw e;
        }
        await wait(RETRY_MS[n]);
      }
    }
  }
  function connect() {
    connecting ??= keepTrying().finally(() => (connecting = null));
    return connecting;
  }
  return {
    connect,
    async call(op, args) {
      if (!socket || connecting) await connect();
      return request(socket, op, args);
    },
    notify(op, args) {
      if (socket) send(socket, { op, args });
    },
    renew() {
      broken = false;
      socket?.destroy();
    },
    connected: () => !!socket && !connecting,
    welcome: () => last,
    close() {
      ended = true;
      socket?.end();
      socket = null;
      failAll("Blackseal is closing.");
    },
  };
}

module.exports = { createClient, launch };
