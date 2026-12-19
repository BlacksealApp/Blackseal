const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { execFileSync } = require("node:child_process");

module.exports = async function project({ home, action, click, type, until, menu, capture }) {
  const cwd = path.join(home, "Sample Project");
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(cwd, "sample.txt"), "baseline\n");
  git("add", "sample.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "baseline");
  const sheet = ".sheet--na:not(.out) ";
  const field = name => click(sheet + "[data-field=" + name + "]");
  const input = (name, value) => type(sheet + "[data-text=" + name + "]", value);
  const save = async () => {
    await click(sheet + "[data-save]");
    await until('!document.querySelector(".sheet--na:not(.out)")');
  };
  await click(".sidebar [data-act=newAgent]");
  await field("kind");
  await menu("Local Model");
  await input("name", "Orbit");
  await input("model", "small");
  await input("url", "http://127.0.0.1:11435");
  await input("serve", "fixture-only");
  await click(sheet + "summary");
  await field("copy");
  await save();
  const snapshot = async () => (await action("snapshot", {})).agents.find(a => a.name === "Orbit");
  const original = await snapshot();
  const { worktree, endpoint } = original;
  assert.equal(worktree?.repo, cwd);
  assert.ok(fs.realpathSync(worktree.path).startsWith(home + "/data/worktrees/"));
  assert.ok(worktree.branch.endsWith(original.id.slice(0, 24)));
  assert.deepEqual(endpoint, { kind: "local", url: "http://127.0.0.1:11435", preset: "ollama", serve: "fixture-only" });
  await click(".toolbar [data-act=inspector]");
  for (const change of ["effort", "model"]) {
    await click(".inspector [data-act=editAgent]");
    if (change === "effort") {
      await field("effort");
      await menu("High");
    } else await input("model", "larger");
    await save();
    const current = await snapshot();
    assert.deepEqual(current.endpoint, endpoint);
    assert.deepEqual(current.worktree, worktree);
    assert.equal(current.provider, "claude");
    assert.equal(current.effort, "high");
    assert.equal(current.model, change === "model" ? "larger" : "small");
  }
  fs.writeFileSync(path.join(worktree.path, "sample.txt"), "review <change>\n");
  fs.writeFileSync(path.join(worktree.path, "extra.txt"), "draft");
  await click(".inspector [data-act=changes]");
  await until('document.querySelector(".sheet:not(.out) pre")?.textContent.includes("Untracked  extra.txt")');
  await until('document.querySelector(".sheet:not(.out) pre + pre")?.textContent.includes("+review <change>")');
  await capture("Reviewing a separate copy without changing the original project");
  await click(".sheet:not(.out) [data-close]");
  const file = path.join(worktree.path, "example.png");
  fs.writeFileSync(file, require("electron").nativeImage.createFromBitmap(Buffer.alloc(32 * 32 * 4, 255), { width: 32, height: 32 }).toPNG());
  await click(".inspector [data-act=recentFiles]");
  await until('document.querySelector(".pg-item b")?.textContent === "example.png"');
  await until('document.querySelector(".pg-thumb img")?.naturalWidth > 0');
  await click(".pg-item");
  await click(".sheet:not(.out) [data-close]");
  assert.equal(await action("previewFile", { id: original.id, path: file }), null);
  assert.equal(git("status", "--porcelain"), "");
  console.log("Local endpoint edits and separate-copy review passed");
};
