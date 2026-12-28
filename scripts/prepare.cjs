const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process");

const run = (command, args, env = process.env) => cp.execFileSync(command, args, { stdio: "inherit", env });
run(process.execPath, ["scripts/icons.mjs"]);
fs.mkdirSync("build", { recursive: true });
if (process.platform === "darwin") {
  run("swiftc", ["-O", "native/Search.swift", "-o", "build/search"]);
  run("swiftc", ["-O", "native/Control.swift", "-o", "build/control"]);
  const plist = ["-sectcreate", "__TEXT", "__info_plist", "native/Dictation.plist"].flatMap((part) => ["-Xlinker", part]);
  run("swiftc", ["-O", "native/Dictation.swift", "-o", "build/dictation", ...plist]);
}

const exe = process.platform === "win32" ? "cargo.exe" : "cargo";
const bin = process.platform === "win32" ? "blackseal.exe" : "blackseal";
const folder = [...(process.env.PATH || "").split(path.delimiter), path.join(os.homedir(), ".cargo/bin")].find((dir) => fs.existsSync(path.join(dir, exe)));
if (!folder) throw Error("Install Rust from https://rustup.rs to build Blackseal.");
const targetDir = process.env.CARGO_TARGET_DIR || "target";
run(path.join(folder, exe), ["build", "--release", "--locked", "-p", "blackseal", "--target-dir", targetDir], {
  ...process.env,
  PATH: folder + path.delimiter + (process.env.PATH || ""),
});
fs.rmSync(path.join("build", bin), { force: true });
fs.copyFileSync(path.join(targetDir, "release", bin), path.join("build", bin));
