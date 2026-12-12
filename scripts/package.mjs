import { packager } from "@electron/packager";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
execFileSync("swift", ["native/Icon.swift"], { stdio: "inherit" });
execFileSync("iconutil", ["-c", "icns", "build/Blackseal.iconset"], {
  stdio: "inherit",
});
const [dir] = await packager({
  dir: ".",
  asar: false,
  name: "Blackseal",
  out: "dist",
  platform: "darwin",
  arch: process.arch,
  overwrite: true,
  appBundleId: "dev.blackseal.workspace",
  icon: fs.existsSync("build/Blackseal.icns")
    ? "build/Blackseal.icns"
    : undefined,
  ignore: [/^\/(dist|test|scripts|\.git)(\/|$)/],
  osxSign: false,
  extendInfo: {
    NSMicrophoneUsageDescription:
      "Use your microphone when you start dictation.",
    NSSpeechRecognitionUsageDescription:
      "Turn speech into editable text on this Mac.",
    NSAccessibilityUsageDescription:
      "Interact with native controls when you grant a terminal Mac control.",
  },
});
const bundle = dir + "/Blackseal.app";
execFileSync("codesign", ["--force", "--deep", "--sign", "-", bundle], {
  stdio: "inherit",
});
execFileSync(
  "ditto",
  [
    "-c",
    "-k",
    "--keepParent",
    bundle,
    "dist/Blackseal-" + process.arch + ".zip",
  ],
  { stdio: "inherit" },
);
