const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  crypto = require("node:crypto"),
  cp = require("node:child_process");

const run = (command, args, env = process.env) => cp.execFileSync(command, args, { stdio: "inherit", env });
const digest = (files) => {
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    hash.update(file);
    hash.update(fs.readFileSync(file));
  }
  return hash.digest("hex");
};
const swiftTarget = process.arch === "arm64" ? "arm64-apple-macos12.0" : "x86_64-apple-macos12.0";
const buildSwift = (cacheDir, name, inputs, args) => {
  const out = path.join("build", name);
  const key = digest(inputs) + ":" + swiftTarget;
  const cached = path.join(cacheDir, name);
  const stamp = path.join(cacheDir, name + ".sha256");
  if (fs.existsSync(cached) && fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8").trim() === key) {
    fs.copyFileSync(cached, out);
    fs.chmodSync(out, 0o755);
    return;
  }
  run("swiftc", ["-target", swiftTarget, ...args]);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.copyFileSync(out, cached);
  fs.writeFileSync(stamp, key);
};

if (process.env.SKIP_ICONS !== "1") run(process.execPath, ["scripts/icons.mjs"]);
fs.mkdirSync("build", { recursive: true });
const targetDir = process.env.CARGO_TARGET_DIR || "target";
const cacheDir = path.join(targetDir, "helpers-cache");
if (process.platform === "darwin") {
  buildSwift(cacheDir, "search", ["native/Search.swift"], ["-O", "native/Search.swift", "-o", "build/search"]);
  buildSwift(cacheDir, "control", ["native/Control.swift"], ["-O", "native/Control.swift", "-o", "build/control"]);
  const plist = ["-sectcreate", "__TEXT", "__info_plist", "native/Dictation.plist"].flatMap((part) => ["-Xlinker", part]);
  buildSwift(cacheDir, "dictation", ["native/Dictation.swift", "native/Dictation.plist"], ["-O", "native/Dictation.swift", "-o", "build/dictation", ...plist]);
}

if (process.env.SKIP_CARGO !== "1") {
  const exe = process.platform === "win32" ? "cargo.exe" : "cargo";
  const bin = process.platform === "win32" ? "blackseal.exe" : "blackseal";
  const folder = [...(process.env.PATH || "").split(path.delimiter), path.join(os.homedir(), ".cargo/bin")].find((dir) => fs.existsSync(path.join(dir, exe)));
  if (!folder) throw Error("Install Rust from https://rustup.rs to build Blackseal.");
  run(path.join(folder, exe), ["build", "--release", "--locked", "-p", "blackseal", "--target-dir", targetDir], {
    ...process.env,
    PATH: folder + path.delimiter + (process.env.PATH || ""),
  });
  fs.rmSync(path.join("build", bin), { force: true });
  fs.copyFileSync(path.join(targetDir, "release", bin), path.join("build", bin));
}
