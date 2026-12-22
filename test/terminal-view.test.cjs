const test = require("node:test"),
  assert = require("node:assert/strict"),
  cp = require("node:child_process"),
  fs = require("node:fs"),
  http = require("node:http"),
  path = require("node:path"),
  { stripTypeScriptTypes } = require("node:module");
const { SERVICES, service } = require("./services.cjs"),
  { install } = require("./fakes.cjs");

const ROOT = path.join(__dirname, "..");
const TYPES = { js: "text/javascript", css: "text/css", html: "text/html" };

const FULL_SCREEN = `#!${process.execPath}
const out = (text) => process.stdout.write(text);
let ticks = 0;
const draw = () => {
  const { columns, rows } = process.stdout;
  let text = "";
  for (let y = 1; y <= rows; y++) {
    const edge = y === 1 || y === rows;
    const line = edge ? "+" + "-".repeat(columns - 2) : y === 3 ? "| size " + columns + "x" + rows : "| row " + y;
    text += "\\x1b[" + y + ";1H" + line.padEnd(columns - 1).slice(0, columns - 1) + (edge ? "+" : "|");
  }
  out(text);
};
out("\\x1b[?1049h\\x1b[2J");
draw();
process.stdout.on("resize", () => { out("\\x1b[2J"); draw(); });
process.stdin.setRawMode(true);
process.stdin.resume();
if (process.env.HOME) setInterval(() => out("\\x1b[5;10Htick " + ++ticks), 100);
`;

function inPage() {
  const post = async (op, args) => {
    const reply = await (await fetch("/act", { method: "POST", body: JSON.stringify({ op, args }) })).json();
    if (reply.error !== undefined) throw Error(JSON.stringify(reply.error));
    return reply.result;
  };
  localStorage.clear();
  localStorage.setItem("setupShown", "1");
  window.desk = {
    platform: "darwin",
    pathFor: () => "",
    write: (id, text) => post("~write", { id, text }),
    resize: (id, cols, rows) => post("~resize", { id, cols, rows }),
    listen(hear) {
      const events = new EventSource("/events");
      events.onmessage = (message) => {
        const { event, value } = JSON.parse(message.data);
        hear(event, value);
      };
      return () => {};
    },
    async action(op, args) {
      if (["glass", "theme", "wallpaper"].includes(op)) return null;
      if (op !== "hello") return post(op, args);
      const state = await post("snapshot", {});
      return { state: { ...state, workspace: { ...state.workspace, fresh: false } }, version: "1", packaged: true, control: { trusted: false, shortcut: false }, login: false, rustService: true };
    },
  };
  const terminals = [];
  let Terminal;
  Object.defineProperty(window, "Terminal", {
    configurable: true,
    get: () => Terminal,
    set(Real) {
      Terminal = class extends Real {
        constructor(options) {
          super(options);
          terminals.push(this);
        }
      };
    },
  });
  const nap = (ms) => new Promise((done) => setTimeout(done, ms));
  const wrong = () => {
    const terminal = terminals.at(-1);
    if (!terminal) return ["no terminal"];
    const { cols, rows } = terminal,
      buffer = terminal.buffer.active,
      bad = [];
    for (let y = 1; y <= rows; y++) {
      const line = buffer.getLine(buffer.viewportY + y - 1)?.translateToString(true) ?? "";
      const good =
        y === 1 || y === rows
          ? /^\+-+\+$/.test(line)
          : y === 3
            ? line.startsWith("| size " + cols + "x" + rows)
            : y === 5
              ? /tick \d/.test(line)
              : line.startsWith("| row " + y + " ");
      if (!good || line.length !== cols) bad.push(y + ": " + line);
    }
    return bad;
  };
  const steps = {};
  const check = async (step) => {
    const end = Date.now() + 8000;
    for (;;) {
      if (!wrong().length) {
        await nap(150);
        if (!wrong().length) return void (steps[step] = []);
      }
      if (Date.now() > end) return void (steps[step] = wrong().slice(0, 4));
      await nap(25);
    }
  };
  const run = async () => {
    const { go } = await import("/ui/js/app.js"),
      { ui, desk } = await import("/ui/js/store.js");
    while (!desk.agents?.length) await nap(20);
    const { id } = desk.agents[0];
    const view = async (name, ms = 250) => {
      ui.view[id] = name;
      go("agent", id);
      await nap(ms);
    };
    const press = async (act) => {
      const end = Date.now() + 8000;
      for (;;) {
        const button = document.querySelector('[data-act="' + act + '"]');
        if (button && !button.disabled) return button.click();
        if (Date.now() > end) throw Error("No button for " + act);
        await nap(25);
      }
    };
    await view("terminal");
    await press("startTerminal");
    await check("started");
    await view("chat");
    await view("terminal");
    await check("chat and back");
    for (let at = 0; at < 4; at++) {
      await view("chat", 40);
      await view("terminal", 40);
    }
    await check("switched quickly");
    await press("endTerminal");
    await press("startTerminal");
    await check("started again");
    await view("chat");
    await view("terminal");
    await check("chat and back again");
  };
  addEventListener("load", () =>
    run()
      .catch((error) => (steps.error = error.message))
      .then(() => (document.title = "DONE " + JSON.stringify(steps))),
  );
}

function serve(client) {
  const act = (request, response) => {
    let body = "";
    request.on("data", (part) => (body += part));
    request.on("end", async () => {
      const { op, args } = JSON.parse(body);
      if (op.startsWith("~")) {
        client.socket.write(JSON.stringify({ op: op.slice(1), args }) + "\n");
        return response.end('{"result":null}');
      }
      const reply = await client.call(op, args ?? {});
      response.end(JSON.stringify(reply.error === undefined ? { result: reply.result ?? null } : { error: reply.error }));
    });
  };
  const events = (request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    let sent = client.events.length;
    const timer = setInterval(() => {
      while (sent < client.events.length) response.write("data: " + JSON.stringify(client.events[sent++]) + "\n\n");
    }, 10);
    request.on("close", () => clearInterval(timer));
  };
  return http.createServer((request, response) => {
    const url = decodeURIComponent(request.url.split("?")[0]);
    if (url === "/events") return events(request, response);
    if (url === "/act") return act(request, response);
    response.setHeader("content-type", TYPES[url.split(".").pop()] || "application/octet-stream");
    if (url === "/page.js") return response.end("(" + inPage + ")()");
    const file = path.join(ROOT, path.normalize(url)),
      typed = file.replace(/\.js$/, ".ts");
    if (typed !== file && fs.existsSync(typed)) return response.end(stripTypeScriptTypes(fs.readFileSync(typed, "utf8")));
    if (!fs.existsSync(file)) return response.writeHead(404).end();
    const text = fs.readFileSync(file);
    response.end(url === "/ui/index.html" ? String(text).replace(/<meta\s+http-equiv[\s\S]*?\/>/, '<script src="/page.js"></script>') : text);
  });
}

test("a full-screen program is drawn correctly after leaving its terminal and coming back", { timeout: 90000, skip: process.platform !== "darwin" || !SERVICES.rust }, async (t) => {
  const s = service(t, "rust", { prepare: (home) => install(home, "claude", FULL_SCREEN) }),
    client = await s.connect();
  await client.must("addAgent", { name: "Vega", provider: "claude" });
  const viewer = path.join(s.home, "page");
  cp.execFileSync("swiftc", [path.join(__dirname, "page.swift"), "-o", viewer], { stdio: "pipe" });
  const server = serve(client);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const said = await new Promise((done, fail) =>
    cp.execFile(viewer, ["http://127.0.0.1:" + server.address().port + "/ui/index.html"], { timeout: 60000 }, (error, out) => (error ? fail(error) : done(out))),
  );
  assert.deepEqual(JSON.parse(said), { started: [], "chat and back": [], "switched quickly": [], "started again": [], "chat and back again": [] });
});
