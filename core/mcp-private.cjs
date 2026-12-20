const net = require("node:net"),
  http = require("node:http"),
  https = require("node:https"),
  crypto = require("node:crypto"),
  path = require("node:path");

async function protect(config, temp, resources, cwd, env) {
  const id = crypto.randomBytes(18).toString("base64url");
  if (!config.url) {
    const file = require("./platform.cjs").socketAddress(path.join(temp, id));
    const active = new Set();
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("error", () => socket.destroy());
      try {
        const child = require("./platform.cjs").spawn(
          config.command,
          config.args || [],
          {
            cwd,
            env: { ...env, ...config.env },
            stdio: ["pipe", "pipe", "ignore"],
          },
        );
        active.add(socket);
        socket.on("close", () => {
          active.delete(socket);
          if (child.exitCode === null && !child.signalCode) child.kill();
        });
        child.on("error", () => socket.destroy());
        child.stdin.on("error", () => socket.unpipe());
        child.stdout.on("error", () => socket.destroy());
        socket.pipe(child.stdin);
        child.stdout.pipe(socket);
      } catch {
        socket.destroy();
      }
    });
    server.closeAllConnections = () => {
      for (const socket of active) socket.destroy();
    };
    await listen(server, file, resources);
    return {
      command: process.execPath,
      args: [__filename, file],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };
  }
  const target = new URL(config.url);
  const transport = target.protocol === "https:" ? https : http;
  const server = http.createServer((req, res) => {
    if (
      req.url !== "/" + id ||
      req.headers.origin ||
      !["GET", "POST", "DELETE"].includes(req.method)
    )
      return res.writeHead(403).end();
    const headers = {};
    for (const key of [
      "accept",
      "content-type",
      "mcp-session-id",
      "mcp-protocol-version",
      "last-event-id",
      "authorization",
    ])
      if (req.headers[key]) headers[key] = req.headers[key];
    try {
      const upstream = transport.request(
        target,
        {
          method: req.method,
          headers: { ...headers, ...(config.headers || config.http_headers) },
        },
        (reply) => {
          const out = {};
          for (const key of [
            "content-type",
            "mcp-session-id",
            "mcp-protocol-version",
            "retry-after",
          ])
            if (reply.headers[key]) out[key] = reply.headers[key];
          res.writeHead(reply.statusCode, out);
          reply.on("error", () => res.destroy()).pipe(res);
        },
      );
      res.on("close", () => upstream.destroy());
      upstream.on("error", () => res.destroy());
      req.pipe(upstream);
    } catch {
      res.writeHead(502).end();
    }
  });
  await listen(server, { host: "127.0.0.1", port: 0 }, resources);
  return {
    type: config.type,
    url: "http://127.0.0.1:" + server.address().port + "/" + id,
    bearer_token_env_var: config.bearer_token_env_var,
  };
}

async function listen(server, address, resources) {
  server.listen(address);
  await require("node:events").once(server, "listening");
  resources.add(server);
  server.unref();
}

if (require.main === module) {
  const socket = net.connect(process.argv[2]);
  socket.on("error", () => process.exit(1));
  process.stdout.on("error", () => process.exit(1));
  process.stdin.pipe(socket).pipe(process.stdout);
  socket.on("end", () => process.stdin.destroy());
}
module.exports = { protect };
