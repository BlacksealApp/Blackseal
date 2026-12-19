const test = require("node:test");
const assert = require("node:assert/strict");
const control = require("../core/control.cjs");

for (const all of [false, true]) {
  for (const stage of ["control", "share"]) {
    test("replacing " + (all ? "organization" : "agent") + " access during " + stage + " invalidates pending and queued requests", async t => {
      const started = Promise.withResolvers(), resume = Promise.withResolvers();
      const calls = [];
      const agent = "vega";
      const service = control({
        state: {}, jobs: new Map(), sync() {}, agent: () => ({ name: "Vega" }),
        launch: { chatty: () => true },
        async ask(kind) {
          calls.push(kind);
          if (kind === stage) {
            started.resolve();
            await resume.promise;
          }
          return true;
        },
      });
      t.after(service.revoke);
      service.grant({ agent, all });
      const pending = service.use(agent, null, { action: "inspect" });
      await started.promise;
      const queued = service.use(agent, null, { action: "click" });
      service.revoke();
      service.grant({ agent, all });
      resume.resolve();
      const outcomes = await Promise.allSettled([pending, queued]);
      assert.deepEqual(outcomes.map(o => o.status), ["rejected", "rejected"]);
      assert.deepEqual(calls, stage === "control" ? ["control"] : ["control", "share"]);
      assert.equal(await service.use(agent, null, { action: "click" }), true);
    });
  }
}
