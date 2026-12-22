const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");

const PROTOCOL = 1;

function fingerprint(base, program) {
  const hash = crypto.createHash("sha256");
  const files = fs
    .readdirSync(path.join(base, "core"))
    .filter((n) => /\.(cjs|json)$/.test(n))
    .sort()
    .map((n) => path.join(base, "core", n));
  for (const f of [...files, path.join(base, "ui/js/transcript.js"), ...(program ? [program] : [])]) hash.update(fs.readFileSync(f));
  return hash.digest("hex").slice(0, 16);
}

module.exports = { PROTOCOL, fingerprint };
