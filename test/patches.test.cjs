require("../scripts/strip.cjs");
const test = require("node:test"), assert = require("node:assert/strict");

function changes(before, after) {
  const known = new Map(before.mail.map(m => [m.id, JSON.stringify(m)])), kept = new Set(after.mail.map(m => m.id));
  const set = after.mail.filter(m => known.get(m.id) !== JSON.stringify(m)), drop = [...known.keys()].filter(id => !kept.has(id));
  return [["mail", { set, drop }], ["state", { prefs: after.prefs }]];
}

test("mail and preferences converge after every batching of three inserts, edits or drops", async t => {
  const state = { mail: [], prefs: {}, agents: [], live: {} };
  let shown = structuredClone(state);
  let receive;
  const snapshot = () => structuredClone(state);
  global.window = { desk: {
    listen(fn) { receive = fn; },
    async action() { return { state: snapshot() }; },
  } };
  t.after(() => { delete global.window; });
  const store = await import("../ui/js/store.js");
  await store.connect();
  const flush = trace => {
    const fresh = snapshot();
    for (const [event, value] of changes(shown, fresh)) receive(event, structuredClone(value));
    shown = fresh;
    for (const key of ["mail", "prefs"]) assert.deepEqual(store.desk[key], fresh[key], trace + " " + key);
  };
  let id = 0;
  for (let sequence = 0; sequence < 64; sequence++) {
    for (let mask = 0; mask < 4; mask++) {
      const mail = state.mail = [];
      flush("reset");
      let trace = "";
      for (let step = 0; step < 3; step++) {
        const op = (sequence >> (step * 2)) & 3;
        trace += ["insert ", "earlier ", "edit ", "drop "][op];
        if (op < 2) mail.unshift({ id: String(++id), at: 10 - op, read: false });
        if (op === 2 && mail.length) mail.at(-1).read = !mail.at(-1).read;
        if (op === 3) mail.pop();
        state.prefs = { sounds: Boolean(op & 1) };
        if (step === 2 || mask & (1 << step)) {
          flush(trace);
          trace += "| ";
        }
      }
    }
  }
});
