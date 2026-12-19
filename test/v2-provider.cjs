#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const home = process.env.HOME;
if (!home.startsWith("/private/tmp/bs-v2-") || !process.cwd().startsWith(home + "/")) process.exit(1);
const args = process.argv.slice(2);
const value = flag => args.includes(flag) && args[args.indexOf(flag) + 1];
const session = value("--resume") || value("--session-id") || crypto.randomUUID();
const folder = path.join(home, ".claude/projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"));
fs.mkdirSync(folder, { recursive: true });
function out(row) {
  if (row.message) fs.appendFileSync(path.join(folder, session + ".jsonl"), JSON.stringify({ timestamp: new Date(), ...row }) + "\n");
  process.stdout.write(JSON.stringify(row) + "\n");
}
function tool(name, options) {
  const config = JSON.parse(fs.readFileSync(value("--mcp-config")));
  const bridge = config.mcpServers.blackseal;
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: options } }) + "\n";
  const result = JSON.parse(execFileSync(bridge.command, bridge.args, { input, env: { ...process.env, ...bridge.env }, timeout: 5000 }));
  if (result.error || result.result.isError) throw Error("Tool failed " + name);
}
const stream = event => out({ type: "stream_event", event });
let started = false;
async function turn({ message }) {
  const text = typeof message.content === "string" ? message.content : message.content.map(b => b.text || "").join("");
  if (text.startsWith("parallel-")) fs.appendFileSync(path.join(home, "parallel.jsonl"), JSON.stringify({ pid: process.pid, text }) + "\n");
  if (!started) {
    started = true;
    out({ type: "system", subtype: "init", session_id: session, model: "claude-fixture" });
  }
  out({ type: "user", isReplay: true, message: { role: "user", content: text } });
  const id = crypto.randomUUID();
  if (text === "explode") return out({ type: "result", subtype: "success", is_error: true, result: "Not logged in" });
  if (text === "team check") {
    if (fs.existsSync(path.join(home, "review-team"))) tool("team", { action: "send", to: "Vega", message: "The review notes are ready." });
    tool("team", { action: "ask", message: "Proceed with review?", options: ["Proceed", "Wait"] });
    fs.writeFileSync(path.join(home, "Review.txt"), "Sample notes");
    tool("team", { action: "send", to: "@user", title: "Review notes", message: "Ready to inspect", files: [path.join(home, "Review.txt")] });
  }
  if (text.startsWith("[Blackseal · time to hand off"))
    tool("team", { action: "handoff", goal: "Finish the review", done: "Read the notes", next: "Check the last screen" });
  const reply = "Received " + text.split("\n")[0].slice(0, 60);
  stream({ type: "message_start", message: { id } });
  stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  const part = text => stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
  part("Received ");
  if (text.startsWith("hold-")) {
    for (let i = 0; i < 500 && !fs.existsSync(path.join(home, text)); i++) await delay(30);
  }
  part(reply.slice(9));
  stream({ type: "content_block_stop", index: 0 });
  stream({ type: "message_stop" });
  out({ type: "assistant", message: { id, role: "assistant", content: [{ type: "text", text: reply }] } });
  out({ type: "result", subtype: "success", is_error: false, result: "ok" });
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const row = JSON.parse(line);
  if (row.request?.subtype === "interrupt") process.exit(0);
  if (row.type === "user") turn(row).catch(error => out({ type: "result", subtype: "success", is_error: true, result: error.message }));
});
process.stdin.on("end", () => process.exit(0));
