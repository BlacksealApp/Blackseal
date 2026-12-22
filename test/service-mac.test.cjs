const test = require("node:test"),
  assert = require("node:assert/strict"),
  cp = require("node:child_process");
const { until, fakeLog } = require("./fakes.cjs"),
  { SERVICES, service } = require("./services.cjs"),
  { tool, holder } = require("./tickets.cjs");

const MAC = { timeout: 60000, skip: process.platform !== "darwin" };
const awake = (pid) =>
  cp
    .execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.trim().split(/\s+/)[1] === String(pid) && line.includes("caffeinate")).length;

for (const kind of Object.keys(SERVICES)) {
  test(kind + ": taking Mac control away stops requests that are waiting or being answered", MAC, async (t) => {
    const s = service(t, kind),
      c = await s.connect(),
      { id } = await c.must("addAgent", { name: "Vega", provider: "claude" });
    await c.must("send", { id, text: "hello" });
    await until(() => fakeLog(s.home).some((l) => l.got));
    const ticket = holder(s.home, "hello"),
      use = (action) => tool(ticket, "desktop", { action });
    await assert.rejects(use("inspect"), /turn on Mac control/);
    for (const all of [false, true])
      for (const stage of ["control", "share"]) {
        const asked = [],
          started = Promise.withResolvers(),
          resume = Promise.withResolvers();
        c.decide = async (m) => {
          asked.push(m.kind);
          if (m.kind === stage) {
            started.resolve();
            await resume.promise;
          }
          return true;
        };
        await c.must("grant", { id, all });
        const first = use("inspect");
        await started.promise;
        const second = use("click");
        const outcomes = Promise.allSettled([first, second]);
        await c.must("snapshot");
        await c.must("revoke");
        await c.must("grant", { id, all });
        resume.resolve();
        assert.deepEqual((await outcomes).map((o) => o.status), ["rejected", "rejected"]);
        assert.deepEqual(asked, stage === "control" ? ["control"] : ["control", "share"]);
        c.decide = () => true;
        assert.equal(await use("click"), true);
        await c.must("revoke");
        await assert.rejects(use("click"), /turn on Mac control/);
      }
  });

  test(kind + ": the Mac stays awake only while an agent is open and the setting is on", MAC, async (t) => {
    const s = service(t, kind),
      c = await s.connect(),
      { id } = await c.must("addAgent", { name: "Vega", provider: "claude" }),
      keep = (on) => c.must("pref", { key: "keepAwake", value: on });
    await keep(true);
    assert.equal(awake(s.pid()), 0);
    await c.must("send", { id, text: "slow" });
    await until(() => awake(s.pid()) === 1);
    await keep(false);
    await until(() => awake(s.pid()) === 0);
    await keep(true);
    await until(() => awake(s.pid()) === 1);
    await c.must("stop", { id });
    await until(() => awake(s.pid()) === 0);
  });
}
