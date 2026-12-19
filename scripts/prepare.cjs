const fs = require("node:fs"),
  cp = require("node:child_process");
cp.execFileSync(process.execPath, ["scripts/icons.mjs"], { stdio: "inherit" });
fs.mkdirSync("build", { recursive: true });
fs.chmodSync(
  "node_modules/node-pty/prebuilds/darwin-" + process.arch + "/spawn-helper",
  0o755,
);
cp.execFileSync(
  "swiftc",
  ["-O", "native/Control.swift", "-o", "build/control"],
  { stdio: "inherit" },
);
cp.execFileSync(
  "swiftc",
  [
    "-O",
    "native/Dictation.swift",
    "-o",
    "build/dictation",
    "-Xlinker",
    "-sectcreate",
    "-Xlinker",
    "__TEXT",
    "-Xlinker",
    "__info_plist",
    "-Xlinker",
    "native/Dictation.plist",
  ],
  { stdio: "inherit" },
);
if (!fs.existsSync("node_modules/electron/dist/Electron.app"))
  cp.execFileSync(process.execPath, ["node_modules/electron/install.js"], {
    stdio: "inherit",
  });
