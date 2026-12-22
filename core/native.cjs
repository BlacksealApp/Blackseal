const fs = require("node:fs"),
  path = require("node:path"),
  { execFile } = require("node:child_process"),
  { WINDOWS } = require("./platform.cjs");

const BUILT = path.join(__dirname, "../build/blackseal");
const MAX_ANSWER = 64 * 1024 * 1024;

const find = (data, built = BUILT) =>
  !WINDOWS && fs.existsSync(built) && !fs.existsSync(path.join(data, "no-rust")) ? built : null;

const chosen = (data) => fs.existsSync(path.join(data, "rust-service"));

const choose = (data, on) => {
  const file = path.join(data, "rust-service");
  if (on) fs.writeFileSync(file, "", { mode: 0o600 });
  else fs.rmSync(file, { force: true });
};

const service = (data, built) => (chosen(data) ? find(data, built) : null);

const ask = (program, command, request) =>
  new Promise((resolve, reject) => {
    const child = execFile(program, [command], { maxBuffer: MAX_ANSWER }, (error, out, complaint) => {
      if (complaint) console.error(complaint.trim());
      if (error) return reject(error);
      try {
        resolve(JSON.parse(out));
      } catch (bad) {
        reject(bad);
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(request));
  });

module.exports = { find, chosen, choose, service, ask };
