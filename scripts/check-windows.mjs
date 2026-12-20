import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const WINDOWS = process.platform === "win32";
const PROVIDERS = process.argv.includes("--providers");
const [exe, ...before] = process.argv.slice(2).filter((a) => a !== "--providers").map((p) => path.resolve(p));
if (!exe) throw Error("Give the path to Blackseal.exe.");
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "blackseal check ")));
const data = path.join(root, "data");
const folder = path.join(root, "my project");
const pictures = path.resolve("check results");
fs.rmSync(pictures, { recursive: true, force: true });
for (const dir of [data, folder, pictures]) fs.mkdirSync(dir, { recursive: true });

const report = path.join(pictures, "report.txt");
const environment = { ...process.env, BLACKSEAL_DATA: data };
delete environment.ELECTRON_RUN_AS_NODE;
function say(text) {
  console.log(text);
  fs.appendFileSync(report, text + "\n");
}
const installed = (name) =>
  (process.env.PATH || process.env.Path || "")
    .split(path.delimiter)
    .some((dir) => (WINDOWS ? [".exe", ".cmd"] : [""]).some((end) => dir && fs.existsSync(path.join(dir, name + end))));

const results = [];
const daemons = new Set();
let page = null,
  app = null;

async function until(what, test, ms = 30000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const value = await test();
      if (value) return value;
    } catch (e) {
      last = e;
    }
    await delay(150);
  }
  throw Error("Timed out waiting for " + what + (last ? ": " + last.message : "."));
}
async function check(name, run) {
  const started = Date.now();
  try {
    const note = await run();
    results.push(true);
    say(`ok    ${name} (${Date.now() - started} ms)${note ? "\n      " + note : ""}`);
    return true;
  } catch (e) {
    results.push(false);
    say(`FAIL  ${name}\n      ${e.message}`);
    return false;
  }
}

async function attach(port) {
  const target = await until("the window", async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return list.find((t) => t.type === "page" && t.url.includes("index.html"));
  });
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(Error("The window refused the test connection."));
  });
  const waiting = new Map(),
    errors = [];
  let next = 0;
  socket.onmessage = ({ data: text }) => {
    const m = JSON.parse(text);
    if (m.method === "Runtime.exceptionThrown")
      errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.error) w.reject(Error(m.error.message));
    else w.resolve(m.result);
  };
  socket.onclose = () => {
    for (const w of waiting.values()) w.reject(Error("The window closed."));
    waiting.clear();
  };
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      waiting.set(++next, { resolve, reject });
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  await call("Runtime.enable");
  const js = async (expression) => {
    const r = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  return {
    call,
    errors,
    js,
    action: (op, args = {}) => js(`desk.action(${JSON.stringify(op)}, ${JSON.stringify(args)})`),
  };
}
async function open() {
  const portFile = path.join(data, "DevToolsActivePort");
  fs.rmSync(portFile, { force: true });
  const child = spawn(exe, [...before, "--remote-debugging-port=0", "--use-mock-keychain"], {
    env: environment,
    stdio: "ignore",
  });
  app = { child, ended: new Promise((resolve) => child.once("exit", resolve)) };
  const port = await until("the app to start", () => fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").split("\n")[0]);
  page = await attach(port);
  await until("the window to connect", () => page.js('document.querySelector("#connection").hidden'));
  daemons.add(daemonPid());
}
const daemonPid = () => JSON.parse(fs.readFileSync(path.join(data, "daemon.json"), "utf8")).pid;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const plain = (text) => text.replace(/\x1b\][^\x07]*(\x07|\x1b\\)|\x1b\[[0-9;?]*[a-zA-Z]/g, "");
const screen = async (id) => plain((await page.action("terminal", { id })).text);
async function shows(id, pattern, ms) {
  try {
    return await until("terminal output", async () => pattern.exec(await screen(id)), ms);
  } catch {
    throw Error(`Expected ${pattern} in the terminal. It shows: ${JSON.stringify((await screen(id)).slice(-600))}`);
  }
}
async function picture(name) {
  const { data: png } = await page.call("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(pictures, name + ".png"), Buffer.from(png, "base64"));
}
async function command(name, text, pattern) {
  const { id } = await page.action("addAgent", { provider: "command", command: text, name, folder });
  await page.action("startTerminal", { id, cols: 200, rows: 30 });
  return (await shows(id, pattern, 60000))[0].trim();
}

let shell;
say(`Blackseal check, ${os.version()} ${os.release()}, ${process.arch}\n`);
try {
  const opened = await check("The window opens and connects to the background service", open);
  if (!opened) throw Error("Nothing else can run without a connection.");
  await check("The screens open without errors", async () => {
    for (const name of ["home", "workspace", "inbox", "notes", "activity", "usage"]) {
      await page.js(`import("./js/app.js").then(({ go }) => go(${JSON.stringify(name)}))`);
      await delay(400);
      await picture(name);
    }
    for (const name of ["general", "appearance", "accounts", "team", "tools", "keyboard"]) {
      await page.js(`import("./js/views/settings.js").then(({ openSettings }) => openSettings(${JSON.stringify(name)}))`);
      await delay(400);
      await picture("settings-" + name);
    }
    await page.js('document.querySelector(".settings-window [data-close]")?.click()');
    if (page.errors.length) throw Error(page.errors.join("\n"));
  });
  await check("A terminal runs typed commands", async () => {
    ({ id: shell } = await page.action("addAgent", { provider: "shell", name: "Shelly", folder }));
    await page.action("startTerminal", { id: shell, cols: 200, rows: 30 });
    await shows(shell, /\S/, 60000);
    await page.js(`desk.write(${JSON.stringify(shell)}, 'echo "check-$((6*7))"\\r')`);
    await shows(shell, /check-42/, 60000);
  });
  await check("The terminal starts in a folder with a space in its name", async () => {
    await page.js(`desk.write(${JSON.stringify(shell)}, 'echo "dir=$((6*7))=$(pwd)"\\r')`);
    await shows(shell, /dir=42=.*my project/);
  });
  await check("A custom command starts", () => command("Echo", WINDOWS ? "echo %OS%-ready" : "echo $((1000+13))-ready", WINDOWS ? /Windows_NT-ready/ : /1013-ready/));
  if (!installed("npm")) say("skip  A command installed by npm starts (npm is not installed)");
  else await check("A command installed by npm starts", () => command("Enpem", "npm --version", /\d+\.\d+\.\d+/));
  await check("A note saves and loads", async () => {
    const notes = await page.action("saveNote", { name: "Check", text: "# Check\n\nSaved." });
    if (!notes.some((n) => n.name === "Notes/Check")) throw Error("Saved as " + notes.map((n) => n.name).join(", "));
  });
  let found = {};
  await check("Installed providers are found", async () => {
    const { state } = await page.action("hello");
    found = state.tools.installed;
    return JSON.stringify(found);
  });
  if (PROVIDERS)
    for (const [provider, name] of [["claude", "Claudette"], ["codex", "Codette"]]) {
      let id;
      if (!found[provider]) {
        say(`skip  ${provider} (not installed)`);
        continue;
      }
      await check(`A ${provider} terminal starts`, async () => {
        ({ id } = await page.action("addAgent", { provider, name, folder }));
        await page.action("startTerminal", { id, cols: 200, rows: 30 });
        await shows(id, /welcome|sign in|log ?in|trust|get started/i, 60000);
        await delay(3000);
        const { running } = await page.action("terminal", { id });
        const text = (await screen(id)).replace(/\s+/g, " ").slice(-300);
        if (!running) throw Error("It stopped: " + text);
        await page.action("stop", { id });
        return text;
      });
      await check(`A ${provider} chat answers`, async () => {
        await until("the terminal to stop", async () => !(await page.action("terminal", { id })).running);
        const { chat } = await page.action("newChat", { id });
        await page.action("send", { id, chat: chat?.id, text: "Reply with the word ready. Do nothing else." });
        const items = await until("an answer", async () => {
          const { transcript } = await page.action("openChat", { id });
          const said = transcript.items.filter((x) => x.kind !== "user");
          return !transcript.busy && said.length && said;
        }, 120000);
        const answer = items.find((x) => x.kind === "text");
        if (!answer) throw Error(items.map((x) => x.text).filter(Boolean).join("\n").slice(0, 600) || "It ended without an answer.");
        if (!/ready/i.test(answer.text)) throw Error(answer.text.slice(0, 600));
        return answer.text.slice(0, 200);
      });
    }
  await check("Closing and reopening the window keeps agents running", async () => {
    const pid = daemonPid();
    await page.call("Browser.close").catch(() => {});
    await Promise.race([app.ended, delay(15000).then(() => Promise.reject(Error("The app did not close.")))]);
    if (!alive(pid)) throw Error("The background service stopped with the window.");
    await open();
    if (daemonPid() !== pid) throw Error("The window started a second background service.");
    const { running } = await page.action("terminal", { id: shell });
    if (!running) throw Error("The terminal stopped.");
    await shows(shell, /check-42/);
  });
  await check("Stopping a terminal ends it", async () => {
    await page.action("stop", { id: shell });
    await until("the terminal to stop", async () => !(await page.action("terminal", { id: shell })).running);
  });
} catch (e) {
  results.push(false);
  say("FAIL  " + e.message);
} finally {
  await page?.call("Browser.close").catch(() => {});
  if (app) await Promise.race([app.ended, delay(10000)]);
  if (app?.child.exitCode === null) app.child.kill();
  for (const pid of daemons)
    if (alive(pid)) {
      if (WINDOWS) execFileSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
      else process.kill(pid, "SIGTERM");
    }
  await delay(1000);
  const log = path.join(data, "daemon.log");
  if (fs.existsSync(log)) {
    const text = fs.readFileSync(log, "utf8").slice(-4000).trim();
    if (text) say("\nBackground service log:\n" + text);
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
say(`\n${results.filter(Boolean).length} of ${results.length} checks passed. Pictures are in ${pictures}.`);
process.exitCode = results.every(Boolean) ? 0 : 1;
