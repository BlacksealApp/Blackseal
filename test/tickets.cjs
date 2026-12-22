const fs = require("node:fs"),
  net = require("node:net");
const { fakeLog } = require("./fakes.cjs");

function ticketOf(start) {
  const config = start.start[start.start.indexOf("--mcp-config") + 1];
  const text = config.trim().startsWith("{") ? config : fs.readFileSync(config, "utf8");
  const servers = JSON.parse(text).mcpServers;
  const file = Object.values(servers).flatMap((v) => v.args || []).find((a) => a.endsWith(".ticket"));
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function tool(ticket, name, args) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(ticket.socket),
      chunks = [];
    socket.on("connect", () => socket.write(JSON.stringify({ token: ticket.key, name, args }) + "\n"));
    socket.on("data", (d) => chunks.push(d)).on("error", reject);
    socket.on("end", () => {
      const reply = JSON.parse(Buffer.concat(chunks).toString("utf8")),
        text = reply.content.map((part) => part.text).join("");
      if (reply.isError) return reject(Error(text));
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve(text);
      }
    });
  });
}
const holder = (home, words) => {
  const log = fakeLog(home),
    { pid } = log.find((l) => l.got?.includes(words));
  return ticketOf(log.find((l) => l.start && l.pid === pid));
};

module.exports = { tool, holder };
