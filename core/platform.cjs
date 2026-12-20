const cp = require("node:child_process"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  crypto = require("node:crypto"),
  { promisify } = require("node:util");

const WINDOWS = process.platform === "win32";
const PIPE_NOTE = ".pipe";
const UUID = /^[0-9a-f-]{36}$/;
const RUNNABLE = [".exe", ".com", ".cmd", ".bat"];
const BATCH = /\.(cmd|bat)$/i;
const SHIM = /"%(?:~dp0|dp0%)\\?([^"%]+\.(?:js|cjs|mjs|exe))"\s+%\*/i;

const variable = (env, name) => {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key && env[key];
};
function withPath(env, value) {
  const out = { ...env };
  for (const key of Object.keys(out)) if (key.toUpperCase() === "PATH") delete out[key];
  out.PATH = value;
  return out;
}

function socketAddress(file, windows = WINDOWS) {
  if (!windows) return file;
  const note = file + PIPE_NOTE;
  try {
    fs.writeFileSync(note, crypto.randomUUID(), { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const id = fs.readFileSync(note, "utf8").trim();
  if (!UUID.test(id)) throw Error("Blackseal's connection file is damaged: " + note);
  return "\\\\.\\pipe\\blackseal-" + id;
}
function socketsIn(dir, windows = WINDOWS) {
  const ending = windows ? ".sock" + PIPE_NOTE : ".sock";
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(ending))
    .map((f) => socketAddress(path.join(dir, windows ? f.slice(0, -PIPE_NOTE.length) : f), windows));
}
const tempRoot = (windows = WINDOWS) => (windows ? os.tmpdir() : "/tmp");

function toolFolders({ home, env = process.env, windows = WINDOWS }) {
  const inherited = (variable(env, "PATH") || "").split(windows ? ";" : ":").filter(Boolean);
  if (!windows)
    return [
      home + "/.local/bin",
      home + "/.npm-global/bin",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      ...inherited,
      "/usr/bin",
      "/bin",
    ];
  const under = (name, ...rest) => {
    const root = variable(env, name);
    return root ? [path.join(root, ...rest)] : [];
  };
  return [
    path.join(home, ".local", "bin"),
    ...under("APPDATA", "npm"),
    ...under("LOCALAPPDATA", "Programs", "OpenAI", "Codex", "bin"),
    ...under("LOCALAPPDATA", "agy", "bin"),
    ...under("LOCALAPPDATA", "Microsoft", "WinGet", "Links"),
    ...inherited,
    ...under("LOCALAPPDATA", "pnpm"),
    ...under("LOCALAPPDATA", "Volta", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, "scoop", "shims"),
    ...under("ProgramFiles", "nodejs"),
    ...under("ProgramFiles", "Git", "cmd"),
    ...under("ProgramFiles", "GitHub CLI"),
  ];
}
function foldersFrom(text, env = process.env) {
  const value = /^\s+Path\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/im.exec(text)?.[1] || "";
  return value
    .split(";")
    .map((dir) => dir.replace(/%([^%]+)%/g, (all, name) => variable(env, name) ?? all).replace(/^"|"$/g, ""))
    .filter(Boolean);
}
function registryFolders(env = process.env) {
  const keys = ["HKCU\\Environment", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"];
  return keys.flatMap((key) => {
    try {
      return foldersFrom(
        cp.execFileSync("reg.exe", ["query", key, "/v", "Path"], { encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }),
        env,
      );
    } catch {
      return [];
    }
  });
}
function runnable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
function locate(name, folders, windows = WINDOWS) {
  const names = !windows || RUNNABLE.includes(path.extname(name).toLowerCase()) ? [name] : RUNNABLE.map((e) => name + e);
  for (const dir of folders)
    for (const n of names) {
      const file = path.join(dir, n);
      if (runnable(file)) return file;
    }
}

const defaultShell = (env, windows = WINDOWS) => (windows ? "powershell.exe" : env.SHELL || "/bin/zsh");
function shellCommand(command, windows = WINDOWS) {
  if (!windows) return { exe: "/bin/zsh", args: ["-lc", command], options: {} };
  return {
    exe: variable(process.env, "ComSpec") || "cmd.exe",
    args: ["/d", "/s", "/c", '"' + command + '"'],
    options: { windowsVerbatimArguments: true },
  };
}

function shimTarget(file, folders) {
  const dir = path.dirname(file),
    name = path.basename(file).replace(BATCH, "").toLowerCase();
  let script = ["npm", "npx"].includes(name) && path.join(dir, "node_modules", "npm", "bin", name + "-cli.js");
  if (!script || !fs.existsSync(script)) {
    const found = SHIM.exec(fs.readFileSync(file, "utf8"));
    script = found && path.join(dir, ...found[1].split("\\"));
  }
  if (!script || !fs.existsSync(script)) return null;
  if (/\.exe$/i.test(script)) return { exe: script, before: [] };
  const node = locate("node.exe", [dir, ...folders], true);
  return node ? { exe: node, before: [script] } : null;
}
function batchArgument(text) {
  const quoted = '"' + String(text).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1") + '"';
  const escape = (s) => s.replace(/[()\][%!^"`<>&|;, *?]/g, "^$&");
  return escape(escape(quoted));
}
function target(exe, args = [], env = process.env, windows = WINDOWS) {
  if (!windows) return { exe, args, options: {} };
  const folders = (variable(env, "PATH") || "").split(";").filter(Boolean);
  const file = /[\\/]/.test(exe) ? exe : locate(exe, folders, true) || exe;
  if (!BATCH.test(file)) return { exe: file, args, options: {} };
  const shim = shimTarget(file, folders);
  if (shim) return { exe: shim.exe, args: [...shim.before, ...args], options: {} };
  if (args.some((a) => /[\r\n]/.test(a)))
    throw Error("Windows can't pass these instructions to " + path.basename(file) + ". Install its .exe version.");
  const line = [file.replace(/[()\][%!^"`<>&|;, *?]/g, "^$&"), ...args.map(batchArgument)].join(" ");
  return shellCommand(line, true);
}

function stopTree(pid, fallback = () => {}) {
  cp.spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" }).on("error", fallback);
}
function stopGroup(child) {
  if (WINDOWS) stopTree(child.pid);
  else process.kill(-child.pid, "SIGTERM");
}
function spawn(exe, args, options = {}) {
  if (!WINDOWS) return cp.spawn(exe, args, options);
  const t = target(exe, args, options.env);
  const child = cp.spawn(t.exe, t.args, { windowsHide: true, ...options, ...t.options });
  const end = child.kill.bind(child);
  child.kill = (signal) => {
    if (signal === 0 || !child.pid) return end(signal);
    if (child.exitCode !== null || child.signalCode) return false;
    stopTree(child.pid, () => end());
    return (child.killed = true);
  };
  return child;
}
function execFile(exe, args, options, done) {
  if (!WINDOWS) return cp.execFile(exe, args, options, done);
  const t = target(exe, args, options.env);
  return cp.execFile(t.exe, t.args, { windowsHide: true, ...options, ...t.options }, done);
}
execFile[promisify.custom] = (exe, args, options = {}) =>
  new Promise((resolve, reject) =>
    execFile(exe, args, options, (error, stdout, stderr) =>
      error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }),
    ),
  );
function terminalTarget({ exe, args, env, options }, windows = WINDOWS) {
  if (!windows) return { exe, args };
  const t = options ? { exe, args, options } : target(exe, args, env, true);
  return { exe: t.exe, args: t.options.windowsVerbatimArguments ? t.args.join(" ") : t.args };
}

const STAY_AWAKE =
  "$k = Add-Type -PassThru -Name Power -Namespace Blackseal -MemberDefinition " +
  "'[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'; " +
  "[void]$k::SetThreadExecutionState([uint32]2147483649); Wait-Process -Id ";
function awakeCommand(pid, windows = WINDOWS) {
  if (!windows) return { exe: "/usr/bin/caffeinate", args: ["-i", "-w", String(pid)] };
  const encoded = Buffer.from(STAY_AWAKE + pid, "utf16le").toString("base64");
  return { exe: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded] };
}

function computerNote(windows = WINDOWS, version = os.version()) {
  const here = "Blackseal's background service runs on this computer, and so do you: your files, commands and apps are the ones here, not those on the user's other devices.";
  return windows
    ? `You run on a Windows PC (${version}). ${here} Use Windows paths and commands. Blackseal can't control the mouse, keyboard or other apps on Windows, and Mac apps and macOS features don't exist here, so never offer them.`
    : `You run on a Mac. ${here}`;
}
const liveBlur = (windows = WINDOWS, release = os.release()) => windows && Number(release.split(".")[2]) >= 22621;
function claudeDesktopConfig({ home, env = process.env, windows = WINDOWS }) {
  const root = windows
    ? variable(env, "APPDATA") || path.join(home, "AppData", "Roaming")
    : path.join(home, "Library/Application Support");
  return path.join(root, "Claude", "claude_desktop_config.json");
}

module.exports = {
  WINDOWS,
  awakeCommand,
  claudeDesktopConfig,
  computerNote,
  defaultShell,
  execFile,
  foldersFrom,
  liveBlur,
  locate,
  registryFolders,
  shellCommand,
  socketAddress,
  socketsIn,
  spawn,
  stopGroup,
  target,
  tempRoot,
  terminalTarget,
  toolFolders,
  withPath,
};
