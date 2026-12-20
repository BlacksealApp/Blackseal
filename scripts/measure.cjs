const cp = require("node:child_process"),
  fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");

const app = path.resolve(process.argv[2] || "/Applications/Blackseal.app");
const seconds = Number(process.argv[3]) || 10;
const run = (command, ...args) => cp.execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 << 20 });
const UNIT = { B: 1 / 1048576, K: 1 / 1024, M: 1, G: 1024 };
const megabytes = (text) => parseFloat(text) * (UNIT[text.replace(/[\d.+-]/g, "")[0]] || 0);
const round = (n) => Math.round(n * 10) / 10;

function kindOf(command) {
  if (/bridge\.cjs|blackseal bridge/.test(command)) return "bridges";
  if (/mcp-private\.cjs/.test(command)) return "private servers";
  if (/^Blackseal agents|daemon/.test(command)) return "service";
  return "window";
}

function live() {
  const kinds = new Map();
  for (const line of run("ps", "-axo", "pid=,command=").split("\n")) {
    const [, pid, command] = line.match(/^\s*(\d+)\s+(.*)$/) || [];
    if (command?.startsWith(app + "/") || /^Blackseal agents/.test(command)) kinds.set(pid, kindOf(command));
  }
  const totals = {};
  const sample = run("top", "-l", "2", "-s", String(seconds), "-stats", "pid,cpu,mem").split(/^PID.*$/m).at(-1);
  for (const line of sample.split("\n")) {
    const [pid, cpu, memory] = line.trim().split(/\s+/);
    const kind = kinds.get(pid);
    if (!kind) continue;
    const t = (totals[kind] ||= { processes: 0, "CPU, % of a core": 0, "memory, MB": 0 });
    t.processes++;
    t["CPU, % of a core"] = round(t["CPU, % of a core"] + Number(cpu));
    t["memory, MB"] = round(t["memory, MB"] + megabytes(memory));
  }
  return totals;
}

async function bridge(command, args, env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-measure-"));
  const ticket = path.join(dir, "ticket");
  fs.writeFileSync(ticket, "{}");
  const times = [];
  let memory;
  for (let n = 0; n < 10; n++) {
    const from = performance.now();
    const child = cp.spawn(command, [...args, ticket], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.write('{"id":1,"method":"ping"}\n');
    await new Promise((done, fail) => child.once("error", fail).stdout.once("data", done));
    times.push(performance.now() - from);
    if (n === 9) memory = megabytes(run("top", "-l", "1", "-pid", String(child.pid), "-stats", "mem").trim().split("\n").at(-1).trim());
    child.stdin.end();
    await new Promise((done) => child.once("close", done));
  }
  fs.rmSync(dir, { recursive: true });
  return { "first answer, ms": round(times.sort((a, b) => a - b)[5]), "memory, MB": round(memory) };
}

(async () => {
  const inside = path.join(app, "Contents/Resources/app"),
    main = path.join(app, "Contents/MacOS/Blackseal");
  const script = path.join(inside, "core/bridge.cjs");
  const built = [path.join(inside, "build/blackseal"), path.join(__dirname, "../build/blackseal")].find((f) => fs.existsSync(f));
  console.log(app, "installed size", Math.round(run("du", "-sk", app).split("\t")[0] / 1024), "MB");
  console.table(live());
  console.table({
    ...(fs.existsSync(script) && { "JavaScript bridge": await bridge(main, [script], { ELECTRON_RUN_AS_NODE: "1" }) }),
    ...(built && { "Rust bridge": await bridge(built, ["bridge"], {}) }),
  });
})();
