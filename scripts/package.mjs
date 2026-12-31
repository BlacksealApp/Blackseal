import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { ensureIdentity } from "./signing.mjs";

if (process.platform !== "darwin") throw Error("Blackseal is packaged on a Mac.");

const run = (cmd, args, env = {}) =>
  execFileSync(cmd, args, { stdio: "inherit", env: { ...process.env, ...env } });
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const option = (name) => {
  const at = process.argv.indexOf("--" + name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const live = !process.argv.includes("--preview");
const out = option("out") ? path.resolve(option("out")) : fs.mkdtempSync(path.join(os.tmpdir(), "blackseal-tauri-"));
const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
const { identifier: preview } = JSON.parse(fs.readFileSync("crates/app/tauri.conf.json", "utf8"));
const identifier = live ? "dev.blackseal.workspace" : preview;
const NAME = live ? "Blackseal" : "Blackseal Preview";
const HELPERS = ["blackseal", "desk", "control", "dictation", "search"];

const targetDir = process.env.CARGO_TARGET_DIR || "target";
const cacheDir = path.join(targetDir, "helpers-cache");
run(process.execPath, ["scripts/prepare.cjs"], { SKIP_CARGO: "1" });
run(
  "cargo",
  ["build", "--release", "--locked", "-p", "blackseal", "-p", "blackseal-app", "--features", "tauri/custom-protocol,tauri/macos-private-api", "--target-dir", targetDir],
  {
    PATH: path.join(os.homedir(), ".cargo/bin") + ":" + process.env.PATH,
    TAURI_CONFIG: JSON.stringify({ identifier }),
  },
);
fs.rmSync(path.join("build", "blackseal"), { force: true });
fs.copyFileSync(path.join(targetDir, "release", "blackseal"), path.join("build", "blackseal"));
const iconHash = crypto.createHash("sha256");
for (const file of ["ui/assets/icon.png", "native/Icon.swift"]) {
  iconHash.update(file);
  iconHash.update(fs.readFileSync(file));
}
const iconKey = iconHash.digest("hex");
const cachedIcns = path.join(cacheDir, "Blackseal.icns");
const iconStamp = path.join(cacheDir, "Blackseal.icns.sha256");
if (fs.existsSync(cachedIcns) && fs.existsSync(iconStamp) && fs.readFileSync(iconStamp, "utf8").trim() === iconKey) {
  fs.copyFileSync(cachedIcns, "build/Blackseal.icns");
} else {
  run("swift", ["native/Icon.swift"]);
  run("iconutil", ["-c", "icns", "build/Blackseal.iconset"]);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.copyFileSync("build/Blackseal.icns", cachedIcns);
  fs.writeFileSync(iconStamp, iconKey);
}

const bundle = path.join(out, live ? "Blackseal-darwin-" + process.arch : "", NAME + ".app");
const contents = path.join(bundle, "Contents");
const resources = path.join(contents, "Resources");
fs.rmSync(bundle, { recursive: true, force: true });
fs.mkdirSync(path.join(contents, "MacOS"), { recursive: true });
fs.mkdirSync(path.join(resources, "build"), { recursive: true });
fs.copyFileSync(path.join(targetDir, "release/blackseal-app"), path.join(contents, "MacOS/Blackseal"));
for (const name of HELPERS) fs.copyFileSync(path.join("build", name), path.join(resources, "build", name));
fs.copyFileSync("build/Blackseal.icns", path.join(resources, "Blackseal.icns"));

const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
save(path.join(resources, "package.json"), { name: "blackseal", version });
save(path.join(resources, "update.json"), {
  source: process.argv.includes("--public") ? "" : (option("source") ?? process.cwd()),
  commit: option("commit") || git("rev-parse", "HEAD"),
  branch: option("branch") || git("rev-parse", "--abbrev-ref", "HEAD"),
  version,
  builtAt: new Date().toISOString(),
});
const plist = path.join(contents, "Info.plist");
save(plist, {
  CFBundleDevelopmentRegion: "en",
  CFBundleDisplayName: NAME,
  CFBundleExecutable: "Blackseal",
  CFBundleIconFile: "Blackseal",
  CFBundleIdentifier: identifier,
  CFBundleInfoDictionaryVersion: "6.0",
  CFBundleName: NAME,
  CFBundlePackageType: "APPL",
  CFBundleShortVersionString: version,
  CFBundleVersion: version,
  LSApplicationCategoryType: "public.app-category.developer-tools",
  LSMinimumSystemVersion: "12.0",
  NSHighResolutionCapable: true,
  NSMicrophoneUsageDescription: "Use your microphone when you start dictation.",
  NSSpeechRecognitionUsageDescription: "Turn speech into editable text on this Mac.",
  NSAccessibilityUsageDescription: "Interact with native controls when you grant a terminal Mac control.",
});
run("plutil", ["-convert", "xml1", plist]);

const identity = process.argv.includes("--allow-adhoc") ? "-" : ensureIdentity();
for (const name of HELPERS)
  run("codesign", ["--force", "--sign", identity, path.join(resources, "build", name)]);
run("codesign", ["--force", "--sign", identity, bundle]);
run("codesign", ["--verify", "--strict", "--deep", bundle]);
if (process.argv.includes("--zip"))
  run("ditto", ["-c", "-k", "--keepParent", bundle, path.join(out, NAME.replace(" ", "-") + "-" + process.arch + ".zip")]);
if (process.argv.includes("--dmg")) {
  const dmg = path.join(out, NAME.replace(" ", "-") + "-" + process.arch + ".dmg");
  fs.rmSync(dmg, { force: true });
  run("hdiutil", ["create", "-volname", NAME, "-srcfolder", bundle, "-ov", "-format", "UDZO", dmg]);
}
console.log(bundle);
