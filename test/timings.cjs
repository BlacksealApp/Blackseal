const cp = require("node:child_process");
const { service } = require("./services.cjs"),
  { fakeLog, until } = require("./fakes.cjs");

const runs = Number(process.argv[2]) || 7;
const median = (list) => Math.round(list.toSorted((a, b) => a - b)[list.length >> 1] * 10) / 10;

async function withService(body) {
  const cleanup = [];
  try {
    return await body(service({ after: (f) => cleanup.push(f) }));
  } finally {
    for (const f of cleanup) await f();
  }
}

async function measure() {
  const cold = [],
    first = [],
    warm = [],
    open = [],
    idle = [];
  for (let n = 0; n < runs; n++)
    await withService(async (s) => {
      let from = performance.now();
      const c = await s.connect();
      cold.push(performance.now() - from);
      const { id } = await c.must("addAgent", { name: "Vega", provider: "claude" });
      const chats = [];
      for (let m = 0; m < 3; m++) {
        if (m === 2) chats.push((await c.must("newChat", { id })).chat?.id);
        from = Date.now();
        const sent = await c.must("send", { id, text: "message " + m + " " + n });
        if (!m) chats.push(sent.chat);
        const got = await until(() => fakeLog(s.home).find((l) => l.got === "message " + m + " " + n));
        (m === 1 ? warm : first).push(got.at - from);
        await until(async () => !(await c.must("openChat", { id })).transcript.busy);
      }
      for (let k = 0; k < 6; k++) {
        from = performance.now();
        await c.must("openChat", { id, chat: chats[k % chats.length] });
        open.push(performance.now() - from);
      }
      const { pid } = await c.must("status");
      await new Promise((done) => setTimeout(done, 1000));
      const ticks = () => cp.execFileSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" }).trim().split(":").reduce((a, b) => a * 60 + Number(b), 0);
      const before = ticks();
      await new Promise((done) => setTimeout(done, 5000));
      idle.push(((ticks() - before) / 5) * 100);
    });
  return {
    "cold start to welcome, ms": median(cold),
    "send that starts the provider, ms": median(first),
    "send to a running provider, ms": median(warm),
    "chat switch, ms": median(open),
    "idle CPU, % of a core": median(idle),
  };
}

(async () => {
  console.table(await measure());
  process.exit(0);
})();
