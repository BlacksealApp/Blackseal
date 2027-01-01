import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { grade, promptFor, tasks } from "./tasks.mjs";
import { metrics, report, schedule, workerTimes } from "./score.mjs";

const digest = createHash("sha256")
  .update(readFileSync(new URL("./tasks.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n"))
  .digest("hex");
const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
const read = (file) => JSON.parse(readFileSync(file, "utf8"));

export function prepare(root, task) {
  mkdirSync(root);
  for (const [file, data] of Object.entries(tasks[task].files)) {
    const dest = join(root, file);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data);
  }
  const git = (...args) => execFileSync("git", args, { cwd: root });
  git("init", "-q");
  git("add", "-f", ".");
  git(
    "-c",
    "user.name=Benchmark",
    "-c",
    "user.email=bench@example.invalid",
    "-c",
    "core.hooksPath=.no-hooks",
    "commit",
    "--no-gpg-sign",
    "-qm",
    "Fixture",
  );
}

export async function run(dir, rounds, task, ask, log = console.log, swarm = false) {
  const config = join(dir, "setup.json");
  if (!existsSync(config)) {
    if (existsSync(dir)) throw Error("Choose a new results directory.");
    const plan = schedule(rounds, task, swarm);
    const setup = { suite: digest, date: new Date().toISOString(), rounds, task };
    if (swarm) setup.swarm = true;
    for (const field of [
      "Official CLI or IDE and version",
      "Blackseal version and routing",
      "Models, effort and cache state",
      "USD basis and price date (or unknown)",
    ]) {
      let value = "";
      while (!value) value = (await ask(field + " > ")).trim();
      setup[field] = value;
    }
    do {
      setup.limitSeconds = Number(await ask("Time limit per attempt in seconds > "));
    } while (!Number.isSafeInteger(setup.limitSeconds) || setup.limitSeconds < 1);
    mkdirSync(dir);
    save(config, { setup, plan });
  }
  const { setup, plan } = read(config);
  if (
    setup.suite !== digest ||
    JSON.stringify(plan) !== JSON.stringify(schedule(setup.rounds, setup.task, setup.swarm))
  )
    throw Error("Suite changed. Start a new directory.");
  const rows = [];
  const update = () => writeFileSync(join(dir, "report.md"), report(setup, plan, rows));
  for (const trial of plan) {
    const base = join(dir, trial.id);
    const done = base + ".json";
    const started = base + ".started.json";
    const checked = base + ".checked.json";
    const timed = setup.swarm && ["native", "swarm"].includes(trial.arm);
    if (existsSync(done)) {
      rows.push(read(done));
      continue;
    }
    if (!existsSync(checked)) {
      if (existsSync(started)) {
        const elapsed = (Date.now() - read(started).at) / 1000;
        save(checked, { result: "Interrupted", seconds: Math.max(0, elapsed) });
      } else {
        if (!existsSync(base)) prepare(base, trial.task);
        log(`\n${trial.id} · Open a clean ${trial.arm} session in ${base}`);
        if (timed)
          log("Use a lead plus at least two concurrent workers. Record worker time intervals relative to dispatch.");
        if ((await ask("Enter to start or q to pause > ")).trim() === "q") break;
        if (grade(base, trial.task, true) !== "pass") throw Error("Fixture changed before dispatch. Use a fresh run.");
        save(started, { at: Date.now() });
        const start = performance.now();
        log(promptFor(trial.task));
        const status = (await ask("Enter when finished or f for failure/timeout > ")).trim();
        const result = status ? "Failed or timed out" : grade(base, trial.task);
        const seconds = (performance.now() - start) / 1000;
        save(checked, { result: seconds > setup.limitSeconds ? "Timed out" : result, seconds });
      }
    }
    const outcome = read(checked);
    log(`${outcome.result} · ${outcome.seconds.toFixed(2)}s · Count the entire team. Use ? for each unknown.`);
    let usage;
    while (!usage) {
      const line = await ask("Agents retries interventions USD fresh cached output > ");
      try {
        usage = metrics(line);
      } catch (e) {
        log(e.message);
      }
    }
    if (timed) {
      while (usage.workers === undefined) {
        try {
          usage.workers = workerTimes(
            await ask("Worker intervals in ms from dispatch (w1:0-800 w2:200-900 or ?) > "),
            outcome.seconds,
          );
        } catch (e) {
          log(e.message);
        }
      }
    }
    const row = { ...trial, ...outcome, ...usage };
    save(done, row);
    rows.push(row);
    update();
  }
  update();
  log(readFileSync(join(dir, "report.md"), "utf8"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const [folder, rounds = "1", task = "all"] = args.filter((arg) => arg !== "--swarm");
  if (!folder || folder === "--help") {
    console.log(
      "npm run bench -- <new-folder> [rounds] [all|trace|rollout|audit] [--swarm]\nResume with the same folder. See docs/BENCHMARK.md.",
    );
  } else {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      await run(resolve(folder), Number(rounds), task, (q) => rl.question(q), console.log, args.includes("--swarm"));
    } finally {
      rl.close();
    }
  }
}
