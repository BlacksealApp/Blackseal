const test = require("node:test"),
  assert = require("node:assert/strict");
const cp = require("node:child_process"),
  fs = require("node:fs");

test("temporary signing password uses only stdin and failed imports are redacted", async (t) => {
  const calls = [];
  let fail = false;
  t.mock.method(cp, "execFileSync", (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (cmd === "/usr/bin/security" && fail) throw Error(opts.input);
    return calls.length === 5
      ? "A".repeat(40) + ' "Blackseal Local Signing"'
      : "";
  });
  require("node:module").syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    require("node:module").syncBuiltinESMExports();
  });
  const { ensureIdentity } = await import("../scripts/signing.mjs");
  assert.equal(ensureIdentity(), "A".repeat(40));
  const pass = calls[2].opts.input.trim();
  assert.match(pass, /^[0-9a-f]{36}$/);
  assert.deepEqual(calls[3].args, ["-i"]);
  assert.ok(calls[3].opts.input.includes(" -P " + pass + " "));
  for (const { args, opts } of calls)
    assert.ok(!JSON.stringify([args, opts.env]).includes(pass));
  for (const failure of [false, true]) {
    if (failure) {
      fail = true;
      assert.throws(
        ensureIdentity,
        /^Error: Signing identity import failed\.$/,
      );
    }
    assert.equal(
      fs.existsSync(calls.findLast((c) => c.opts.cwd).opts.cwd),
      false,
    );
  }
});
