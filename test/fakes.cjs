const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");

function fakeHome(t, beforeRemove) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bsh-")));
  const before = { HOME: process.env.HOME, SHELL: process.env.SHELL, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  install(home, "agy", "#!/bin/sh\nexit 1\n");
  process.env.HOME = home;
  process.env.SHELL = "/bin/sh";
  delete process.env.CODEX_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  t.after(async () => {
    try {
      await beforeRemove?.();
    } finally {
      for (const [k, v] of Object.entries(before))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return home;
}

const CLAUDE = `#!${process.execPath}
const fs = require("node:fs"), crypto = require("node:crypto");
const log = (o) => fs.appendFileSync(process.env.HOME + "/fake-claude.log", JSON.stringify(o) + "\\n");
const argv = process.argv.slice(2);
const resumed = argv.includes("--resume") ? argv[argv.indexOf("--resume") + 1] : null;
const session = resumed || crypto.randomUUID();
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
log({ start: argv, pid: process.pid, session });
let inited = false, turn = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const e = JSON.parse(line);
  if (e.type !== "user") return;
  const text = typeof e.message.content === "string" ? e.message.content : e.message.content.map((b) => b.text || "").join("");
  log({ got: text, pid: process.pid });
  if (!inited) {
    inited = true;
    out({ type: "system", subtype: "init", session_id: session, model: "claude-fake" });
  }
  out({ type: "user", isReplay: true, message: { role: "user", content: text } });
  const wait = /slow/.test(text) ? 400 : 5;
  setTimeout(() => {
    const failing = /explode/.test(text);
    out({ type: "assistant", message: { id: "m" + ++turn, content: [{ type: "text", text: "echo: " + text.slice(0, 40) }] } });
    out(failing
      ? { type: "result", subtype: "success", is_error: true, result: "Not logged in" }
      : { type: "result", subtype: "success", is_error: false, result: "ok" });
  }, wait);
});
process.stdin.on("end", () => process.exit(0));
`;

const AGY = `#!${process.execPath}
const fs = require("node:fs"), crypto = require("node:crypto");
const argv = process.argv.slice(2);
if (["usage", "models"].includes(argv[0])) process.exit(1);
const log = (o) => fs.appendFileSync(process.env.HOME + "/fake-agy.log", JSON.stringify(o) + "\\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const resumed = argv.includes("--conversation") ? argv[argv.indexOf("--conversation") + 1] : null;
const conversation = resumed || crypto.randomUUID();
log({ start: argv, pid: process.pid, conversation });
out({ event: "init", conversation_id: conversation, init: { model: "gemini-fake", tools: [] } });
let step = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const e = JSON.parse(line);
  if (e.event !== "user") return;
  const text = e.message.content;
  log({ got: text, pid: process.pid });
  out({ event: "step_update", step_update: { conversation_id: conversation, step_index: ++step, step_type: "user_input" } });
  setTimeout(() => {
    out({ event: "step_update", step_update: { conversation_id: conversation, step_index: ++step, step_type: "agent_response", text_delta: "fake reply" } });
    out({ event: "result", conversation_id: conversation, result: { status: "SUCCESS" } });
  }, 5);
});
process.stdin.on("end", () => process.exit(0));
`;
const fakeAgy = (home) => install(home, "agy", AGY);

function install(home, name, source) {
  const dir = path.join(home, ".local", "bin");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, source, { mode: 0o755 });
  return file;
}
const fakeClaude = (home) => install(home, "claude", CLAUDE);
const fakeLog = (home, which = "claude") => {
  try {
    return fs
      .readFileSync(path.join(home, "fake-" + which + ".log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

const until = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw Error("Timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

function makeDesk(t, prepare, { answer = async () => true } = {}) {
  let desk;
  const home = fakeHome(t, () => desk?.close());
  prepare(home);
  const { createDesk } = require("../core/desk.cjs");
  const data = path.join(home, "data"),
    temp = path.join(home, "tmp");
  fs.mkdirSync(temp, { recursive: true });
  const events = [];
  const create = () => createDesk({
    data,
    temp,
    base: path.join(__dirname, ".."),
    emit: (event, value) => events.push({ event, value }),
    ask: answer,
    home,
    env: { HOME: home, PATH: process.env.PATH, SHELL: "/bin/sh" },
    version: "test",
  });
  desk = create();
  function restart() {
    desk.close();
    desk = create();
    desk.begin();
    return desk;
  }
  return { desk, events, data, home, restart };
}

module.exports = { fakeHome, fakeAgy, fakeClaude, fakeLog, until, makeDesk, install };

module.exports.modelFixtures = (home) => {
  const dir = path.join(home, ".codex");
  fs.mkdirSync(dir);
  const models = ["gpt-6-luna", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.3-astra"].map(slug => ({ slug, visibility: "list" }));
  fs.writeFileSync(path.join(dir, "models_cache.json"), JSON.stringify({ models }));
  install(home, "codex", "#!/bin/sh\nexit 1\n");
  install(home, "agy", "#!/bin/sh\n[ \"$1\" = models ] || exit 1\nprintf 'gemini-4-neon-low\\tNeon Low\\ngemini-4-neon-high\\tNeon High\\n'\n");
};

module.exports.closeProfile = (home) => {
  assertPrivate();
  const file = path.join(home, "data/daemon.json");
  if (fs.existsSync(file)) {
    const { pid } = JSON.parse(fs.readFileSync(file));
    if (!Number.isSafeInteger(pid) || pid <= 1) throw Error("Invalid fixture PID");
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 100 && fs.existsSync(file); i++) Atomics.wait(wait, 0, 0, 20);
    if (fs.existsSync(file)) throw Error("Fixture daemon did not finish shutdown");
  }
  const cleanup = `
    n=0
    while kill -0 "$1" 2>/dev/null; do
      n=$((n+1))
      [ "$n" -lt 300 ] || exit 1
      /bin/sleep 0.1
    done
    [ "$(/usr/bin/stat -f %i "$2")" = "$3" ] && /bin/rm -rf -- "$2"
  `;
  require("node:child_process").spawn("/bin/sh",
    ["-c", cleanup, "cleanup", String(process.pid), home, String(fs.statSync(home).ino)],
    { cwd: "/private/tmp", stdio: "ignore", detached: true, env: { PATH: "/usr/bin:/bin" } }
  ).unref();

  function assertPrivate() {
    if (!/^\/private\/tmp\/bs-v2-[\w-]{6}$/.test(home) || fs.realpathSync(home) !== home ||
        fs.statSync(home).mode & 0o077 || process.env.BLACKSEAL_DATA !== path.join(home, "data"))
      throw Error("Expected a private test profile");
  }
};
