const pty = require("node-pty"),
  { spawn, terminalTarget } = require("./platform.cjs");
const history = require("./history.cjs"),
  workspace = require("./workspace.cjs");

const KEPT_CHARS = 400000;
const FRAME_MS = 16;
const FIRST_LOOK_MS = 6000;
const LOOK_MS = 60000;
const QUESTION =
  /(\?\s*$|\[[yY]\/[nN]\]|\([yY]\/[nN]\)|press enter to continue|do you want to (proceed|continue))/i;
const ESCAPES = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const size = (v, fallback) => Math.max(2, Math.min(500, Math.trunc(Number(v)) || fallback));

module.exports = function terminals(desk) {
  const { state, jobs, emit, sync } = desk;
  const screens = new Map();

  function nameCodexThread(threadId, name) {
    const exe = desk.env.binary("codex");
    if (!exe) return;
    const child = spawn(exe, ["app-server"], {
      env: desk.env.cli(),
      stdio: ["pipe", "pipe", "ignore"],
    });
    const timer = setTimeout(() => child.kill(), 20000);
    timer.unref?.();
    const write = (o) => child.stdin.writable && child.stdin.write(JSON.stringify(o) + "\n");
    child.stdin.on("error", () => {});
    child.on("error", () => clearTimeout(timer));
    child.on("close", () => clearTimeout(timer));
    let buffer = "";
    child.stdout.setEncoding("utf8").on("data", (d) => {
      buffer += d;
      for (let n; (n = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(n + 1)) {
        let m;
        try {
          m = JSON.parse(buffer.slice(0, n));
        } catch {
          continue;
        }
        if (m.id === 1) {
          write({ method: "initialized", params: {} });
          write({ id: 2, method: "thread/name/set", params: { threadId, name } });
        } else if (m.id === 2) child.kill();
      }
    });
    write({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "blackseal", title: "Blackseal", version: desk.version } },
    });
  }

  function watchSession(p, job, cwd) {
    const look = () => {
      if (jobs.get(p.id) !== job) return;
      const s = history.liveSession(job, desk.transcripts);
      if (!s || s.id === job.conversation) return;
      job.conversation = s.id;
      desk.chats.own(p, s.id, cwd);
      if (s.provider === "codex") nameCodexThread(s.id, desk.launch.title(p));
    };
    job.timers = [setTimeout(look, FIRST_LOOK_MS), setInterval(look, LOOK_MS)];
    job.timers.forEach((t) => t.unref?.());
  }

  function receive(id, screen, chunk) {
    screen.text = (screen.text + chunk).slice(-KEPT_CHARS);
    screen.pending += chunk;
    screen.timer ??= setTimeout(() => {
      screen.timer = null;
      const text = screen.pending;
      screen.pending = "";
      emit("output", { agent: id, chunk: text });
      const tail = screen.text.slice(-2000).replace(ESCAPES, "").trimEnd().split("\n").at(-1) || "";
      const asking = QUESTION.test(tail.trim());
      if (asking !== screen.asking) {
        screen.asking = asking;
        sync();
      }
    }, FRAME_MS);
  }

  async function start(id, cols, rows) {
    const p = desk.agent(id);
    if (jobs.get(id)?.advisor) throw Error(p.name + " is giving a second opinion. Try again in a moment.");
    if (jobs.has(id)) throw Error(p.name + " is already running.");
    const cwd = workspace.workingDirectory(state, p);
    await desk.launch.ensureModelServer(p);
    const run = await desk.launch.prepare(p, cwd, { terminal: true, title: desk.launch.title(p) });
    if (jobs.has(id)) {
      run.cleanup();
      throw Error(p.name + " is already running.");
    }
    let term;
    try {
      const { exe, args } = terminalTarget(run);
      term = pty.spawn(exe, args, {
        name: "xterm-256color",
        cols: size(cols, 100),
        rows: size(rows, 30),
        cwd,
        env: run.env,
      });
    } catch (e) {
      run.cleanup();
      throw e;
    }
    const job = { term, key: run.key, cwd, env: run.env, provider: p.provider, startedAt: Date.now() };
    const screen = { text: "", pending: "", timer: null, asking: false, running: true };
    jobs.set(id, job);
    screens.set(id, screen);
    if (desk.launch.chatty(p)) watchSession(p, job, cwd);
    term.onData((chunk) => receive(id, screen, chunk));
    term.onExit(({ exitCode }) => {
      run.cleanup();
      job.timers?.forEach(clearTimeout);
      screen.running = false;
      screen.asking = false;
      if (jobs.get(id) !== job) return;
      jobs.delete(id);
      desk.control.release(id);
      p.last = { at: Date.now(), ended: exitCode ? "stopped" : "done" };
      emit("exit", { agent: id, exitCode });
      desk.save();
      sync();
      desk.wakes.pump();
    });
    sync();
  }

  return {
    start,
    attach(id) {
      const s = screens.get(id);
      return { text: s?.text || "", running: !!s?.running };
    },
    write: (id, text) => jobs.get(id)?.term.write?.(text),
    resize: (id, cols, rows) => {
      if (cols > 1 && rows > 1) jobs.get(id)?.term.resize?.(size(cols, 100), size(rows, 30));
    },
    asking: (id) => !!screens.get(id)?.asking,
    forget: (id) => screens.delete(id),
  };
};
