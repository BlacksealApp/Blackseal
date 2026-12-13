// A fixed local code-signing identity for Blackseal builds.
//
// macOS remembers privacy grants (Desktop, microphone, Accessibility) and keychain access
// (the Blackseal Safe Storage key) per app signature. Ad-hoc signatures differ on every
// build, so after each update macOS treated Blackseal as a new app and asked again,
// including for the login password. Signing every build with this one identity keeps
// the app's identity the same, so each grant is asked for once.
//
// The identity is a self-signed certificate created once in the login keychain. It never
// leaves this Mac and is only good for signing code here.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

export const NAME = "Blackseal Local Signing";
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

// SHA-1 of the identity's certificate, or null. Lists untrusted identities too.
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

// Creates the identity in the login keychain if it isn't there yet.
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
    // The system LibreSSL writes a PKCS#12 file the keychain can import.
    const openssl = "/usr/bin/openssl";
    run(openssl, [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650",
      "-keyout", key, "-out", cert, "-config", conf,
    ]);
    run(openssl, [
      "pkcs12", "-export", "-inkey", key, "-in", cert,
      "-name", NAME, "-out", p12, "-passout", "pass:" + pass,
    ]);
    const keychain = path.join(os.homedir(), "Library/Keychains/login.keychain-db");
    // -T lets codesign use the key without asking each build.
    run("security", ["import", p12, "-k", keychain, "-P", pass, "-T", "/usr/bin/codesign"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const made = identity();
  if (!made) throw Error("Couldn't create the " + NAME + " identity.");
  return made;
}

// Signs the bundle with the fixed identity, or ad hoc if it can't be created.
export function sign(bundle) {
  let id = null;
  try {
    id = ensureIdentity();
  } catch (e) {
    console.warn("Signing ad hoc: " + e.message);
  }
  execFileSync("codesign", ["--force", "--deep", "--sign", id || "-", bundle], {
    stdio: "inherit",
  });
  return id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(ensureIdentity());
