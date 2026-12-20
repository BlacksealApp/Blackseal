const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  net = require("node:net"),
  readline = require("node:readline");
const { spawn, spawnSync } = require("node:child_process");
const source =
  "module.exports = spans => spans.reduce((sum, [start, end]) => sum + end - start, 0);\n";
const spec =
  'const test = require("node:test");\nconst assert = require("node:assert/strict");\nconst covered = require("./covered.cjs");\ntest("separate", () => assert.equal(covered([[0, 2], [4, 5]]), 3));\n';
const task =
  "covered.cjs double counts overlapping intervals. Fix it for unsorted, nested, duplicate, touching and empty half-open intervals with finite endpoints start <= end. Preserve the input, use O(n log n) time or better, and add regression tests in covered.test.cjs. Run node --test covered.test.cjs. Use only project files and no dependencies. Report changes and checks in under 60 words.";
const modes = ["solo", "native", "blackseal", "blackseal-solo"];
const instructions = {
  solo: "",
  "blackseal-solo": "",
  native:
    "Delegate implementation and tests to one Sonnet subagent using Agent, then review the result. ",
  blackseal:
    "Delegate implementation and tests to Lyra using Blackseal delegate, then review the result. ",
};
function setup(folder) {
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "covered.cjs"), source);
  fs.writeFileSync(path.join(folder, "covered.test.cjs"), spec);
}
function check(folder) {
  folder = fs.realpathSync(folder);
  const files = fs.readdirSync(folder).sort();
  if (
    files.join() !== "covered.cjs,covered.test.cjs" ||
    files.some((f) => !fs.lstatSync(path.join(folder, f)).isFile())
  )
    return false;
  const test = fs.readFileSync(path.join(folder, "covered.test.cjs"), "utf8");
  const implementation = fs.readFileSync(
    path.join(folder, "covered.cjs"),
    "utf8",
  );
  if (test === spec || implementation === source) return false;
  const run = (args) =>
    spawnSync(
      process.execPath,
      ["--permission", "--allow-fs-read=" + folder, ...args],
      { cwd: folder, timeout: 5000, env: {}, encoding: "utf8" },
    );
  const regression = () => run(["covered.test.cjs"]);
  if (regression().status !== 0) return false;
  const script = `
 const covered=require('./covered.cjs'),assert=require('node:assert/strict')
 const cases=[[],[[2,2]],[[-3,1],[1,3],[1,3]],[[4,5],[1,8],[0,2],[0,0]],[[5,7],[1,2],[1,2]]]
 for(let i=0;i<50;i++)cases.push(Array.from({length:i},(_,j)=>{const x=(i*13+j*31)%113-52;return [x,x+j%9]}))
 for(const spans of cases){
 const points=new Set()
 for(const [a,b] of spans)for(let x=a;x<b;x++)points.add(x)
 const original=JSON.stringify(spans)
 assert.equal(covered(spans),points.size)
 assert.equal(JSON.stringify(spans),original)
 }
 assert.equal(covered([[1.25,2.75],[-1.5,2],[5,5]]),4.25)
 assert.equal(covered(Array.from({length:30000},(_,i)=>[30000-i,30002-i])),30001)
 `;
  if (run(["-e", script]).status !== 0) return false;
  const broken = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "bs-regression-")),
  );
  try {
    setup(path.join(broken, "old"));
    fs.writeFileSync(path.join(broken, "old", "covered.test.cjs"), test);
    const old = spawnSync(
      process.execPath,
      ["--permission", "--allow-fs-read=" + broken, "covered.test.cjs"],
      {
        cwd: path.join(broken, "old"),
        env: {},
        timeout: 5000,
        encoding: "utf8",
      },
    );
    return old.status === 1 && /ERR_ASSERTION/.test(old.stdout + old.stderr);
  } finally {
    fs.rmSync(broken, { recursive: true, force: true });
  }
}
function meter() {
  const costs = [];
  const calls = new Map(),
    models = new Set(),
    requests = new Set(),
    results = new Map(),
    processes = new Map();
  let error = false,
    worker = false,
    returned = false;
  function watch(child, role) {
    processes.set(child, role);
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        error = true;
        return;
      }
      if (e.type === "assistant") {
        if (e.parent_tool_use_id) worker = true;
        if (e.message.model !== "<synthetic>") models.add(e.message.model);
        requests.add(e.message.id);
        for (const c of e.message.content)
          if (c.type === "tool_use") calls.set(c.id, c.name);
      }
      if (e.type === "result") {
        if (
          e.is_error ||
          !Number.isFinite(e.total_cost_usd) ||
          e.total_cost_usd <= 0
        )
          error = true;
        if (role === "parent") costs.push(e.total_cost_usd);
        if (results.get(child)?.total_cost_usd > e.total_cost_usd) error = true;
        results.set(child, e);
      }
    });
    return child;
  }
  const done = (role) =>
    [...results.keys()].some((child) => processes.get(child) === role);
  function stats(mode) {
    const values = [...results.values()];
    const billed = values.flatMap((r) => Object.keys(r.modelUsage || {}));
    const model = [...models][0];
    const sameModel =
      models.size === 1 &&
      model?.startsWith("claude-sonnet-") &&
      values.every((r) => Object.keys(r.modelUsage || {}).length > 0) &&
      billed.every((k) => k.split("[")[0] === model.split("[")[0]);
    const tools = [...calls.values()];
    const delegated =
      mode === "native"
        ? worker && tools.includes("Agent")
        : mode === "blackseal"
          ? done("worker") && returned
          : false;
    const complete =
      !error &&
      results.size === processes.size &&
      done("parent") &&
      sameModel &&
      (mode === "solo" || mode === "blackseal-solo"
        ? !worker && !done("worker") && !tools.includes("Agent") && !tools.includes("mcp__blackseal__delegate")
        : delegated);
    const counters = { input: 0, writes: 0, reads: 0, output: 0 };
    for (const result of values)
      for (const u of Object.values(result.modelUsage || {})) {
        counters.input += u.inputTokens;
        counters.writes += u.cacheCreationInputTokens;
        counters.reads += u.cacheReadInputTokens;
        counters.output += u.outputTokens;
      }
    return {
      complete,
      model,
      delegated,
      counters,
      totalEstimate: values.reduce((s, r) => s + r.total_cost_usd, 0),
      requests: requests.size,
      calls: calls.size,
      toolCounts: tools.reduce((out, name) => {
        const k = [
          "Bash",
          "Read",
          "Write",
          "Edit",
          "Agent",
          "ToolSearch",
          "mcp__blackseal__delegate",
          "mcp__blackseal__team",
          "mcp__blackseal__docket",
        ].includes(name)
          ? name
          : "other";
        out[k] = (out[k] || 0) + 1;
        return out;
      }, {}),
      billed,
      ...(costs.length > 1 ? { parentCosts: costs } : {}),
    };
  }
  return {
    watch,
    stats,
    done: () => done("parent"),
    turns: () => costs.length,
    returned: () => {
      returned = true;
    },
  };
}
function checkLong(folder) {
  const checker = require.resolve("./token-fixture.cjs");
  const result = spawnSync(
    process.execPath,
    [
      "--permission",
      "--allow-fs-read=" + folder,
      "--allow-fs-read=" + checker,
      checker,
      "check",
      folder,
      "longCoding",
    ],
    { cwd: folder, timeout: 5000, env: {}, encoding: "utf8" },
  );
  return result.status === 0 && result.stdout.trim() === "PASS";
}
async function trial(mode, long = false) {
  if (!modes.includes(mode)) throw Error("Choose " + modes.join(", "));
  const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "bs-eng-")),
    ),
    folder = path.join(root, "project");
  const prompts = long
    ? require("./token-fixture.cjs")
        .fixture("setup", folder, "longCoding")
        .split("\n\n")
    : [task];
  if (!long) setup(folder);
  const base = path.resolve(__dirname, ".."),
    core = (name) => require(path.join(base, "core", name + ".cjs"));
  const env = Object.fromEntries(
    [
      "HOME",
      "USER",
      "LOGNAME",
      "PATH",
      "SHELL",
      "TMPDIR",
      "SystemRoot",
      "USERPROFILE",
      "APPDATA",
      "TEMP",
      "TMP",
    ]
      .filter((k) => process.env[k])
      .map((k) => [k, process.env[k]]),
  );
  const flags = ["--setting-sources", "", "--max-turns", "30"];
  const prompt = instructions[mode] + prompts[0];
  const usage = meter();
  let desk,
    server,
    child,
    failed = false,
    ended = false,
    started,
    send;
  const platform = core("platform"),
    original = platform.spawn;
  try {
    if (mode === "blackseal" || mode === "blackseal-solo") {
      platform.spawn = (exe, args, opts) => {
        if (!args.includes("--replay-user-messages"))
          return original(exe, args, opts);
        if (opts.cwd !== folder) throw Error("Outside fixture");
        const role = args.some((a) => a.includes("You are Lyra"))
          ? "worker"
          : "parent";
        return usage.watch(original(exe, [...args, ...flags], opts), role);
      };
      desk = core("desk").createDesk({
        base,
        home: root,
        data: root + "/data",
        temp: root + "/temp",
        env,
        version: "bench",
        ask: async () => false,
        emit: (k, v) => {
          if (k === "finished") {
            if (mode === "blackseal-solo" && v.name === "Vega") ended = true;
            if (v.ended !== "done") failed = true;
            if (
              v.name === "Vega" &&
              desk.state.mail.some((m) => m.kind === "result" && m.agentRead)
            ) {
              usage.returned();
              ended = true;
            }
          }
          if (k === "arrived" && v.kind === "permission") failed = true;
        },
      });
      server = net.createServer((s) => {
        s.on("error", () => {});
        core("wire").frames(s, async (call) => {
          try {
            if (!["team", "docket"].includes(call.name))
              throw Error("Only team and docket available in fixture");
            const result = await desk.tools.call(call);
            s.end(
              JSON.stringify({
                content: [
                  {
                    type: "text",
                    text:
                      typeof result === "string"
                        ? result
                        : JSON.stringify(result),
                  },
                ],
              }),
            );
          } catch (e) {
            s.end(
              JSON.stringify({
                isError: true,
                content: [{ type: "text", text: e.message }],
              }),
            );
          }
        });
      });
      await new Promise((resolve, reject) =>
        server.once("error", reject).listen(desk.bridgeSocket, resolve),
      );
      desk.state.cwd = folder;
      await desk.ops.run("setting", { claudeCodingTools: true });
      const add = (name, tier) =>
        desk.ops.run("addAgent", {
          name,
          tier,
          folder,
          provider: "claude",
          model: "sonnet",
        });
      const { id } = await add("Vega", 3);
      if(mode === "blackseal") await add("Lyra", 2);
      started = performance.now();
      send = (text) => desk.ops.run("send", { id, text });
    } else {
      started = performance.now();
      child = usage.watch(
        spawn(
          "claude",
          [
            "-p",
            "--model",
            "sonnet",
            "--permission-mode",
            "auto",
            "--strict-mcp-config",
            ...(long ? ["--input-format", "stream-json"] : []),
            "--output-format",
            "stream-json",
            "--verbose",
            ...flags,
          ],
          { cwd: folder, env, stdio: ["pipe", "pipe", "inherit"] },
        ),
        "parent",
      );
      child.once("error", () => {
        failed = true;
      });
      child.once("close", () => {
        if (!usage.done()) failed = true;
      });
      send = (text) =>
        long
          ? child.stdin.write(
              JSON.stringify({
                type: "user",
                message: { role: "user", content: text },
              }) + "\n",
            )
          : child.stdin.end(text);
    }
    await send(prompt);
    while (
      !(usage.done() && (!desk || ended)) &&
      !failed &&
      performance.now() - started < 180000
    ) {
      if (
        desk &&
        mode === "blackseal" &&
        usage.done() &&
        !desk.jobs.size &&
        !desk.state.mail.some((m) => m.kind === "task")
      )
        failed = true;
      await new Promise((r) => setTimeout(r, 20));
    }
    if (long) {
      if (!usage.done() || (desk && !ended)) failed = true;
      for (const text of prompts.slice(1)) {
        if (failed) break;
        const turn = usage.turns();
        await send(text);
        while (
          usage.turns() === turn &&
          !failed &&
          performance.now() - started < 360000
        )
          await new Promise((r) => setTimeout(r, 20));
        if (usage.turns() === turn) failed = true;
      }
      child?.stdin.end();
    }
    const ms = Math.round(performance.now() - started),
      stats = usage.stats(mode);
    const correct = !!(
      stats.complete &&
      !failed &&
      (!desk || ended) &&
      (long ? checkLong(folder) : check(folder))
    );
    return {
      mode,
      task: long ? "daily-v1" : "covered-v1",
      ms,
      ...stats,
      correct,
    };
  } finally {
    platform.spawn = original;
    if (child && !usage.done()) child.kill();
    desk?.close();
    server?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
module.exports = { check, setup, meter, task };
if (require.main === module)
  trial(process.argv[2], process.argv.includes("--long"))
    .then((row) => console.log(JSON.stringify(row)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
