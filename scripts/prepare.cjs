const fs = require("node:fs"),
  cp = require("node:child_process");
cp.execFileSync(process.execPath, ["scripts/icons.mjs"], { stdio: "inherit" });
const MAC = process.platform === "darwin";
if (MAC) {
  fs.mkdirSync("build", { recursive: true });
  cp.execFileSync("swiftc", ["-O", "native/Search.swift", "-o", "build/search"], { stdio: "inherit" });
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
  const headers = [
    require("node:path").join(process.execPath, "../../include/node"),
    "/usr/local/include/node",
    "/opt/homebrew/include/node",
  ].find((dir) => fs.existsSync(dir + "/node_api.h"));
  if (!headers) throw Error("Node headers are missing. Reinstall Node with its include folder.");
  cp.execFileSync(
    "clang++",
    [
      "-std=c++20",
      "-fobjc-arc",
      "-O2",
      "-bundle",
      "-undefined",
      "dynamic_lookup",
      "-mmacosx-version-min=13.0",
      "-I" + headers,
      "-framework",
      "AppKit",
      "native/Glass.mm",
      "-o",
      "build/glass.node",
    ],
    { stdio: "inherit" },
  );
}
if (!fs.existsSync("node_modules/electron/dist/" + (MAC ? "Electron.app" : "electron.exe")))
  cp.execFileSync(process.execPath, ["node_modules/electron/install.js"], {
    stdio: "inherit",
  });
