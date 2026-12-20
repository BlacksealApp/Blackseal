const net = require("node:net"),
  { records } = require("./wire.cjs");
const ticketFile = process.argv[2] || process.env.BLACKSEAL_TICKET;
let ticket = {};
try {
  if (ticketFile) ticket = JSON.parse(require("node:fs").readFileSync(ticketFile, "utf8"));
} catch {}
const offered = { delegate: ticket.delegate, usagePilot: ticket.usagePilot, mac: process.platform !== "win32" };
const tools = require("./bridge-tools.json")
  .filter(({ when }) => !when || offered[when])
  .map(({ when, ...tool }) => tool);
function call(name, args) {
  return new Promise((resolve, reject) => {
    const s = net.connect(ticket.socket);
    const chunks = [];
    s.setTimeout(90000, () => s.destroy(Error("Blackseal timed out")));
    s.once("connect", () =>
      s.write(JSON.stringify({ token: ticket.key, name, args }) + "\n"),
    );
    s.on("data", (d) => chunks.push(d));
    s.on("error", reject);
    s.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Error("Session closed"));
      }
    });
  });
}
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const object = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
records(process.stdin, async ({ id, method, params: given }) => {
  if (id == null) return;
  const params = object(given);
  let result;
  if (method === "initialize")
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "blackseal", version: "0.1.0" },
    };
  else if (method === "tools/list") result = { tools: ticket.socket ? tools : [] };
  else if (method === "ping") result = {};
  else if (
    method === "tools/call" &&
    ticket.socket &&
    tools.some((t) => t.name === params.name)
  ) {
    try {
      const args = object(params.arguments);
      result = params.name === "delegate"
        ? await call("team", { action: "delegate", wait: args.background !== true, inline: args.inline === true, to: args.to, message: args.message })
        : await call(params.name, args);
    } catch (e) {
      result = { isError: true, content: [{ type: "text", text: e.message }] };
    }
  } else
    return send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "Method not found" },
    });
  send({ jsonrpc: "2.0", id, result });
});
