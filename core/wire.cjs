const { StringDecoder } = require("node:string_decoder");

const MAX_FRAME = 120 * 1024 * 1024;

function frames(socket, onMessage, limit = MAX_FRAME) {
  const decoder = new StringDecoder("utf8");
  let parts = [],
    size = 0;
  socket.on("data", (chunk) => {
    let text = decoder.write(chunk);
    for (let end; (end = text.indexOf("\n")) >= 0; text = text.slice(end + 1)) {
      parts.push(text.slice(0, end));
      const line = parts.join("");
      parts = [];
      size = 0;
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return socket.destroy();
      }
      onMessage(message);
      if (socket.destroyed) return;
    }
    if (!text) return;
    parts.push(text);
    size += text.length;
    if (size > limit) socket.destroy();
  });
}
const send = (socket, message) => {
  if (!socket.destroyed && socket.writable) socket.write(JSON.stringify(message) + "\n");
};

module.exports = { frames, send, MAX_FRAME };
