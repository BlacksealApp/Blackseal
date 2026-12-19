import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

export const NAME = "Blackseal Local Signing";
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

export function identity() {
  let out = "";
  try {
    out = run("security", ["find-identity", "-p", "codesigning"]);
  } catch {
    return null;
  }
  const line = out.split("\n").find((l) => l.includes('"' + NAME + '"'));
  return line?.match(/\b([0-9A-F]{40})\b/)?.[1] || null;
}

export function ensureIdentity() {
  const found = identity();
  if (found) return found;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-sign-"));
  try {
    const key = path.join(dir, "key.pem"),
      cert = path.join(dir, "cert.pem"),
      p12 = path.join(dir, "id.p12"),
      conf = path.join(dir, "cert.cnf"),
      pass = crypto.randomBytes(18).toString("hex");
    fs.writeFileSync(
      conf,
      [
        "[req]",
        "distinguished_name=dn",
        "x509_extensions=ext",
        "prompt=no",
        "[dn]",
        "CN=" + NAME,
        "[ext]",
        "basicConstraints=critical,CA:false",
        "keyUsage=critical,digitalSignature",
        "extendedKeyUsage=critical,codeSigning",
      ].join("\n"),
    );
    const openssl = "/usr/bin/openssl";
    run(openssl, [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650",
      "-keyout", key, "-out", cert, "-config", conf,
    ]);
    run(openssl, [
      "pkcs12", "-export", "-inkey", key, "-in", cert,
      "-name", NAME, "-out", p12, "-passout", "stdin",
    ], { input: pass + "\n", stdio: "pipe" });
    const keychain = path.join(os.homedir(), "Library/Keychains/login.keychain-db");
    fs.symlinkSync(keychain, path.join(dir, "login.keychain-db"));
    try {
      run("/usr/bin/security", ["-i"], {
        cwd: dir, stdio: "pipe",
        input: "import id.p12 -k ./login.keychain-db -P " + pass + " -T /usr/bin/codesign\n",
      });
    } catch {
      throw Error("Signing identity import failed.");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const made = identity();
  if (!made) throw Error("Couldn't create the " + NAME + " identity.");
  return made;
}

export function sign(bundle) {
  let id = null;
  try {
    id = ensureIdentity();
  } catch (e) {
    if (!process.argv.includes("--allow-adhoc")) throw e;
    console.warn("Signing ad hoc: " + e.message);
  }
  execFileSync("codesign", ["--force", "--deep", "--sign", id || "-", bundle], {
    stdio: "inherit",
  });
  return id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(ensureIdentity());
