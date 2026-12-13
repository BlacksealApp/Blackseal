// Builds an ad-hoc signed Blackseal.app.
//   node scripts/package.mjs [--out DIR] [--source DIR --commit SHA --branch NAME] [--zip]
// Output goes to a fresh temporary folder unless --out is given; nothing is written to the
// checkout except the compiled helpers in build/. Use `npm run update` to install a build.
import { packager } from "@electron/packager";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { sign } from "./signing.mjs";

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const git = (...args) => {
  try {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
};
const out =
  opt("out") || fs.mkdtempSync(path.join(os.tmpdir(), "blackseal-build-"));
const stamp = {
  source: opt("source") || (fs.existsSync(".git") ? process.cwd() : undefined),
  commit: opt("commit") || git("rev-parse", "HEAD"),
  branch: opt("branch") || git("rev-parse", "--abbrev-ref", "HEAD"),
  version: JSON.parse(fs.readFileSync("package.json", "utf8")).version,
  builtAt: new Date().toISOString(),
};

execFileSync("swift", ["native/Icon.swift"], { stdio: "inherit" });
execFileSync("iconutil", ["-c", "icns", "build/Blackseal.iconset"], {
  stdio: "inherit",
});
const [dir] = await packager({
  dir: ".",
  asar: false,
  name: "Blackseal",
  out,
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
const bundle = path.join(dir, "Blackseal.app");
// Written before signing so the signature covers it. The app reads it to find its source.
fs.writeFileSync(
  path.join(bundle, "Contents/Resources/app/update.json"),
  JSON.stringify(stamp, null, 2) + "\n",
);
// One fixed identity, so macOS keeps Blackseal's permissions and keychain access across
// updates instead of asking again after every build (see scripts/signing.mjs).
sign(bundle);
if (argv.includes("--zip"))
  execFileSync(
    "ditto",
    [
      "-c",
      "-k",
      "--keepParent",
      bundle,
      path.join(out, "Blackseal-" + process.arch + ".zip"),
    ],
    { stdio: "inherit" },
  );
console.log(bundle);
