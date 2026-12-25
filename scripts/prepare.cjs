const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process");

const run = (command, args, env = process.env) => cp.execFileSync(command, args, { stdio: "inherit", env });
run(process.execPath, ["scripts/icons.mjs"]);
if (process.platform !== "darwin") throw Error("Blackseal is built on a Mac.");

fs.mkdirSync("build", { recursive: true });
run("swiftc", ["-O", "native/Search.swift", "-o", "build/search"]);
run("swiftc", ["-O", "native/Control.swift", "-o", "build/control"]);
const plist = ["-sectcreate", "__TEXT", "__info_plist", "native/Dictation.plist"].flatMap((part) => ["-Xlinker", part]);
run("swiftc", ["-O", "native/Dictation.swift", "-o", "build/dictation", ...plist]);

const folder = [...process.env.PATH.split(":"), path.join(os.homedir(), ".cargo/bin")].find((dir) => fs.existsSync(path.join(dir, "cargo")));
if (!folder) throw Error("Install Rust from https://rustup.rs to build Blackseal.");
run(path.join(folder, "cargo"), ["build", "--release", "--locked", "-p", "blackseal", "--target-dir", "target"], {
  ...process.env,
  PATH: folder + ":" + process.env.PATH,
});
fs.rmSync("build/blackseal", { force: true });
fs.copyFileSync("target/release/blackseal", "build/blackseal");
