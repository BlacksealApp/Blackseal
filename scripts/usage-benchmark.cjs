const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const revision = "synthetic-v1";
const cases = [
  ["label", "menu.html", "Change the aria-label and visible text of the orchard button to Visit Orchard.", '<button id="orchard" aria-label="Garden">Garden</button>', '<button id="orchard" aria-label="Visit Orchard">Visit Orchard</button>', i => `<button id="fruit-${i}" aria-label="Fruit ${i}">Fruit ${i}</button>`],
  ["layout", "fruit.css", "Change only the column gap on .basket to 12px.", ".basket { display: grid; gap: 4px 6px; }", ".basket { display: grid; gap: 4px 12px; }", i => `.row-${i} { display: grid; gap: ${i % 6}px 8px; }`],
  ["validation", "orders.js", "Require at least one apple in validOrder, retaining the upper bound.", "const validOrder = apples => apples >= 0 && apples <= 40;", "const validOrder = apples => apples >= 1 && apples <= 40;", i => `const validCrate${i} = n => n >= 0 && n <= ${i + 1};`],
];
function run(provider, pilot, round) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "usage-check-"));
  try {
    for (const [task, file, goal, before, after, generate] of cases) {
      const src = Array.from({ length: 80 }, (_, i) => i === 40 ? before : generate(i)).join("\n");
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), src);
      const lines = src.split("\n");
      const offset = lines.findIndex((line) => line.includes(before));
      if (offset < 0) throw Error("Missing fixture");
      const excerpt = pilot ? require("../core/code-index.cjs").excerpt(src, Math.max(1, offset - 4), 11).text : src;
      const prompt = [goal, "No tools. Return only the complete modified line, retaining all other formatting. No fences.", file, excerpt].join("\n");
      const options = {
        codex: ["exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--json", "-c", 'model_reasoning_effort="low"', "-"],
        claude: ["-p", "--no-session-persistence", "--tools", "", "--output-format", "json", "--effort", "low"],
        agy: ["--sandbox", "--no-server", "--effort", "low", "--output-format", "json", "--print", prompt],
      };
      const start = Date.now();
      const res = spawnSync(provider, options[provider], { cwd, input: provider === "agy" ? "" : prompt, encoding: "utf8", timeout: 90000 });
      if (res.status !== 0) throw Error(provider + " unavailable: " + (res.error?.code || res.status) + " " + ((res.stderr + res.stdout).match(/not logged in|authentication|permission denied|not signed in|login required|rate limit|not supported|quota|resource.exhausted|capacity|unavailable|busy|timeout|429|permission.denied|too many requests|failed precondition/i)?.[0] || ""));
      const events = provider === "codex" ? res.stdout.trim().split("\n").map(line => JSON.parse(line)) : [JSON.parse(res.stdout)];
      const result = events.at(-1);
      const u = result.usage || {};
      const answer = events.find(e => e.item?.type === "agent_message")?.item.text || result.result || result.response || "";
      const cached = u.cached_input_tokens ?? u.cache_read_input_tokens ?? u.cache_read_tokens ?? null;
      const uncached = provider === "codex" ? (cached == null ? null : u.input_tokens - cached) : provider === "claude" ? u.input_tokens + (u.cache_creation_input_tokens || 0) : cached === 0 ? u.input_tokens ?? null : null;
      const fixed = lines.slice();
      fixed[offset] = String(answer).trim();
      const target = src.replace(before, after).split("\n");
      target[offset] = target[offset].trim();
      const correct = fixed.join("\n") === target.join("\n");
      if (correct) fs.writeFileSync(path.join(cwd, file), src.replace(before, after));
      const calls = provider === "codex" ? events.filter(e => e.type === "turn.completed").length : result.num_turns ?? null;
      console.log(JSON.stringify({ provider, revision, task, pilot, round, uncached, cached, output: u.output_tokens ?? null, calls, retries: provider === "codex" ? events.filter(e => e.type === "error").length : null, ms: Date.now() - start, correct }));
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}
const [, , provider, phase, round] = process.argv;
if (!["codex", "agy", "claude"].includes(provider) || !["baseline", "pilot"].includes(phase)) throw Error("Choose provider and baseline or pilot");
run(provider, phase === "pilot", Number(round) || 1);
