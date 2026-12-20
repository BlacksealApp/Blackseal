const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  net = require("node:net");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { check, setup, task } = require("./claude-engineering.cjs");
const { createDesk } = require("../core/desk.cjs");
const { frames } = require("../core/wire.cjs");
const { open } = require("../core/chat.cjs");
const usage = require("../core/task-usage.cjs");

function totals(rows) {
  const out = { requests: 0, calls: 0, uncached: 0, cached: 0, output: 0 };
  for (const field of Object.keys(out)) {
    for (const row of rows) {
      if (!Number.isSafeInteger(row[field]) || row[field] < 0) {
        out[field] = null;
        break;
      }
      out[field] += row[field];
    }
  }
  const numbers = [out.uncached, out.cached, out.output];
  return {
    ...out,
    tokens:
      rows.length && numbers.every(Number.isFinite)
        ? numbers.reduce((a, b) => a + b)
        : null,
  };
}

function nativeWorker(event) {
  if (
    event.type !== "item.completed" ||
    event.item?.type !== "collab_tool_call" ||
    event.item.status !== "completed"
  )
    return false;
  const item = event.item;
  if (item.tool === "spawn_agent") return true;
  return (
    item.tool === "wait" &&
    item.receiver_thread_ids?.some(
      (id) => item.agents_states?.[id]?.status === "completed",
    ) === true
  );
}

async function run(provider, mode, model) {
  if (
    !["codex", "antigravity"].includes(provider) ||
    !["solo", "native", "blackseal-solo", "blackseal"].includes(mode) ||
    !model ||
    !/^[a-z0-9.-]+$/i.test(model)
  )
    throw Error("Expected provider, mode and model");
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "bs-provider-")),
  );
  const cwd = path.join(root, "project");
  const env = Object.fromEntries(
    [
      "HOME",
      "PATH",
      "SHELL",
      "USER",
      "LOGNAME",
      "TMPDIR",
      "TEMP",
      "USERPROFILE",
      "APPDATA",
      "SystemRoot",
    ]
      .filter((k) => process.env[k])
      .map((k) => [k, process.env[k]]),
  );
  const gemini = provider === "antigravity";
  const profiles = [];
  const chatApi = require("../core/chat.cjs");
  const originalOpen = chatApi.open;
  const observedTools = [];
  function observe(kind, v) {
    if (kind === "tool" && v.name) observedTools.push([v.name, v.status]);
    if (kind === "tool" && v.name === "invoke_subagent" && v.status === "done")
      spawned = true;
    if (kind === "model") observed.add(v);
    if (kind === "error" || (kind === "done" && v.error)) {
      if (process.env.BENCH_DEBUG && !ended)
        console.error("Provider error", String(v.error || v).slice(0, 160));
      failed = true;
    }
  }
  let desk,
    server,
    child,
    chat,
    ended = false,
    failed = false,
    start;
  const observed = new Set();
  let rows = [];
  const delegate = mode === "blackseal" || mode === "native";
  let spawned = false;
  const text =
    (mode === "native"
      ? "Delegate implementation and tests to one native subagent using the same model (" +
        model +
        "), then review the result. "
      : delegate
        ? "Delegate implementation and tests to Lyra using Blackseal delegate, then review the result. "
        : "") + task;
  try {
    setup(cwd);
    if (mode.startsWith("blackseal")) {
      desk = createDesk({
        base: path.join(__dirname, ".."),
        home: root,
        data: path.join(root, "data"),
        temp: path.join(root, "tmp"),
        env,
        version: "bench",
        ask: async () => false,
        emit: (k, v) => {
          if (k === "finished") {
            if (v.ended !== "done") failed = true;
            if (
              v.name === "Vega" &&
              (!delegate ||
                desk.state.mail.some((m) => m.kind === "result" && m.agentRead))
            )
              ended = true;
          }
          if (k === "arrived" && v.kind === "permission") failed = true;
        },
      });
      desk.state.cwd = cwd;
      if (gemini) {
        const toolCache = path.join(
          os.homedir(),
          "Library/Application Support/Blackseal/antigravity-tools.json",
        );
        const cache = JSON.parse(fs.readFileSync(toolCache, "utf8"));
        const stat = fs.statSync(desk.env.binary("agy"));
        if (
          cache.stamp !== stat.size + ":" + stat.mtimeMs ||
          !cache.tools?.includes("run_command")
        )
          throw Error("A matching Gemini tool cache is required");
        fs.writeFileSync(
          path.join(root, "data", "antigravity-tools.json"),
          JSON.stringify({ stamp: cache.stamp, tools: cache.tools }),
        );
      }
      const original = desk.launch.prepare;
      desk.launch.prepare = async (...args) => {
        const launch = await original(...args);
        if (gemini) {
          const file = path.join(
            os.homedir(),
            ".gemini",
            "config",
            "agents",
            path.basename(launch.agentFile),
          );
          fs.copyFileSync(launch.agentFile, file, fs.constants.COPYFILE_EXCL);
          profiles.push(file);
        }
        return launch;
      };
      chatApi.open = (options) =>
        originalOpen({
          ...options,
          notify: (kind, value) => {
            observe(kind, value);
            options.notify(kind, value);
          },
        });
      server = net.createServer((socket) => {
        socket.on("error", () => {});
        frames(socket, async (call) => {
          try {
            if (!["team", "docket"].includes(call.name))
              throw Error("Tool unavailable");
            const result = await desk.tools.call(call);
            socket.end(
              JSON.stringify({
                content: [{ type: "text", text: JSON.stringify(result) }],
              }),
            );
          } catch {
            socket.end(
              JSON.stringify({
                isError: true,
                content: [{ type: "text", text: "Tool failed" }],
              }),
            );
          }
        });
      });
      await new Promise((resolve, reject) =>
        server.once("error", reject).listen(desk.bridgeSocket, resolve),
      );
      const add = (name, tier) =>
        desk.ops.run("addAgent", { name, tier, folder: cwd, model, provider });
      const { id } = await add("Vega", 3);
      if (delegate) await add("Lyra", 2);
      start = performance.now();
      await desk.ops.run("send", { id, text });
    } else if (gemini) {
      const row = { requests: 0, calls: 0, bytes: 0, lines: 0, measured: 0 },
        session = { turn: { task: row } };
      rows = [row];
      start = performance.now();
      chat = open({
        provider,
        exe: "agy",
        args: [
          "--model",
          model,
          "--settings",
          JSON.stringify({ trustedWorkspaces: [cwd] }),
        ],
        cwd,
        env,
        notify: (kind, value) => {
          if (kind === "usage" || kind === "tool")
            usage.record(session, kind, value);
          observe(kind, value);
          if (
            kind === "error" ||
            kind === "ask" ||
            (kind === "done" && value.error)
          )
            failed = true;
          if (kind === "done") ended = true;
        },
      });
      chat.send({ text });
    } else {
      start = performance.now();
      child = spawn(
        "codex",
        [
          "exec",
          "--ephemeral",
          "--skip-git-repo-check",
          "--sandbox",
          "workspace-write",
          "--json",
          "--model",
          model,
          "-",
        ],
        { cwd, env, stdio: ["pipe", "pipe", "ignore"] },
      );
      child.on("error", () => {
        failed = true;
      });
      child.on("close", () => {
        if (!ended) failed = true;
      });
      child.stdin.end(text);
      let calls = 0;
      createInterface({ input: child.stdout }).on("line", (line) => {
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          return;
        }
        if (nativeWorker(e)) spawned = true;
        if (process.env.BENCH_DEBUG && e.item?.type === "collab_tool_call")
          console.error(
            e.type,
            e.item.tool,
            e.item.status,
            Object.keys(e.item),
            Object.values(e.item.agents_states || {}).map((v) => v.status),
          );
        if (
          e.type === "item.completed" &&
          [
            "collab_tool_call",
            "command_execution",
            "file_change",
            "mcp_tool_call",
          ].includes(e.item?.type)
        )
          calls++;
        if (e.type === "turn.failed") failed = true;
        if (e.type === "turn.completed") {
          const u = e.usage;
          rows = [
            {
              calls,
              uncached: u.input_tokens - u.cached_input_tokens,
              cached: u.cached_input_tokens,
              output: u.output_tokens,
            },
          ];
          ended = true;
        }
      });
    }
    while (!ended && !failed && performance.now() - start < 150000)
      await new Promise((r) => setTimeout(r, 20));
    const ms = Math.round(performance.now() - start);
    if (desk) rows = desk.state.taskUsage || [];
    const counts = totals(rows);
    const delegated =
      spawned ||
      !!desk?.state.mail.some((m) => m.kind === "task" && m.answered);
    const quality = ended && !failed && check(cwd);
    const correct =
      quality &&
      delegated === delegate &&
      [...observed].every((actual) => actual === model);
    if (!correct && process.env.BENCH_DEBUG)
      console.error({
        ended,
        failed,
        observedTools,
        files: fs.readdirSync(cwd),
        sourceChanged: !fs
          .readFileSync(path.join(cwd, "covered.cjs"), "utf8")
          .includes("sum + end - start"),
      });
    return {
      provider,
      mode,
      model,
      observed: [...observed],
      task: "covered-v1",
      ms,
      ...counts,
      correct,
      quality,
      delegated,
      totalEstimate: null,
    };
  } finally {
    chatApi.open = originalOpen;
    if (child && !ended) child.kill();
    chat?.close();
    desk?.close();
    server?.close();
    for (const file of profiles) fs.unlinkSync(file);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
module.exports = { totals, nativeWorker };
if (require.main === module)
  run(...process.argv.slice(2))
    .then((row) => console.log(JSON.stringify(row)))
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
