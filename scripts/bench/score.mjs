import { tasks } from "./tasks.mjs";

export const arms = ["solo", "native", "blackseal"];

export function schedule(rounds, selected = "all", swarm = false) {
  const modes = swarm ? [...arms, "swarm"] : arms;
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 100) throw Error("Use 1–100 rounds.");
  const names = selected === "all" ? Object.keys(tasks) : [selected];
  if (names.some((key) => !Object.hasOwn(tasks, key))) throw Error("Choose all, trace, rollout or audit.");
  const plan = [];
  for (let round = 1; round <= rounds; round++) {
    for (const [i, task] of names.entries()) {
      const offset = (round - 1 + i) % modes.length;
      for (const arm of [...modes.slice(offset), ...modes.slice(0, offset)]) {
        plan.push({ id: [round, task, arm].join("-"), round, task, arm });
      }
    }
  }
  return plan;
}

export function metrics(line) {
  const fields = ["agents", "retries", "interventions", "usd", "uncached", "cached", "output"];
  const parts = line.trim().split(/\s+/);
  if (parts.length !== fields.length) throw Error("Enter seven fields. Use ? for unknowns.");
  return Object.fromEntries(
    fields.map((key, i) => {
      const raw = parts[i];
      if (raw === "?") return [key, null];
      const value = Number(raw);
      if (
        !/^\d+(?:\.\d+)?$/.test(raw) ||
        !Number.isFinite(value) ||
        (key !== "usd" && !Number.isSafeInteger(value)) ||
        (key === "agents" && !value)
      )
        throw Error("Invalid " + key);
      return [key, value];
    }),
  );
}

export function overlap(workers, limit = Number.MAX_SAFE_INTEGER) {
  if (!Array.isArray(workers) || workers.length < 2) return null;
  const seen = new Set();
  const events = [];
  for (const worker of workers) {
    const { id, start, end } = worker ?? {};
    if (
      typeof id !== "string" ||
      !/^[a-zA-Z0-9_-]+$/.test(id) ||
      seen.has(id) ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= end ||
      end > limit
    )
      return null;
    seen.add(id);
    events.push([start, 1], [end, -1]);
  }
  let active = 0,
    previous = 0,
    concurrent = 0;
  for (const [at, delta] of events.sort((a, b) => a[0] - b[0])) {
    if (active >= 2) concurrent += at - previous;
    active += delta;
    previous = at;
  }
  return concurrent;
}

export function workerTimes(line, seconds) {
  if (line.trim() === "?") return null;
  const workers = line
    .trim()
    .split(/\s+/)
    .map((part) => {
      const match = /^([a-zA-Z0-9_-]+):(\d+)-(\d+)$/.exec(part);
      if (!match) throw Error("Use worker:start-end in milliseconds or ? for unknown.");
      return { id: match[1], start: Number(match[2]), end: Number(match[3]) };
    });
  if (overlap(workers, Math.ceil(seconds * 1000)) == null)
    throw Error("Use distinct workers and valid intervals within this attempt, or ?.");
  return workers;
}

export function summary(rows) {
  const sum = (key) => (rows.every((row) => Number.isFinite(row[key])) ? rows.reduce((a, r) => a + r[key], 0) : null);
  const passed = rows.filter((r) => r.result === "pass").length;
  const usd = sum("usd");
  const seconds = sum("seconds");
  return {
    passed,
    attempts: rows.length,
    usd,
    seconds,
    costPerPass: passed && usd != null ? usd / passed : null,
    secondsPerPass: passed ? seconds / passed : null,
    throughput: seconds > 0 ? (3600 * passed) / seconds : null,
    fresh: sum("uncached"),
    cached: sum("cached"),
    output: sum("output"),
    retries: sum("retries"),
    interventions: sum("interventions"),
  };
}

function show(n, digits = 0) {
  return n == null ? "—" : n.toFixed(digits);
}

function change(value, baseline) {
  if (value == null || !(baseline > 0)) return "—";
  const delta = 100 * (value / baseline - 1);
  return (delta > 0 ? "+" : "") + delta.toFixed(1) + "%";
}

function comparison(rows, arm, mode = "blackseal") {
  const actual = rows.filter((r) => r.arm === mode);
  const label = mode === "blackseal" ? "vs " + arm : mode + " vs " + arm;
  const control = rows.filter((r) => r.arm === arm);
  if (
    !actual.some((r) => r.result === "pass") ||
    actual.some((r, i) => (r.result === "pass") !== (control[i].result === "pass"))
  ) {
    return `- ${label} · No shared pass or different tasks passed. Compare the raw results below.`;
  }
  const a = summary(actual),
    b = summary(control);
  return `- ${label} · USD/pass ${change(a.costPerPass, b.costPerPass)} · Seconds/pass ${change(a.secondsPerPass, b.secondsPerPass)}`;
}

export function report(setup, plan, rows) {
  const lines = [
    "# Blackseal comparison",
    "",
    ...Object.entries(setup).map(([key, value]) => `- ${key} · ${value}`),
    "",
    `Recorded ${rows.length} of ${plan.length} attempts. Failed attempts count toward total time and spend. — means unavailable.`,
    "",
  ];
  const reasons = [];
  const swarm = plan.some((t) => t.arm === "swarm");
  const timed = (r) => swarm && (r.arm === "native" || r.arm === "swarm");
  const concurrent = (r) => (timed(r) ? overlap(r.workers, Math.ceil(r.seconds * 1000)) : null);
  if (swarm) {
    const teams = rows.filter(timed);
    if (teams.some((r) => !(concurrent(r) > 0) || r.agents !== r.workers.length + 1))
      reasons.push("missing or inconsistent concurrent worker evidence");
    if (new Set(teams.map((r) => r.agents)).size > 1) reasons.push("unequal swarm sizes");
  }
  if (plan.some((t, i) => t.id !== rows[i]?.id) || rows.length !== plan.length) reasons.push("incomplete schedule");
  if (
    rows.some((r) => r.agents == null || (r.arm === "solo" && r.agents !== 1) || (r.arm === "native" && r.agents < 2))
  )
    reasons.push("unverified agent counts or wrong baseline mode");
  if (rows.some((r) => r.result === "Interrupted")) reasons.push("interrupted timing");
  if (reasons.length) {
    lines.push("**Comparison withheld** · " + reasons.join(", "), "");
  } else {
    lines.push(
      "## Blackseal change against each baseline",
      "",
      "Negative values mean lower cost or less time. Deltas require matching pass outcomes on every trial.",
      "",
      comparison(rows, "solo"),
      comparison(rows, "native"),
      ...(swarm ? [comparison(rows, "native", "swarm"), comparison(rows, "solo", "swarm")] : []),
      "",
      "| Task | Setup | Passed | Total USD | USD/pass | Seconds/pass | Passes/h | Fresh | Cached | Output | Retries | Interventions |",
      "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    );
    const names = [...new Set(rows.map((r) => r.task))];
    for (const task of names.length > 1 ? ["all", ...names] : names) {
      for (const arm of new Set(plan.map((t) => t.arm))) {
        const s = summary(rows.filter((r) => (task === "all" || r.task === task) && r.arm === arm));
        lines.push(
          `| ${task} | ${arm} | ${s.passed}/${s.attempts} | ${show(s.usd, 6)} | ${show(s.costPerPass, 6)} | ${show(s.secondsPerPass, 2)} | ${show(s.throughput, 2)} | ${show(s.fresh)} | ${show(s.cached)} | ${show(s.output)} | ${show(s.retries)} | ${show(s.interventions)} |`,
        );
      }
    }
    lines.push(
      "",
      "Passes/h is a rate derived from summed task time, including failures. Usage and agent counts are operator reported.",
      "",
    );
  }
  if (swarm)
    lines.push(
      "Worker overlap is time with at least two workers active, from operator-reported intervals. The lead is excluded.",
      "",
    );
  lines.push(
    "## Attempts",
    "",
    "| Trial | Result | Seconds | Agents | USD |" + (swarm ? " Worker overlap (ms) |" : ""),
    "|---|---|---:|---:|---:|" + (swarm ? "---:|" : ""),
  );
  for (const r of rows)
    lines.push(
      `| ${r.id} | ${r.result} | ${show(r.seconds, 2)} | ${show(r.agents)} | ${show(r.usd, 6)} |` +
        (swarm ? ` ${show(concurrent(r))} |` : ""),
    );
  return lines.join("\n") + "\n";
}
