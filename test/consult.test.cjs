const test = require("node:test"),
  assert = require("node:assert/strict");
const { consult } = require("../core/consult.cjs");
function fixture() {
  return {
    sender: 0,
    state: {
      panes: [
        {},
        { provider: "claude", model: "opus", name: "Vesper" },
        { provider: "codex", name: "Orion" },
      ],
    },
    jobs: new Map([[0, { chat: true }]]),
    servers: [],
    status() {},
    binary: (p) => p,
    message: "Review the assumption.",
    to: 2,
  };
}
test("one bounded second opinion per advisor, no reused session or fast mode", async () => {
  const opts = fixture();
  for (const to of [2, 3]) {
    opts.to = to;
    opts.launch = (c) => {
      assert.equal(c.session, undefined);
      assert.ok(
        c.args.includes(
          to === 2 ? "--no-session-persistence" : 'sandbox_mode="read-only"',
        ),
      );
      assert.ok(!c.args.includes("fast"));
      queueMicrotask(() => {
        c.notify("reply", "Advice");
        c.finish(false);
      });
      return { kill() {} };
    };
    assert.equal((await consult(opts)).answer, "Advice");
    assert.equal(opts.jobs.size, 1);
    await assert.rejects(consult(opts), /One consultation/);
  }
});
test("no recursion, hidden shell requests, opt-out bypass or busy model interruptions", async () => {
  const opts = fixture();
  for (const override of [
    { sender: 1 },
    { to: 4 },
    { message: " " },
    { state: { ...opts.state, consults: false } },
  ])
    await assert.rejects(consult({ ...opts, ...override }));
  opts.jobs.set(1, { chat: true });
  await assert.rejects(consult(opts), /busy/);
});
test("failed launches and cancellation release the advisor", async () => {
  const opts = fixture();
  await assert.rejects(
    consult({
      ...opts,
      launch() {
        throw Error("no binary");
      },
    }),
    /no binary/,
  );
  assert.equal(opts.jobs.size, 1);
  opts.to = 3;
  opts.launch = (c) => ({ kill: () => c.finish(true) });
  const p = consult(opts);
  opts.jobs.get(2).term.kill();
  await assert.rejects(p, /stopped/);
  assert.equal(opts.jobs.size, 1);
});
