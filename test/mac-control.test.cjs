const test = require("node:test"),
  assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const macControl = require("../core/mac-control.cjs");

function fixture(answer) {
  const launched = [],
    children = [];
  const launch = (exe, args, options) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stdin: new PassThrough(),
      requests: [],
      kill() {
        this.killed = true;
        this.emit("exit", null);
      },
    });
    child.stdin.on("data", (d) => {
      for (const line of String(d).split("\n").filter(Boolean)) {
        const request = JSON.parse(line);
        child.requests.push(request);
        answer?.(child, request);
      }
    });
    launched.push({ exe, args, options });
    children.push(child);
    return child;
  };
  return { control: macControl("/fake/helper", launch), launched, children };
}

test("one helper answers several requests in turn", async () => {
  const { control, launched, children } = fixture((child, r) =>
    child.stdout.write(JSON.stringify({ apps: [r.action] }) + "\n"),
  );
  assert.deepEqual(await control.ask({ action: "apps" }), { apps: ["apps"] });
  assert.deepEqual(await control.ask({ action: "inspect" }), { apps: ["inspect"] });
  assert.equal(launched.length, 1);
  assert.equal(launched[0].exe, "/fake/helper");
  assert.deepEqual(children[0].requests, [{ action: "apps" }, { action: "inspect" }]);
  control.stop();
});

test("an error reply rejects with its message", async () => {
  const { control } = fixture((child) => child.stdout.write('{"error":"Accessibility is off"}\n'));
  await assert.rejects(control.ask({ action: "press" }), /Accessibility is off/);
});

test("a reply split over chunks is read once complete, and junk is refused", async () => {
  const split = fixture((child) => {
    child.stdout.write('{"ok":');
    setImmediate(() => child.stdout.write("true}\n"));
  });
  assert.deepEqual(await split.control.ask({}), { ok: true });
  const junk = fixture((child) => child.stdout.write("garbage\n"));
  await assert.rejects(junk.control.ask({}), /Invalid reply/);
});

test("a helper that exits mid-request rejects and the next request starts a fresh one", async () => {
  let first = true;
  const { control, launched, children } = fixture((child) => {
    if (first) {
      first = false;
      return setImmediate(() => child.emit("exit", 1));
    }
    child.stdout.write('{"fine":1}\n');
  });
  await assert.rejects(control.ask({}), /stopped/);
  assert.deepEqual(await control.ask({}), { fine: 1 });
  assert.equal(launched.length, 2);
  assert.notEqual(children[0], children[1]);
});

test("a helper that never answers is killed after the timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { control, children } = fixture();
  const pending = control.ask({});
  const settled = assert.rejects(pending, /did not respond/);
  t.mock.timers.tick(10000);
  await settled;
  assert.equal(children[0].killed, true);
});

test("stop kills the helper", async () => {
  const { control, children } = fixture((child) => child.stdout.write("{}\n"));
  await control.ask({});
  control.stop();
  assert.equal(children[0].killed, true);
});
