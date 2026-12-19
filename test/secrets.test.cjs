const test = require("node:test"),
  assert = require("node:assert/strict");
const secrets = require("../core/secrets.cjs");

test("a sealed secret opens only after the window has taught the service its plain text", () => {
  const s = secrets();
  assert.throws(() => s.open("sealed-1", "OpenRouter"), /unlock your Mac Keychain to use OpenRouter/);
  s.learn({ "sealed-1": "plain-1", "sealed-2": 42, "sealed-3": null });
  assert.equal(s.open("sealed-1", "OpenRouter"), "plain-1");
  assert.throws(() => s.open("sealed-2", "x"));
  assert.throws(() => s.open("sealed-3", "x"));
});

test("learning nothing or garbage changes nothing", () => {
  const s = secrets();
  s.learn();
  s.learn(null);
  assert.throws(() => s.open("a", "x"));
});

test("missing lists the sealed keys and servers the service cannot open yet", () => {
  const s = secrets();
  const state = {
    keys: { openrouter: "sealed-key" },
    servers: [{ name: "a", sealed: "sealed-server" }, { name: "b" }],
  };
  assert.deepEqual(s.missing(state), ["sealed-key", "sealed-server"]);
  s.learn({ "sealed-key": "k" });
  assert.deepEqual(s.missing(state), ["sealed-server"]);
  s.learn({ "sealed-server": "v" });
  assert.deepEqual(s.missing(state), []);
  assert.deepEqual(s.missing({ servers: [] }), []);
});
