import { mock } from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const out = fs.mkdtempSync("/private/tmp/bs-package-");
process.argv = [process.execPath, process.argv[1], "--out", out];
let bundle;
mock.module("../scripts/signing.mjs", {
  exports: {
    sign(file) {
      assert.ok(fs.realpathSync(file).startsWith(out + "/"));
      bundle = file;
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
for (const name of ["build/control", "build/dictation", "node_modules/node-pty/prebuilds/darwin-" + process.arch + "/spawn-helper"]) {
  fs.accessSync(path.join(root, name), fs.constants.X_OK);
}
const { ICONS } = await import(pathToFileURL(path.join(root, "ui/js/icons.js")));
assert.ok(ICONS.star);
console.log("Verified temporary ad hoc bundle, native helpers and generated icons");
