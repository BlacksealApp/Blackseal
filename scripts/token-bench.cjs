const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { createInterface } = require("node:readline");

const fields = [
  "input_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "output_tokens",
];
const digest = (s) => createHash("sha256").update(s).digest("hex");
function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function category(c) {
  if (
    ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "ToolSearch"].includes(
      c.name,
    )
  )
    return c.name;
  if (c.name === "mcp__blackseal__team")
    return c.input?.action === "send" ? "teamSend" : "teamOther";
  if (c.name === "mcp__blackseal__delegate") return "delegate";
  if (c.name?.startsWith("mcp__blackseal__")) return "blacksealOther";
  return "other";
}

function toolSummary(rows) {
  const byTool = {};
  let calls = 0,
    bytes = 0,
    followUps = 0,
    followUpTokens = 0,
    multiCallRequests = 0;
  for (const row of rows) {
    if (row.followUp) {
      followUps++;
      followUpTokens += row.counts.reduce((a, b) => a + b, 0);
    }
    if (row.tools.length > 1) multiCallRequests++;
    for (const tool of row.tools) {
      const entry = (byTool[tool.category] ??= { calls: 0, bytes: 0 });
      entry.calls++;
      entry.bytes += tool.bytes;
      calls++;
      bytes += tool.bytes;
    }
  }
  return { calls, bytes, followUps, followUpTokens, multiCallRequests, byTool };
}

async function scan(file) {
  const requests = new Map(),
    calls = new Map(),
    results = new Set(),
    turns = [];
  let followUp = false,
    turn,
    repeatedBytes = 0,
    toolBytes = 0;
  const seen = new Set();
  for await (const line of createInterface({
    input: fs.createReadStream(file),
  })) {
    if (!line.trim()) continue;
    const e = JSON.parse(line),
      m = e.message;
    if (e.type === "user" && m) {
      const parts = Array.isArray(m.content)
        ? m.content
        : [{ text: m.content }];
      for (const part of parts) {
        if (part.type !== "tool_result" || results.has(part.tool_use_id))
          continue;
        results.add(part.tool_use_id);
        followUp = true;
        const value =
          typeof part.content === "string"
            ? part.content
            : JSON.stringify(part.content ?? "");
        const bytes = Buffer.byteLength(value),
          hash = digest(value);
        toolBytes += bytes;
        const tool = calls.get(part.tool_use_id);
        if (tool) {
          tool.bytes = bytes;
          if (
            tool.category === "Read" &&
            Array.isArray(part.content) &&
            part.content.some((block) => block?.type === "image")
          )
            tool.category = "ReadWithImage";
        }
        if (seen.has(hash)) repeatedBytes += bytes;
        seen.add(hash);
      }
      const prompt = parts.find((p) => p.text)?.text;
      if (prompt && !parts.some((p) => p.type === "tool_result")) {
        followUp = false;
        turn = {
          worker: prompt.startsWith("[Blackseal task · delegated by "),
          requests: [],
        };
        turns.push(turn);
      }
    }
    if (e.type !== "assistant" || m?.model === "<synthetic>") continue;
    check(
      m?.id &&
        m.model &&
        fields.every(
          (k) => Number.isSafeInteger(m.usage?.[k]) && m.usage[k] >= 0,
        ),
      "Incomplete request usage",
    );
    let row = requests.get(m.id);
    if (!row) {
      row = {
        id: m.id,
        model: m.model,
        counts: [0, 0, 0, 0],
        tools: [],
        followUp,
      };
      followUp = false;
      requests.set(m.id, row);
      turn?.requests.push(row);
    }
    check(row.model === m.model, "Conflicting model");
    fields.forEach(
      (k, i) => (row.counts[i] = Math.max(row.counts[i], m.usage[k])),
    );
    for (const c of m.content)
      if (c.type === "tool_use" && !calls.has(c.id)) {
        const tool = { category: category(c), bytes: 0 };
        calls.set(c.id, tool);
        row.tools.push(tool);
      }
  }
  return {
    rows: [...requests.values()],
    turns,
    toolBytes,
    repeatedBytes,
    coding: [...calls.values()].some((tool) =>
      ["Bash", "Read", "Edit", "Write"].includes(tool.category),
    ),
  };
}

function totals(rows) {
  let input = 0,
    writes = 0,
    reads = 0,
    output = 0,
    peak = 0,
    above160k = 0,
    processedAbove160k = 0;
  for (const {
    counts: [i, w, r, o],
  } of rows) {
    const context = i + w + r;
    input += i;
    writes += w;
    reads += r;
    output += o;
    peak = Math.max(peak, context);
    if (context > 160000) {
      above160k++;
      processedAbove160k += context + o;
    }
  }
  return {
    requests: rows.length,
    tools: toolSummary(rows),
    input,
    writes,
    reads,
    output,
    processed: input + writes + reads + output,
    fresh: input + writes + output,
    peak,
    above160k,
    processedAbove160k,
  };
}

async function profile(dir) {
  const long = [],
    short = [],
    ids = new Set();
  let toolBytes = 0,
    repeatedBytes = 0,
    overlap = 0,
    files = 0;
  for (const name of fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".jsonl"))
    .sort()) {
    const s = await scan(path.join(dir, name));
    files++;
    if (s.rows.some((r) => ids.has(r.id))) {
      overlap++;
      continue;
    }
    s.rows.forEach((r) => ids.add(r.id));
    if (s.coding && s.rows.length >= 20) {
      long.push(s.rows);
      toolBytes += s.toolBytes;
      repeatedBytes += s.repeatedBytes;
    }
    for (const t of s.turns)
      if (t.worker && t.requests.length && t.requests.length <= 10)
        short.push(t.requests);
  }
  const group = (items) => ({
    samples: items.length,
    ...totals(items.flat()),
    perSample: items.map(totals),
  });
  return {
    schema: 1,
    kind: "observational",
    files,
    skippedOverlappingFiles: overlap,
    longCoding: { ...group(long), toolBytes, repeatedBytes },
    shortWorkerOnly: group(short),
  };
}

function reduction(a, b) {
  return a === 0 ? null : Number(((100 * (a - b)) / a).toFixed(2));
}

async function compare(manifest) {
  const pairs = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const used = new Set(),
    report = { schema: 1, kind: "paired" };
  check(Array.isArray(pairs) && pairs.length, "Expected paired runs");
  for (const pair of pairs) {
    const workload = pair.workload;
    check(
      ["longCoding", "shortDelegation"].includes(workload),
      "Unknown workload",
    );
    const roles =
      workload === "longCoding" ? ["session"] : ["caller", "worker", "review"];
    const sides = [];
    for (const side of [pair.baseline, pair.candidate]) {
      check(
        side?.passed === true,
        "Both runs must pass the same acceptance checks",
      );
      check(Object.keys(side).length === roles.length + 1, "Unexpected role");
      const rows = [],
        models = [],
        byRole = {};
      for (const role of roles) {
        const logs = side[role];
        check(Array.isArray(logs) && logs.length, "Missing role logs");
        const part = [];
        for (const name of logs) {
          const {
            file,
            first = 1,
            last,
          } = typeof name === "string" ? { file: name } : name;
          const s = await scan(path.resolve(path.dirname(manifest), file));
          const end = last ?? s.rows.length;
          check(
            Number.isInteger(first) &&
              Number.isInteger(end) &&
              first >= 1 &&
              first <= end &&
              end <= s.rows.length,
            "Invalid request range or empty log",
          );
          for (const row of s.rows.slice(first - 1, end)) {
            check(!used.has(row.id), "Request reused across logs");
            used.add(row.id);
            part.push(row);
          }
        }
        models.push([...new Set(part.map((r) => r.model))].sort());
        byRole[role] = totals(part);
        rows.push(...part);
      }
      sides.push({ models, byRole, ...totals(rows) });
    }
    const [a, b] = sides;
    check(
      JSON.stringify(a.models) === JSON.stringify(b.models),
      "Model mismatch",
    );
    check(a.processed && b.processed, "Missing tokens");
    const group = (report[workload] ??= {
      pairs: [],
      baseline: 0,
      candidate: 0,
    });
    const safe = ({ models, ...metrics }) => metrics;
    group.pairs.push({
      baseline: safe(a),
      candidate: safe(b),
      reductionPct: reduction(a.processed, b.processed),
      freshReductionPct: reduction(a.fresh, b.fresh),
    });
    group.baseline += a.processed;
    group.candidate += b.processed;
    group.reductionPct = reduction(group.baseline, group.candidate);
    group.worstPct = Math.min(
      group.worstPct ?? 100,
      group.pairs.at(-1).reductionPct,
    );
    group.baselineFresh = (group.baselineFresh ?? 0) + a.fresh;
    group.candidateFresh = (group.candidateFresh ?? 0) + b.fresh;
    group.freshReductionPct = reduction(
      group.baselineFresh,
      group.candidateFresh,
    );
  }
  return report;
}

module.exports = { profile, compare };
if (require.main === module) {
  const [mode, source] = process.argv.slice(2);
  const run =
    mode === "profile" ? profile : mode === "compare" ? compare : null;
  if (!run || !source) throw Error("Use profile DIR or compare MANIFEST");
  run(source)
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((err) => {
      console.error(
        err instanceof SyntaxError ? "Invalid JSON input" : err.message,
      );
      process.exitCode = 1;
    });
}
