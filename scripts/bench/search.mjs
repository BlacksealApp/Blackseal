import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { overlap } from "./score.mjs";

const binary = resolve(
  process.env.CARGO_TARGET_DIR || "target",
  "debug",
  process.platform === "win32" ? "blackseal.exe" : "blackseal",
);
const session = (i) => "00000000-0000-4000-8000-" + String(i).padStart(12, "0");
const sessions = 96;
const messages = 64;

export function fixture(dir) {
  const agents = {},
    links = {},
    edits = new Map();
  const tasks = [
    ["harbor cutoff", "Close intake at 17:00 UTC."],
    ["orchard capacity", "Reserve 24 crates per truck."],
    ["summit fallback", "Use the western route."],
  ].map(([query, answer], i) => {
    const first = i * 3;
    const n = 9 + i * 16;
    const question = "Confirm the " + query + " decision.";
    links[session(first + 1)] = session(first);
    links[session(first + 2)] = session(first + 1);
    const target = session(first + i);
    edits.set(target, { n, question, answer });
    const noise = Array.from({ length: 6 }, (_, j) => session(80 - i * 6 - j));
    for (const id of [...noise, session(90 + i)]) {
      edits.set(id, { n, question, answer: "Rejected proposal for a different project." });
    }
    return { query, answer, question, n, target, root: session(first), latest: session(first + 2), noise };
  });
  for (let i = 0; i < sessions; i++) {
    const id = session(i);
    agents[id] = i >= 90 ? "Iris" : "Vesper";
    const edit = edits.get(id);
    const rows = [];
    for (let n = 1; n <= messages; n++) {
      const type = n % 2 ? "user" : "assistant";
      let content = "Review inventory for lot " + i + ", record " + n + ".";
      if (n === edit?.n) content = edit.question;
      if (edit && n === edit.n + 1) content = edit.answer;
      rows.push(JSON.stringify({ type, message: { content } }));
    }
    const file = join(dir, id + ".jsonl");
    writeFileSync(file, rows.join("\n") + "\n");
    utimesSync(file, 1700000000 + i, 1700000000 + i);
  }
  return {
    tasks,
    request: { claude: [[dir, "warehouse"]], codex: [], folders: ["warehouse"], owned: {}, agents, links, live: {} },
  };
}

function history(request, ask) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, ["history"], { timeout: 30000 }, (error, stdout, stderr) => {
      if (error || stderr) reject(error || Error(stderr));
      else resolve(stdout);
    });
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify({ ...request, ask }));
  });
}

const search = (query, id = "") => ({
  action: "search",
  words: query.split(" "),
  id,
  agent: "vesper",
  since: 0,
  seen: [],
});

export async function lookup(call, task, scoped) {
  const { query, root, latest, noise, target, n, question, answer } = task;
  const hits = await call(search(query, scoped ? latest : ""));
  const { matches } = JSON.parse(hits);
  const expected = scoped ? [target] : [...noise, target];
  assert.deepEqual(
    matches.map((m) => [m.id, m.n]),
    expected.map((id) => [id, n]),
    query,
  );
  const hit = matches.find((m) => m.thread?.root === root);
  assert.equal(hit?.id, target, query);
  assert.equal(hit.snippet, question);
  const read = await call({ action: "read", id: hit.id, from: hit.n, to: hit.n + 1, all: false });
  const excerpt = JSON.parse(read);
  assert.equal(excerpt.id, target);
  assert.equal(excerpt.thread.root, root);
  assert.deepEqual(
    excerpt.messages.map((m) => [m.n, m.speaker, m.text]),
    [
      [n, "user", question],
      [n + 1, "Vesper", answer],
    ],
  );
  return { searchBytes: Buffer.byteLength(hits), readBytes: Buffer.byteLength(read) };
}

async function batch(call, tasks, scoped, schedule) {
  const start = performance.now();
  const elapsed = () => Math.round((performance.now() - start) * 1000);
  const workers = [];
  async function run(task, i) {
    const begin = elapsed();
    const sizes = await lookup(call, task, scoped);
    workers.push({ id: "w" + i, start: begin, end: elapsed(), ...sizes });
  }
  if (schedule !== "serial") {
    const first = schedule === "staged" ? 1 : 0;
    if (first) await run(tasks[0], 0);
    const results = await Promise.allSettled(tasks.slice(first).map((task, i) => run(task, first + i)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  } else {
    for (const [i, task] of tasks.entries()) await run(task, i);
  }
  const wallMs = elapsed() / 1000;
  const active = overlap(workers);
  assert.ok(active !== null && (schedule === "serial" ? active === 0 : active > 0));
  return {
    wallMs,
    overlapMs: active / 1000,
    verified: workers.length,
    searchBytes: workers.reduce((sum, w) => sum + w.searchBytes, 0),
    readBytes: workers.reduce((sum, w) => sum + w.readBytes, 0),
  };
}

async function benchmark(dir) {
  const logs = join(dir, "logs");
  mkdirSync(logs);
  const { tasks, request } = fixture(logs);
  const modes = ["serial", "parallel", "staged"].flatMap((schedule) => ["agent-" + schedule, "thread-" + schedule]);
  const samples = [];
  for (let round = 0; round < modes.length; round++) {
    for (const mode of [...modes.slice(round), ...modes.slice(0, round)]) {
      const cache = join(dir, mode + "-" + round + ".index");
      const call = (ask) => history({ ...request, cache }, ask);
      const [scope, schedule] = mode.split("-");
      const measure = () => batch(call, tasks, scope === "thread", schedule);
      const cold = await measure();
      const index = statSync(cache);
      assert.ok(index.size > 0);
      const warm = await measure();
      assert.equal(statSync(cache).mtimeMs, index.mtimeMs, "Warm index was rewritten");
      samples.push({ mode, round: round + 1, cold, warm });
    }
  }
  const check = async (query, id) => {
    const raw = await history({ ...request, cache: join(dir, "controls.index") }, search(query, id));
    assert.deepEqual(JSON.parse(raw).matches, []);
  };
  await check("unrecorded decision");
  await check(tasks[0].query, tasks[1].latest);
  return { sessions, messagesPerSession: messages, negativeChecks: 2, samples };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = mkdtempSync(join(tmpdir(), "blackseal-search-"));
  try {
    console.log(JSON.stringify(await benchmark(dir), null, 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
