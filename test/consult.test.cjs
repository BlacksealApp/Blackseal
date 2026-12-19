const test = require("node:test"),
  assert = require("node:assert/strict");
const { consult } = require("../core/consult.cjs");
function fixture() {
  return {
    sender: "a0",
    state: {
      panes: [
        { id: "a0", name: "Caller" },
        { id: "a1", provider: "claude", model: "opus", name: "Vesper" },
        { id: "a2", provider: "codex", name: "Orion" },
      ],
    },
    jobs: new Map([["a0", { chat: true }]]),
    servers: [],
    status() {},
    binary: (p) => p,
    message: "Review the assumption.",
    to: "Orion",
  };
}
test("one bounded second opinion per advisor, no reused session or fast mode", async () => {
  const opts = fixture();
  for (const to of ["Vesper", "Orion"]) {
    opts.to = to;
    opts.launch = (c) => {
      assert.equal(c.session, undefined);
      assert.ok(
        c.args.includes(
          to === "Vesper" ? "--no-session-persistence" : 'sandbox_mode="read-only"',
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
    { sender: "a1" },
    { to: "Nobody" },
    { message: " " },
    { state: { ...opts.state, consults: false } },
  ])
    await assert.rejects(consult({ ...opts, ...override }));
  opts.jobs.set("a2", { chat: true });
  await assert.rejects(consult(opts), /busy/);
});
test("failed launches and cancellation release the advisor", async () => {
  const opts = fixture();
  await assert.rejects(
    consult({
      ...opts,
      to: "Vesper",
      launch() {
        throw Error("no binary");
      },
    }),
    /no binary/,
  );
  assert.equal(opts.jobs.size, 1);
  opts.to = "Orion";
  opts.launch = (c) => ({ kill: () => c.finish(true) });
  const p = consult(opts);
  opts.jobs.get("a2").term.kill();
  await assert.rejects(p, /stopped/);
  assert.equal(opts.jobs.size, 1);
});
