const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const hash = value => createHash("sha256").update(value).digest("hex");
const stamp = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
const bytes = 4096;

const unit = (text, i) => {
  const code = text.charCodeAt(i);
  return code === 962 ? 963 : code;
};

function grams(text, bits, add) {
  for (let i = 2; i < text.length; i++) {
    const key = Math.imul((unit(text, i - 2) * 257 + unit(text, i - 1)) * 257 + unit(text, i), 2654435761) >>> 17;
    const mask = 1 << (key & 7);
    if (add) bits[key >> 3] |= mask;
    else if (!(bits[key >> 3] & mask)) return false;
  }
  return true;
}

function index(dir, scope, files) {
  if (!dir) return;
  const file = path.join(dir, hash("sigma\0" + scope) + ".json");
  const allowed = new Set(Array.from(files, hash));
  const rows = new Map();
  let dirty = false;
  try {
    if (!fs.lstatSync(dir).isDirectory()) return;
    if (fs.lstatSync(file).isFile() && fs.statSync(file).size <= 24000000) {
      for (const [key, version, data, check] of JSON.parse(fs.readFileSync(file, "utf8"))) {
        if (allowed.has(key) && hash(key + version + data) === check && Buffer.byteLength(data, "base64") === bytes)
          rows.set(key, [version, data, check]);
        else dirty = true;
      }
    }
  } catch {}
  return {
    accepts(name, version, words, load) {
      const key = hash(name);
      let bits;
      if (rows.get(key)?.[0] === version) bits = Buffer.from(rows.get(key)[1], "base64");
      else {
        if (!load) return;
        const texts = load();
        if (!texts) return false;
        bits = Buffer.alloc(bytes);
        for (const text of texts) grams(text.toLowerCase(), bits, true);
        const data = bits.toString("base64");
        rows.set(key, [version, data, hash(key + version + data)]);
        dirty = true;
      }
      const contains = word => grams(word, bits, false);
      return typeof words === "function" ? words(contains) : words.every(contains);
    },
    flush() {
      if (!dirty) return;
      const tmp = file + "." + randomUUID();
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (!fs.lstatSync(dir).isDirectory()) return;
        const data = Array.from(rows, ([key, row]) => [key, ...row]).slice(-4000);
        fs.writeFileSync(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch {
        try { fs.unlinkSync(tmp); } catch {}
      }
    },
  };
}

module.exports = { index, stamp };
