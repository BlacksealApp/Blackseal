const { StringDecoder } = require("node:string_decoder");

function frames(socket, onMessage) {
  const decoder = new StringDecoder("utf8");
  let held = "";
  socket.on("data", (chunk) => {
    const lines = (held + decoder.write(chunk)).split("\n");
    held = lines.pop();
    for (const line of lines) if (line && !socket.destroyed) onMessage(JSON.parse(line));
  });
}
const send = (socket, message) => {
  if (!socket.destroyed && socket.writable) socket.write(JSON.stringify(message) + "\n");
};

module.exports = { frames, send };
