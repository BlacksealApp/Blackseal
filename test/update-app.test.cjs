const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  cp = require("node:child_process"),
  readline = require("node:readline");

const ROOT = path.join(__dirname, "..");
const PARTS = ["scripts/updater.cjs", "scripts/update-window.cjs", "scripts/update-app.cjs"];

test("the Tauri app's update runs from the checkout, asks through the app and changes nothing when cancelled", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bs-update-app-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source"),
    remote = path.join(root, "remote.git"),
    target = path.join(root, "Blackseal.app"),
    resources = path.join(target, "Contents/Resources");
  const git = (...args) => cp.execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: source, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  for (const part of PARTS) fs.cpSync(path.join(ROOT, part), path.join(source, part), { recursive: true });
  fs.writeFileSync(path.join(source, "package.json"), '{"name":"blackseal"}\n');
  fs.mkdirSync(resources, { recursive: true });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "first");
  git("init", "-q", "--bare", "-b", "main", remote);
  git("remote", "add", "origin", remote);
  git("push", "-q", "-u", "origin", "main");
  const stamped = (commit) => fs.writeFileSync(path.join(resources, "update.json"), JSON.stringify({ source, commit }));
  async function update(answer) {
    const child = cp.spawn(process.execPath, [path.join(source, "scripts/update-app.cjs"), target, "1"], { stdio: ["pipe", "pipe", "inherit"] });
    const asked = [];
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      const { ask, quit } = JSON.parse(line);
      assert.equal(quit, undefined);
      if (!ask) return;
      asked.push([ask.message, ask.buttons]);
      child.stdin.write(answer + "\n");
    });
    const code = await new Promise((done) => child.once("close", done));
    return { code, asked };
  }
  stamped(git("rev-parse", "HEAD"));
  assert.deepEqual(await update(0), { code: 0, asked: [["Blackseal is up to date.", undefined]] });
  stamped("0".repeat(40));
  assert.deepEqual(await update(1), { code: 0, asked: [["Update Blackseal?", ["Update", "Cancel"]]] });
  fs.appendFileSync(path.join(source, "package.json"), "\n");
  assert.deepEqual(await update(0), { code: 0, asked: [["Blackseal can't update yet.", undefined]] });
});
