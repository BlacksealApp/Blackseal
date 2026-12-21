const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const files = require("../core/files.cjs"),
  { fakeHome } = require("./fakes.cjs");

const folder = (t, name = "work") => {
  const d = path.join(fakeHome(t), name);
  fs.mkdirSync(d, { recursive: true });
  return d;
};

test("adopt leaves files already inside the folder where they are", (t) => {
  const root = folder(t),
    inside = path.join(root, "12-a.txt");
  fs.writeFileSync(inside, "hi");
  const [one] = files.adopt(root, { paths: [inside] });
  assert.equal(one.path, fs.realpathSync(inside));
  assert.equal(one.name, "12-a.txt");
  assert.equal(one.size, 2);
  assert.deepEqual(fs.readdirSync(root), ["12-a.txt"]);
});

test("adopt copies outside files and pasted bytes into one uploads folder, privately", (t) => {
  const root = folder(t),
    outside = path.join(folder(t, "elsewhere"), "photo one.png");
  fs.writeFileSync(outside, "PNG");
  const got = files.adopt(root, {
    paths: [outside],
    blobs: [{ name: "../../evil name?.txt", data: Buffer.from("secret text").toString("base64") }],
  });
  assert.equal(got.length, 2);
  const real = fs.realpathSync(root);
  for (const f of got) {
    assert.ok(f.path.startsWith(real + path.sep + "uploads-"), f.path);
    assert.equal(path.dirname(f.path), path.dirname(got[0].path));
    assert.equal((fs.statSync(f.path).mode & 0o777).toString(8), "600");
  }
  assert.equal(got[0].name, "photo one.png");
  assert.equal(got[1].name, "evil name_.txt");
  assert.equal(fs.readFileSync(got[1].path, "utf8"), "secret text");
  assert.equal(fs.readFileSync(outside, "utf8"), "PNG");
});

test("adopt refuses folders, relative paths, too many files and big pasted data", (t) => {
  const root = folder(t),
    other = folder(t, "other");
  assert.throws(() => files.adopt(root, { paths: [other] }), /Folders can't be attached/);
  assert.throws(() => files.adopt(root, { paths: ["relative.txt"] }), /regular file/);
  assert.throws(() => files.adopt(root, { paths: [path.join(other, "missing.txt")] }));
  assert.throws(
    () => files.adopt(root, { blobs: Array.from({ length: 21 }, () => ({ name: "a", data: "" })) }),
    /up to 20/,
  );
  assert.throws(() => files.adopt(root, { blobs: [{ data: "" }] }), /under 50 MB/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("isSecret flags credential folders and files, env files and tickets", () => {
  const home = "/Users/x";
  const secret = (f, extra) => files.isSecret(f, { home, ...extra });
  for (const f of [
    "/Users/x/.ssh/id_ed25519",
    "/Users/x/.aws/credentials",
    "/Users/x/.config/gh/hosts.yml",
    "/Users/x/Library/Keychains/login.keychain-db",
    "/Users/x/.claude/.credentials.json",
    "/Users/x/.codex/auth.json",
    "/Users/x/.npmrc",
    "/Users/x/.git-credentials",
    "/Users/x/project/.env",
    "/Users/x/project/.env.local",
    "/tmp/session.ticket",
    "/USERS/X/.SSH/KEY",
    "/Users/x/.\u017fsh/key",
    "/Users/x/project/.env/production",
  ])
    assert.equal(secret(f), true, f);
  for (const f of [
    "/Users/x/project/environment.ts",
    "/Users/x/project/.envrc.md",
    "/Users/x/.sshd/x",
    "/Users/x/notes/ssh.md",
    "/Users/x/.claude/settings.json",
  ])
    assert.equal(secret(f), false, f);
  assert.equal(secret("/vault/keys/a.txt", { folders: ["/vault/keys"] }), true);
  assert.equal(secret("/vault/keysmith/a.txt", { folders: ["/vault/keys"] }), false);
});

test("opensDirectly is true for documents and media, false for code and unknown types", () => {
  for (const f of ["a.PNG", "b.pdf", "c.md", "d.xlsx", "e.mov", "f.usdz"]) assert.equal(files.opensDirectly(f), true, f);
  for (const f of ["a.js", "b.sh", "c.app", "d.command", "e.html", "noext", "f.png.exe"]) assert.equal(files.opensDirectly(f), false, f);
});

test("only the latest preview watch publishes, including same-turn replacement and repeated close", async t => {
  const root = folder(t), events = [], view = files.previews(e => events.push(e));
  t.after(view.closeAll);
  for (const name of ["first", "second"]) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    view.watch("a", dir);
  }
  await new Promise(setImmediate);
  assert.equal(events.length, 1);
  view.watch("a", root);
  view.close("a");
  view.close("a");
  await new Promise(setImmediate);
  assert.equal(events.length, 1);
});

test("preview listing and resolution exclude directories, hidden paths and redirects", async t => {
  const root = folder(t), events = [], view = files.previews((_, e) => events.push(e));
  t.after(view.closeAll);
  const file = path.join(root, "image.png");
  fs.writeFileSync(file, "image");
  fs.writeFileSync(path.join(root, ".hidden.png"), "");
  fs.symlinkSync(file, path.join(root, "alias.png"));
  fs.mkdirSync(path.join(root, "dir.png"));
  view.watch("a", root);
  await new Promise(setImmediate);
  assert.deepEqual(events[0].items.map(f => f.path), [file]);
  assert.equal(view.resolve("a", file), file);
  for (const name of ["dir.png", ".hidden.png", "alias.png"]) assert.equal(view.resolve("a", name), null);
  fs.renameSync(root, root + "-old");
  fs.symlinkSync(root + "-old", root);
  assert.equal(view.resolve("a", file), null);
});
