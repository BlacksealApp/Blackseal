import { mock } from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const review = process.argv.includes("--review");
const out = fs.mkdtempSync("/private/tmp/bs-package-");
process.argv = [process.execPath, process.argv[1], "--out", out];
let bundle;
mock.module("../scripts/signing.mjs", {
  exports: {
    sign(file) {
      assert.ok(fs.realpathSync(file).startsWith(out + "/"));
      bundle = file;
      if (review) {
        const root = path.join(file, "Contents/Resources/app");
        const manifest = path.join(root, "package.json");
        const pkg = JSON.parse(fs.readFileSync(manifest));
        fs.writeFileSync(manifest, JSON.stringify({ ...pkg, main: "test/v2-review.cjs", productName: "Blackseal Review" }));
        fs.mkdirSync(path.join(root, "test"));
        for (const name of ["fakes.cjs", "v2-provider.cjs", "v2-review.cjs"]) fs.copyFileSync("test/" + name, path.join(root, "test", name));
        fs.writeFileSync(path.join(root, "update.json"), "{}");
        for (const [key, value] of Object.entries({ CFBundleIdentifier: "dev.blackseal.review", CFBundleDisplayName: "Blackseal Review" })) {
          execFileSync("/usr/bin/plutil", ["-replace", key, "-string", value, path.join(file, "Contents/Info.plist")]);
        }
      }
      execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", file]);
    },
  },
});
await import("../scripts/package.mjs");
assert.ok(bundle);
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
const plist = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path.join(bundle, "Contents/Info.plist")]));
for (const permission of ["Accessibility", "Microphone", "SpeechRecognition"]) {
  assert.ok(plist["NS" + permission + "UsageDescription"], permission);
}
const icon = path.join(bundle, "Contents/Resources", plist.CFBundleIconFile);
assert.ok(fs.readFileSync(icon).equals(fs.readFileSync("build/Blackseal.icns")));
const root = path.join(bundle, "Contents/Resources/app");
for (const name of ["core/main.cjs", "core/daemon.cjs", "ui/index.html", "update.json"]) {
  assert.ok(fs.statSync(path.join(root, name)).isFile(), name);
}
for (const name of ["build/control", "build/dictation", "build/glass.node", "node_modules/node-pty/prebuilds/darwin-" + process.arch + "/spawn-helper"]) {
  fs.accessSync(path.join(root, name), fs.constants.X_OK);
}
const { ICONS } = await import(pathToFileURL(path.join(root, "ui/js/icons.js")));
assert.ok(ICONS.star);
console.log("Verified temporary ad hoc bundle, native helpers and generated icons");

if (review) {
  const target = path.join(out, "Blackseal Review.app");
  fs.renameSync(bundle, target);
  const log = execFileSync(path.join(target, "Contents/MacOS/Blackseal"), ["--verify-review"], { encoding: "utf8", timeout: 35000 });
  assert.match(log, /Review profile, guarded updater, chat, question and delivery passed/);
  const profile = log.match(/Verification profile (\/private\/tmp\/bs-v2-[\w-]{6})\s/)?.[1];
  assert.ok(profile);
  for (let n = 0; n < 100 && fs.existsSync(profile); n++)
    await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(!fs.existsSync(profile), "Review profile survived process exit");
  console.log("Review profile removed after exit", target);
}
