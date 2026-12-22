import { packager } from "@electron/packager";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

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
const arch = opt("arch") || "x64";
if (!["x64", "arm64"].includes(arch)) throw Error("Choose x64 or arm64.");
const out = path.resolve(opt("out") || fs.mkdtempSync(path.join(os.tmpdir(), "blackseal-windows-")));
const ICON = "ui/assets/icon.ico";
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: "inherit" });

function writeIcon(pictures, file) {
  const header = Buffer.alloc(6 + 16 * pictures.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pictures.length, 4);
  let offset = header.length;
  pictures.forEach(({ size, data }, n) => {
    const at = 6 + 16 * n;
    header[at] = header[at + 1] = size % 256;
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(data.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  fs.writeFileSync(file, Buffer.concat([header, ...pictures.map((p) => p.data)]));
}

run(process.execPath, "scripts/icons.mjs");
if (process.platform === "darwin") {
  fs.mkdirSync("build", { recursive: true });
  run("swift", "native/Icon.swift");
  const pictures = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256].map((size) => ({
    size,
    data: fs.readFileSync(`build/Blackseal.windows/${size}.png`),
  }));
  writeIcon(pictures, ICON);
}

const [dir] = await packager({
  dir: ".",
  asar: false,
  name: "Blackseal",
  out,
  platform: "win32",
  arch,
  overwrite: true,
  icon: ICON,
  win32metadata: { CompanyName: "Blackseal", FileDescription: "Blackseal", ProductName: "Blackseal" },
  ignore: [
    /^\/ui\/.*\.ts$/,
    /^\/tsconfig\.json$/,
    /^\/(dist|test|scripts|docs|native|crates|proofs|target|build|\.git)(\/|$)/,
    /^\/uploads-[^/]*(\/|$)/,
    /^\/design\/seal\.svg$/,
    /^\/node_modules\/node-pty\/prebuilds\/darwin-/,
    /\.(md|pdb)$/,
    /^\/(Cargo\.(toml|lock)|rust-toolchain\.toml)$/,
    /(^|\/)\.DS_Store$/,
  ],
});
const app = path.join(dir, "resources", "app");
for (const file of ["core/main.cjs", "core/platform.cjs", "ui/index.html", "ui/js/icons.js", `node_modules/node-pty/prebuilds/win32-${arch}/conpty.node`])
  if (!fs.existsSync(path.join(app, file))) throw Error("Build is missing " + file + ".");
const stamp = {
  commit: git("rev-parse", "HEAD"),
  branch: git("rev-parse", "--abbrev-ref", "HEAD"),
  version: JSON.parse(fs.readFileSync("package.json", "utf8")).version,
  builtAt: new Date().toISOString(),
};
fs.writeFileSync(path.join(app, "update.json"), JSON.stringify(stamp, null, 2) + "\n");
fs.copyFileSync("scripts/check-windows.mjs", path.join(dir, "check.mjs"));
fs.writeFileSync(
  path.join(dir, "Check Blackseal.cmd"),
  [
    "@echo off",
    'cd /d "%~dp0"',
    "set ELECTRON_RUN_AS_NODE=1",
    "Blackseal.exe check.mjs --providers Blackseal.exe",
    "echo.",
    "pause",
    "",
  ].join("\r\n"),
);
if (argv.includes("--zip")) {
  const zip = path.join(out, `Blackseal-windows-${arch}.zip`);
  fs.rmSync(zip, { force: true });
  if (process.platform === "darwin") run("ditto", "-c", "-k", "--norsrc", "--keepParent", dir, zip);
  else run(path.join(process.env.SystemRoot, "System32", "tar.exe"), "-a", "-c", "-f", zip, "-C", out, path.basename(dir));
}
console.log(dir);
