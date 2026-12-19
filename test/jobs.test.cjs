const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const jobs = require("../core/jobs.cjs");

const id = "49af0281-5065-4d01-856f-547f818b5f79";

test("a conversation running in the background is found by its session id", () => {
  const list = JSON.stringify([
    { kind: "interactive", sessionId: id, pid: 1 },
    { kind: "background", id: "49af0281", sessionId: id, status: "busy" },
    { kind: "background", id: "aaaa1111", sessionId: "other" },
  ]);
  assert.deepEqual(jobs.ownerIn(list, id), {
    id: "49af0281",
    busy: true,
    cwd: null,
  });
  assert.equal(jobs.ownerIn(list, "0dc9e4d3-d166-4c91-a7fe-9d29cd4b1a29"), null);
  assert.equal(
    jobs.ownerIn(JSON.stringify([{ kind: "interactive", sessionId: id }]), id),
    null,
  );
  assert.equal(jobs.ownerIn("not json", id), undefined);
  assert.equal(
    jobs.ownerIn(
      JSON.stringify([{ kind: "background", id: "../x", sessionId: id }]),
      id,
    ),
    null,
  );
});

test("launch files a background session rereads come back, only in Blackseal's folders", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bs-jobs-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const launch = path.join(root, "launch"),
    gone = path.join(root, "tmp-run");
  fs.mkdirSync(launch);
  const kept = path.join(launch, "keep.json");
  fs.writeFileSync(kept, '{"mcpServers":{"x":{}}}');
  const dir = path.join(root, "jobs", "49af0281");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "state.json"),
    JSON.stringify({
      respawnFlags: [
        "--settings",
        path.join(gone, "a.settings.json"),
        "--mcp-config",
        path.join(gone, "a.json"),
        "--mcp-config",
        kept,
        "--settings",
        '{"fastMode":true}',
        "--mcp-config",
        "/etc/elsewhere.json",
      ],
    }),
  );
  fs.mkdirSync(path.join(root, "jobs", "broken"));
  fs.writeFileSync(path.join(root, "jobs", "broken", "state.json"), "{");

  const paths = jobs.launchPaths(path.join(root, "jobs"));
  assert.ok(paths.has(kept));
  assert.ok(paths.has(path.join(gone, "a.json")));

  const restored = jobs.restore(paths, [launch + path.sep, gone + path.sep]);
  assert.deepEqual(restored.sort(), [
    path.join(gone, "a.json"),
    path.join(gone, "a.settings.json"),
  ]);
  assert.equal(fs.readFileSync(path.join(gone, "a.settings.json"), "utf8"), "{}");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(gone, "a.json"))), {
    mcpServers: {},
  });
  assert.equal(fs.readFileSync(kept, "utf8"), '{"mcpServers":{"x":{}}}');
  assert.equal(fs.existsSync("/etc/elsewhere.json"), false);
  assert.deepEqual(jobs.launchPaths(path.join(root, "missing")).size, 0);
});

test("owner tells a failed CLI call (undefined) from a session that is not running (null)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-owner-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = (name, body) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
    return file;
  };
  const broken = make("broken", "exit 1");
  const empty = make("empty", "echo '[]'");
  const found = make(
    "found",
    `echo '[{"kind":"background","id":"49af0281","sessionId":"${id}","status":"idle"}]'`,
  );
  assert.equal(await jobs.owner(broken, id, {}), undefined);
  assert.equal(await jobs.owner(undefined, id, {}), undefined);
  assert.equal(await jobs.owner(empty, id, {}), null);
  assert.equal(await jobs.owner(empty, "not-a-session", {}), null);
  assert.deepEqual(await jobs.owner(found, id, {}), {
    id: "49af0281",
    busy: false,
    cwd: null,
  });
});

test("restore keeps to real folders: sibling prefixes and symlinked parents are refused", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bs-restore-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const launch = path.join(root, "bs-launch"),
    sibling = path.join(root, "bs-launch-evil"),
    outside = path.join(root, "outside");
  fs.mkdirSync(launch);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(launch, "link"));
  const attempts = [
    path.join(sibling, "a.json"),
    path.join(launch, "link", "b.json"),
    path.join(launch, "..", "outside", "c.json"),
  ];
  assert.deepEqual(jobs.restore(attempts, [launch]), []);
  assert.deepEqual(jobs.restore(attempts, [path.join(root, "bs-")]), []);
  assert.equal(fs.existsSync(sibling), false);
  assert.deepEqual(fs.readdirSync(outside), []);
  const fine = path.join(launch, "sub", "d.json");
  assert.deepEqual(jobs.restore([fine], [launch]), [fine]);
  assert.equal(fs.readFileSync(fine, "utf8"), '{"mcpServers":{}}');
});
