const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { advisorArgs, consult } = require("../core/consult.cjs");
const { launch } = require("../core/providers.cjs");
const { instructions } = require("../core/agents.cjs");
const { compose } = require("../core/wake-text.cjs");
const { claudeArgs } = require("../core/chat.cjs");

const batch = process.argv.includes("--ten");
const prompt = batch ? "Write exactly ten distinct two-word titles for a poem about rain, one per line. Letters and spaces only. No numbering or explanation." : "Write exactly two lines of poetry about rain. Start the first line with Rain and the second with Dawn. No title or explanation.";
const valid = text => {
  if (typeof text !== "string") return false;
  if (batch) {
    const titles = text.trim().toLowerCase().split(/\r?\n/);
    return titles.length === 10 && new Set(titles.map(title => title.trim())).size === 10 && titles.every(title => /^[a-z]+ [a-z]+$/.test(title.trim()));
  }
  return /^Rain[^\n]*\nDawn[^\n]*$/i.test(text.trim());
};
const target = { name: "Vega", provider: "claude", model: "haiku" };

async function run() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "bs-claude-"));
  const socket = process.platform === "win32" ? "\\\\.\\pipe\\bs-" + process.pid : path.join(cwd, "test.sock");
  let delivered = "", chain = false, attempted = false;
  const worker = { requests: 0, fresh: 0, reads: 0, apiEstimate: 0 };
  const caller = { id: "caller", name: "Atlas", provider: "claude", model: "sonnet" };
  const state = { panes: [caller, { ...target, id: "worker" }] };
  const jobs = new Map([[caller.id, { chat: true }]]);
  const server = net.createServer(client => {
    let input = "";
    client.on("data", async chunk => {
      input += chunk;
      if (!input.includes("\n")) return;
      const { name, args } = JSON.parse(input);
      if (chain && !attempted && name === "team" && args.action === "delegate" && args.inline === true) {
        attempted = true;
        try {
          const result = await consult({
            inline: true, state, jobs, sender: caller.id, to: args.to, message: args.message,
            binary: () => "claude", cwd, env: process.env, checkInline() {}, status() {},
            launch(options) {
              options.args.push("--no-session-persistence");
              return require("../core/chat.cjs").run(options);
            },
            usage(_, value) {
              if (value.request && !value.repeat) {
                worker.requests++;
                worker.reads += value.request.cached || 0;
              }
              worker.fresh += value.fresh || 0;
              worker.apiEstimate += value.cost || 0;
            },
          });
          delivered = result.answer;
          client.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(result) }] }));
        } catch (e) {
          client.end(JSON.stringify({ isError: true, content: [{ type: "text", text: e.message }] }));
        }
        return;
      }
      const ok = !chain && name === "team" && args.action === "send" && args.to === "Atlas" && args.reply_to === "fixture";
      if (ok) delivered = args.message;
      client.end(JSON.stringify({ isError: !ok, content: [{ type: "text", text: ok ? "Delivered" : "Unavailable in fixture" }] }));
    });
  });
  try {
    await new Promise((resolve, reject) => server.once("error", reject).listen(socket, resolve));
    const ticket = path.join(cwd, "ticket");
    fs.writeFileSync(ticket, JSON.stringify({ socket, delegate: true }));
    const bridge = { command: process.execPath, args: [require.resolve("../core/bridge.cjs"), ticket] };
    const base = launch("claude", [], [], bridge, target.model, path.join(cwd, "mcp.json")).args;
    base[base.indexOf("--append-system-prompt") + 1] += "\n\n" + instructions({}, target);
    const task = compose({ kind: "task", id: "fixture", from: "Atlas", body: prompt }).text;
    const modes = { native: ["--model", target.model], chat: base, full: base, inline: advisorArgs(target, [], true) };
    const requested = process.argv.slice(2).filter(mode => mode !== "--ten");
    const selected = requested.length ? requested : Object.keys(modes);
    modes.direct = advisorArgs(target, [], true);
    const parent = base.slice();
    parent[parent.indexOf("--model") + 1] = caller.model;
    const system = parent.indexOf("--append-system-prompt") + 1;
    parent[system] = parent[system].replace(instructions({}, target), instructions({}, caller));
    modes.chain = parent;
    modes.subagent = ["--model", caller.model];
    for (const mode of selected) {
      if (!Object.hasOwn(modes, mode)) throw Error("Unknown mode");
      delivered = "";
      chain = mode === "chain";
      attempted = false;
      for (const key of Object.keys(worker)) worker[key] = 0;
      const args = [...modes[mode], "--no-session-persistence"];
      const native = mode === "native" || mode === "subagent";
      const start = Date.now();
      const child = spawn("claude", native ? [...args, "-p", "--output-format", "json"] : claudeArgs(mode === "direct" ? args : [...args, "--allowedTools=mcp__blackseal__team,mcp__blackseal__delegate"]), { cwd, timeout: 75000 });
      let output = "", err = "";
      child.stdout.on("data", b => output += b);
      child.stderr.on("data", b => err += b);
      const content = mode === "subagent" ? "Delegate this to a Haiku subagent using the built-in Agent tool and return its answer verbatim. " + prompt : chain ? "Delegate this to Haiku using Blackseal inline=true and return its answer verbatim. " + prompt : mode === "full" ? task : prompt;
      child.stdin.end(native ? content : JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
      const status = await new Promise((resolve, reject) => child.on("error", reject).on("close", resolve));
      const res = output.trim().split("\n").map(line => {
        try { return JSON.parse(line); } catch { return {}; }
      }).findLast(e => e.type === "result");
      if (status !== 0 || !res?.usage || res.is_error)
        throw Error(mode + " failed: " + String(res?.result || err || status).slice(0, 180));
      const u = res.usage;
      const models = Object.entries(res.modelUsage || {});
      const both = ["sonnet", "haiku"].every(family => models.some(([name]) => name.includes(family)));
      const correct = chain ? valid(delivered) && delivered.trim() === res.result.trim()
        : valid(mode === "full" ? delivered : res.result) && (mode !== "subagent" || both);
      const processed = mode === "subagent"
        ? models.reduce((n, [, row]) => n + row.inputTokens + row.outputTokens + row.cacheReadInputTokens + row.cacheCreationInputTokens, 0)
        : u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens + u.output_tokens + worker.fresh + worker.reads;
      if (!correct) process.exitCode = 1;
      console.log(JSON.stringify({ mode, task: batch ? "titles" : "poem", ms: Date.now() - start, correct, processed, totalEstimate: res.total_cost_usd + worker.apiEstimate,
        ...(chain ? { worker } : {}),
        ...(mode === "subagent" ? { models: res.modelUsage } : {}),
        requests: res.num_turns, input: u.input_tokens, writes: u.cache_creation_input_tokens, reads: u.cache_read_input_tokens, output: u.output_tokens, apiEstimate: res.total_cost_usd }));
    }
  } finally {
    server.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}
run().catch(e => { console.error(e.message); process.exitCode = 1; });
