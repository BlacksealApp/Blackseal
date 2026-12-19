const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");

function fakeHome(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bsh-")));
  const before = { HOME: process.env.HOME, SHELL: process.env.SHELL, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.HOME = home;
  process.env.SHELL = "/bin/sh";
  delete process.env.CODEX_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  t.after(() => {
    for (const [k, v] of Object.entries(before))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return home;
}

module.exports = { fakeHome };
