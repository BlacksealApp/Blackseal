const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync, spawnSync } = require("node:child_process");
const { claudeArgs } = require("../core/chat.cjs");
const { launch } = require("../core/providers.cjs");
const { instructions } = require("../core/agents.cjs");
const { compose } = require("../core/wake-text.cjs");

const goal = "Fix the overnight quota recovery bug in Blackseal. Resets in 2 hours 15 minutes 30 seconds currently loses the minutes and seconds. Support singular and plural hours, minutes and seconds and keep compact durations and clock times working. Locate the parser, edit the source and add focused regression coverage to its existing test file. Keep edits minimal. Only use Read, Glob, Grep and Edit on files in the provided project. An external runner will execute the tests after your answer. Report changed paths and any limitations in under 80 words.";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const repo = path.join(__dirname, "..");
process.chdir(repo);
const revision = git("rev-parse", "HEAD");
const files = git("ls-files", "-z", "--", "AGENTS.md", "core", "ui", "test").split("\0").filter(f => /\.(cjs|js|css|html|md)$/.test(f));
const model = "sonnet";
function run(mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blackseal-edit-"));
  const cwd = path.join(root, "project");
  const tree = new Map();
  for (const file of files) {
    const data = execFileSync("git", ["show", revision + ":" + file]);
    const dest = path.join(cwd, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    tree.set(file, data);
  }
  const args = ["--no-session-persistence", "--tools=Read,Edit,Glob,Grep", "--allowedTools=Read,Edit,Glob,Grep", "--max-turns", "18"];
  const native = mode === "native";
  if (native) args.push("--model", model, "--strict-mcp-config", "-p", "--output-format", "stream-json", "--verbose");
  else {
    const ticket = path.join(root, "ticket");
    fs.writeFileSync(ticket, JSON.stringify({ socket: path.join(root, "offline.sock") }));
    const bridge = { command: process.execPath, args: [require.resolve("../core/bridge.cjs"), ticket] };
    const base = launch("claude", [], [], bridge, model, path.join(root, "config.json")).args;
    base[base.indexOf("--append-system-prompt") + 1] += "\n\n" + instructions({}, { name: "Vega", model, provider: "claude" });
    args.push(...claudeArgs(base));
  }
  const text = mode === "worker" ? compose({ kind: "task", id: "fixture", from: "Atlas", body: goal, autoReturn: true }).text : goal;
  const input = native ? text : JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n";
  const start = Date.now();
  const child = spawnSync("claude", args, { cwd, input, encoding: "utf8", timeout: 180000, maxBuffer: 16000000 });
  const ms = Date.now() - start;
  const events = child.stdout.trim().split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  const result = events.findLast(e => e.type === "result");
  const calls = events.flatMap(e => e.type === "assistant" ? e.message.content.filter(c => c.type === "tool_use").map(c => c.name) : []);
  const changed = [...tree].filter(([file, data]) => !data.equals(fs.readFileSync(path.join(cwd, file)))).map(([file]) => file);
  const u = result?.usage;
  const completed = child.status === 0 && !!u && !result.is_error;
  console.log(JSON.stringify({ mode, model, task: "quota-duration", revision, cwd, files: files.length, ms, changed, calls, completed, requests: result?.num_turns, totalEstimate: result?.total_cost_usd, input: u?.input_tokens, writes: u?.cache_creation_input_tokens, reads: u?.cache_read_input_tokens, output: u?.output_tokens }));
  if (!completed) throw Error(String(child.error || result?.result || child.stderr).slice(0, 200));
}
for (const mode of process.argv.slice(2)) {
  if (!["native", "chat", "worker"].includes(mode)) throw Error("Choose native, chat or worker");
  run(mode);
}
