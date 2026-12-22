require("../scripts/strip.cjs");
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const platform = require("../core/platform.cjs");
const { environment } = require("../core/env.cjs");

const folder = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "platform-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (file, text = "") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
  return file;
};
const SHIM = (script) => `@ECHO off\r\nSET dp0=%~dp0\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\${script}" %*\r\n`;

test("macOS keeps its sockets, shell and arguments", () => {
  assert.equal(platform.socketAddress("/tmp/a/daemon.sock", false), "/tmp/a/daemon.sock");
  assert.deepEqual(platform.shellCommand("npm test", false), { exe: "/bin/zsh", args: ["-lc", "npm test"], options: {} });
  assert.deepEqual(platform.target("/bin/claude", ["a\nb"], {}, false), { exe: "/bin/claude", args: ["a\nb"], options: {} });
});

test("Windows gives each socket its own lasting random pipe", (t) => {
  const dir = folder(t), file = path.join(dir, "daemon.sock");
  const first = platform.socketAddress(file, true);
  assert.match(first, /^\\\\\.\\pipe\\blackseal-[0-9a-f-]{36}$/);
  assert.equal(platform.socketAddress(file, true), first);
  assert.notEqual(platform.socketAddress(path.join(dir, "desk.sock"), true), first);
  assert.equal(platform.socketsIn(dir, true).length, 2);
  assert.ok(platform.socketsIn(dir, true).includes(first));
  fs.writeFileSync(file + ".pipe", "");
  assert.throws(() => platform.socketAddress(file, true), /damaged/);
});

test("Windows finds programs by extension and skips npm's shell scripts", (t) => {
  const dir = folder(t), npm = path.join(dir, "roaming", "npm");
  put(path.join(npm, "codex"));
  const codex = put(path.join(npm, "codex.cmd"));
  const claude = put(path.join(dir, ".local", "bin", "claude.exe"));
  const env = environment({ data: dir, home: dir, env: { Path: "", AppData: path.join(dir, "roaming") }, windows: true });
  assert.equal(env.binary("codex"), codex);
  assert.equal(env.binary("claude"), claude);
  assert.equal(env.shell, "powershell.exe");
  const cli = env.cli();
  assert.equal("Path" in cli, false);
  assert.ok(cli.PATH.split(";").includes(npm));
});

test("Windows runs npm programs directly so multi-line instructions survive", (t) => {
  const dir = folder(t);
  const node = put(path.join(dir, "node.exe"));
  const script = put(path.join(dir, "node_modules", "codex", "bin", "codex.js"));
  const shim = put(path.join(dir, "codex.cmd"), SHIM("node_modules\\codex\\bin\\codex.js"));
  const args = ["-c", 'say "hi"\nthen stop'];
  assert.deepEqual(platform.target(shim, args, {}, true), { exe: node, args: [script, ...args], options: {} });
  const npx = put(path.join(dir, "node_modules", "npm", "bin", "npx-cli.js"));
  put(path.join(dir, "npx.cmd"), "@ECHO OFF\r\n");
  assert.deepEqual(platform.target("npx", ["-y", "x"], { Path: dir }, true), { exe: node, args: [npx, "-y", "x"], options: {} });
  const own = put(path.join(dir, "node_modules", "tool", "tool.exe"));
  const direct = put(path.join(dir, "tool.cmd"), '@"%~dp0\\node_modules\\tool\\tool.exe" %*\r\n');
  assert.deepEqual(platform.target(direct, ["x"], {}, true), { exe: own, args: ["x"], options: {} });
});

test("Windows escapes arguments for other batch files and refuses line breaks", (t) => {
  const file = put(path.join(folder(t), "tool.cmd"), "@echo %1\r\n");
  const run = platform.target(file, ["a&calc"], {}, true);
  assert.equal(run.options.windowsVerbatimArguments, true);
  assert.deepEqual(run.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.ok(run.args[3].includes("a^^^&calc"));
  assert.throws(() => platform.target(file, ["a\nb"], {}, true), /\.exe version/);
});

test("Windows terminals receive shell commands untouched", () => {
  const shell = platform.shellCommand('npm test && echo "ok"', true);
  const run = platform.terminalTarget({ ...shell, env: {} }, true);
  assert.equal(run.args, '/d /s /c "npm test && echo "ok""');
});

function onWindows(script) {
  const setup = 'Object.defineProperty(process, "platform", { value: "win32" });';
  const out = require("node:child_process").execFileSync(process.execPath, ["-e", setup + script], { cwd: path.join(__dirname, ".."), encoding: "utf8" });
  return JSON.parse(out);
}

test("Windows shortcuts read as Ctrl, leave out dictation and have no clashes", () => {
  const got = onWindows(`
    const k = require("./core/keybinds.cjs");
    const combos = Object.values(k.DEFAULTS);
    console.log(JSON.stringify({ shown: k.format("Cmd+Shift+I"), dictate: "dictate" in k.DEFAULTS, same: combos.every((c) => k.normalize(c) === c), unique: new Set(combos).size === combos.length, sidebar: k.DEFAULTS.sidebar }));
  `);
  assert.deepEqual(got, { shown: "Ctrl+Shift+I", dictate: false, same: true, unique: true, sidebar: "Cmd+Alt+S" });
});

test("secret files are recognized with Windows separators", () => {
  const { isSecret } = require("../core/files.cjs");
  for (const file of ["C:\\app\\.env", "C:\\app\\.env.local", "/app/.env"]) assert.equal(isSecret(file), true, file);
  assert.equal(isSecret("C:\\app\\environment.md"), false);
});

test("the interface maps Ctrl to the main shortcut key on Windows", () => {
  const got = onWindows(`
    const root = { dataset: {}, classList: { toggle() {} } };
    global.window = { desk: { platform: "win32", action: () => new Promise(() => {}), listen() {} }, addEventListener() {} };
    global.document = { documentElement: root, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] };
    global.addEventListener = () => {};
    Object.defineProperty(global, "localStorage", { value: { getItem() {}, setItem() {} } });
    import("./ui/js/keys.js").then(async (k) => {
      const { baseName } = await import("./ui/js/format.js");
      const key = { code: "KeyK", ctrlKey: true, shiftKey: true };
      console.log(JSON.stringify({ combo: k.comboOf(key), shown: k.symbols("Cmd+Shift+K"), name: baseName("C:\\\\work\\\\app"), platform: root.dataset.platform }));
    });
  `);
  assert.deepEqual(got, { combo: "Cmd+Shift+K", shown: "Ctrl+Shift+K", name: "app", platform: "windows" });
});

test("tools installed while Blackseal is running are found from the registry and official folders", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bs-find-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const local = path.join(home, "Local");
  const put = (...parts) => {
    const file = path.join(...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "", { mode: 0o755 });
    return file;
  };
  const codex = put(local, "Programs", "OpenAI", "Codex", "bin", "codex.exe"),
    agy = put(local, "agy", "bin", "agy.exe"),
    late = path.join(home, "late");
  let listed = [];
  const env = require("../core/env.cjs").environment({ data: home, home, env: { LOCALAPPDATA: local, PATH: "" }, windows: true, registry: () => listed });
  assert.equal(env.binary("codex"), codex);
  assert.equal(env.binary("agy"), agy);
  assert.equal(env.binary("claude"), undefined);
  const claude = put(late, "claude.exe");
  listed = [late];
  env.recheck();
  assert.equal(env.binary("claude"), claude);
  assert.ok(env.cli().PATH.split(";").includes(late));
  assert.deepEqual(platform.foldersFrom("\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %LocalAppData%\\x;C:\\My Tools;\r\n", { LOCALAPPDATA: "C:\\L" }), ["C:\\L\\x", "C:\\My Tools"]);
});

test("agents are told which computer they run on", () => {
  const pc = platform.computerNote(true, "Windows 11 Pro");
  assert.match(pc, /Windows PC \(Windows 11 Pro\)/);
  assert.match(pc, /can't control the mouse/);
  const mac = platform.computerNote(false);
  assert.match(mac, /You run on a Mac/);
  assert.doesNotMatch(mac, /Windows/);
});

test("live blur is only used on Windows versions that draw it", () => {
  const { liveBlur } = require("../core/platform.cjs");
  for (const [windows, release, expected] of [
    [true, "10.0.26100", true],
    [true, "10.0.22621", true],
    [true, "10.0.22000", false],
    [true, "10.0.19045", false],
    [false, "27.2.0", false],
  ]) assert.equal(liveBlur(windows, release), expected, release);
});
