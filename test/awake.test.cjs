const test = require("node:test"), assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const awake = require("../core/awake.cjs");

test("keep-awake tracks the latest preference and job through every four-step stop and exit order", () => {
  for (let sequence = 0; sequence < 625; sequence++) {
    const state = { prefs: { keepAwake: true } }, jobs = new Map(), owned = new Set();
    let kills = 0, starts = 0, trace = "";
    const update = awake({ state, jobs }, () => {
      const child = new EventEmitter();
      starts++;
      child.kill = () => { kills++; return child.killed = true; };
      owned.add(child);
      return child;
    });
    const settle = () => {
      for (const child of [...owned]) if (child.killed) {
        owned.delete(child);
        child.emit("exit");
      }
      const job = jobs.get(1);
      assert.equal(owned.size, Number(Boolean(state.prefs.keepAwake && (job?.chat || job?.advisor))), trace);
      assert.equal(starts - kills, owned.size, trace);
    };
    for (let n = sequence, i = 0; i < 4; n = Math.floor(n / 5), i++) {
      const op = n % 5;
      trace += ["chat ", "advisor ", "shell ", "toggle ", "exit "][op];
      if (op === 4) settle();
      else {
        if (op === 3) state.prefs.keepAwake = !state.prefs.keepAwake;
        else jobs.set(1, [{ chat: true }, { advisor: true }, {}][op]);
        update();
      }
    }
    settle();
    jobs.clear();
    update();
    settle();
  }
});

test("macOS keep-awake helper exits after the last chat ends", { skip: process.platform !== "darwin", timeout: 5000 }, async t => {
  const jobs = new Map([[1, { chat: true }]]);
  let helper;
  const update = awake({ state: { prefs: { keepAwake: true } }, jobs }, (...args) => {
    helper = require("node:child_process").spawn(...args);
    return helper;
  });
  update();
  t.after(() => { if (helper.exitCode === null && !helper.killed) helper.kill(); });
  await once(helper, "spawn");
  const exit = once(helper, "exit");
  jobs.clear();
  update();
  await exit;
});

test("shutdown never restarts an exiting helper while jobs still exist", () => {
  const jobs = new Map([[1, { advisor: true }]]);
  const child = new EventEmitter();
  let launches = 0;
  child.kill = () => { child.killed = true; };
  const update = awake({ state: { prefs: { keepAwake: true } }, jobs }, () => {
    launches++;
    return child;
  });
  update();
  update(true);
  assert.ok(child.killed);
  child.emit("exit");
  assert.equal(launches, 1);
});
