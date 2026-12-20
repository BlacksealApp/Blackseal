const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path"),
  { PassThrough } = require("node:stream"),
  { spawn } = require("node:child_process");

const CORE = path.join(__dirname, "../core");
const random = (seed) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const PIECES = ["a", "\u2028", "\u2029", "\u0085", "\r", "\n", '"', "\\", "\u2603", "\u{1F600}", "\0", " ", "{}"];
const textOf = (next) => Array.from({ length: Math.floor(next() * 8) }, () => PIECES[Math.floor(next() * PIECES.length)]).join("");
const NOISE = ["null", "", "7", '"x"', "true", "{", "[1", "\u2028"];

function cut(bytes, next) {
  const chunks = [];
  for (let at = 0; at < bytes.length; ) {
    const size = 1 + Math.floor(next() * 9);
    chunks.push(bytes.subarray(at, (at += size)));
  }
  return chunks;
}

test("any record survives any text, noise and chunking", async () => {
  const { records } = require("../core/wire.cjs");
  for (let seed = 1; seed <= 400; seed++) {
    const next = random(seed),
      sent = [],
      lines = [];
    for (let n = 0; n < 6; n++) {
      if (next() < 0.4) lines.push(NOISE[Math.floor(next() * NOISE.length)]);
      sent.push({ n, text: textOf(next) });
      lines.push(JSON.stringify(sent.at(-1)) + (next() < 0.2 ? "\r" : ""));
    }
    const stream = new PassThrough(),
      got = [];
    records(stream, (r) => got.push(r));
    const bytes = Buffer.from(lines.join("\n") + (next() < 0.5 ? "\n" : ""));
    for (const chunk of cut(bytes, next)) stream.write(chunk);
    stream.end();
    await new Promise((done) => stream.on("end", () => setImmediate(done)));
    assert.deepEqual(got, sent, "seed " + seed);
  }
});

test("backend code never splits records with the Node line reader", () => {
  const found = fs.readdirSync(CORE).filter((f) => /node:readline/.test(fs.readFileSync(path.join(CORE, f), "utf8")));
  assert.deepEqual(found, []);
});

const BRIDGES = { javascript: [process.execPath, path.join(CORE, "bridge.cjs")] };
const built = path.join(__dirname, "../build/blackseal");
if (fs.existsSync(built)) BRIDGES.rust = [built, "bridge"];

for (const [name, [command, ...args]] of Object.entries(BRIDGES))
  test(`the ${name} bridge answers every request once, whatever else arrives`, async () => {
    for (let seed = 1; seed <= 12; seed++) {
      const next = random(seed),
        lines = [],
        wanted = [];
      for (let id = 1; id <= 60; id++) {
        if (next() < 0.5) lines.push(NOISE[Math.floor(next() * NOISE.length)]);
        if (next() < 0.2) lines.push(JSON.stringify({ method: "notifications/x", params: null }));
        const method = ["ping", "initialize", "tools/list", "tools/call", "nope"][Math.floor(next() * 5)];
        const params = [undefined, null, 3, { name: "team", x: textOf(next) }, { protocolVersion: textOf(next) }][Math.floor(next() * 5)];
        lines.push(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        wanted.push(id);
      }
      const child = spawn(command, args, { env: { ...process.env, BLACKSEAL_TICKET: "" }, stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
      child.stdin.on("error", () => {});
      child.stdin.end(lines.join("\n") + "\n");
      const code = await new Promise((done) => child.on("close", done));
      const ids = out.split("\n").filter(Boolean).map((l) => JSON.parse(l).id);
      assert.deepEqual([code, ids.sort((a, b) => a - b)], [0, wanted], "seed " + seed);
    }
  });
