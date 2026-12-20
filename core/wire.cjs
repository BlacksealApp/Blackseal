const { StringDecoder } = require("node:string_decoder");

const MAX_FRAME = 120 * 1024 * 1024;

function splitter(onLine) {
  const decoder = new StringDecoder("utf8");
  let parts = [],
    size = 0;
  const flush = (tail) => {
    const line = parts.join("") + tail;
    parts = [];
    size = 0;
    return onLine(line) !== false;
  };
  return {
    push(chunk) {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      let from = 0;
      for (let end; (end = text.indexOf("\n", from)) >= 0; from = end + 1) if (!flush(text.slice(from, end))) return 0;
      if (from < text.length) parts.push(text.slice(from));
      return (size += text.length - from);
    },
    end() {
      const rest = decoder.end();
      if (size || rest) flush(rest);
    },
  };
}
function records(stream, onRecord) {
  const { push, end } = splitter((line) => {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      return;
    }
    if (record && typeof record === "object") onRecord(record);
  });
  stream.on("data", push);
  stream.on("end", end);
}
async function* linesOf(stream) {
  let ready = [];
  const { push, end } = splitter((line) => void ready.push(line));
  for await (const chunk of stream) {
    push(chunk);
    yield* ready;
    ready = [];
  }
  end();
  yield* ready;
}
function frames(socket, onMessage, limit = MAX_FRAME) {
  const { push } = splitter((line) => {
    if (!line) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {}
    if (!message || typeof message !== "object") {
      socket.destroy();
      return false;
    }
    onMessage(message);
    return !socket.destroyed;
  });
  socket.on("data", (chunk) => {
    if (push(chunk) > limit) socket.destroy();
  });
}
const send = (socket, message) => {
  if (!socket.destroyed && socket.writable) socket.write(JSON.stringify(message) + "\n");
};

module.exports = { frames, linesOf, records, send, MAX_FRAME };
