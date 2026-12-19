const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path"),
  http = require("node:http"),
  { makeDesk, fakeClaude, install } = require("./fakes.cjs");

test("launch isolates saved MCP values across child processes and removes access on cleanup", async (t) => {
  const { desk, home } = makeDesk(t, (dir) => {
    fakeClaude(dir);
    install(dir, "codex", "#!/bin/sh\nexit 1\n");
  });
  const remote = http.createServer((req, res) =>
    res.end(req.headers.authorization),
  );
  await new Promise((resolve) => remote.listen(0, "127.0.0.1", resolve));
  t.after(() => remote.close());
  const configs = {
    a: {
      command: "/bin/sh",
      args: ["-c", 'printf "%s" "$TOKEN"'],
      env: { TOKEN: "fake-alpha" },
    },
    b: {
      command: "/bin/sh",
      args: ["-c", 'printf "%s" "$TOKEN"'],
      env: { TOKEN: "fake-beta" },
    },
    c: {
      url: "http://127.0.0.1:" + remote.address().port,
      headers: { Authorization: "fake-gamma" },
    },
  };
  desk.secrets.open = (name) => JSON.stringify(configs[name]);
  const enabled = Object.keys(configs);
  desk.state.servers = enabled.map((name) => ({ name, sealed: name }));
  for (const provider of ["claude", "codex"])
    for (const terminal of [true, false]) {
      const run = await desk.launch.prepare(
        { name: "test", provider, enabled },
        home,
        { terminal },
      );
      try {
        const file =
          provider === "claude" ? fs.readFileSync(run.cfg, "utf8") : "";
        assert.doesNotMatch(
          JSON.stringify([run.args, run.env, file]),
          /fake-(alpha|beta|gamma)/,
        );
        const servers = file
          ? JSON.parse(file).mcpServers
          : Object.fromEntries(
              enabled.map((name) => [
                name,
                require("@iarna/toml").parse(
                  run.args.find((x) =>
                    x.startsWith("mcp_servers." + name + "="),
                  ),
                ).mcp_servers[name],
              ]),
            );
        for (const name of ["a", "b"]) {
          const s = servers[name];
          const child = require("node:child_process").spawn(s.command, s.args, {
            env: { ...run.env, ...s.env },
          });
          child.stdin.end();
          assert.equal(
            await require("node:stream/consumers").text(child.stdout),
            configs[name].env.TOKEN,
          );
        }
        assert.equal(await (await fetch(servers.c.url)).text(), "fake-gamma");
        assert.equal(
          (
            await fetch(servers.c.url, {
              headers: { origin: "https://example.org" },
            })
          ).status,
          403,
        );
        run.cleanup();
        assert.equal(fs.existsSync(servers.a.args[1]), false);
        await assert.rejects(fetch(servers.c.url));
      } finally {
        run.cleanup();
      }
    }
});
