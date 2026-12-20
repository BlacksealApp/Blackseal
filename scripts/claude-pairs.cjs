function compare(rows, native, candidate) {
  if (!native || !candidate || native === candidate) throw Error("Choose distinct benchmark modes");
  const selected = rows.filter(r => r.mode === native || r.mode === candidate);
  const pairs = [];
  for (let i = 0; i < selected.length; i += 2) {
    const pair = selected.slice(i, i + 2);
    const baseline = pair.find(r => r.mode === native);
    const trial = pair.find(r => r.mode === candidate);
    if (!baseline?.task || !trial || trial.task !== baseline.task) throw Error("Missing or mismatched benchmark pair");
    if (baseline.model !== trial.model) throw Error("Mismatched models");
    for (const row of pair)
      if (![row.totalEstimate, row.ms].every(n => Number.isFinite(n) && n > 0)) throw Error("Missing cost or duration");
    pairs.push({
      correct: baseline.correct === true && trial.correct === true,
      costRatio: trial.totalEstimate / baseline.totalEstimate,
      timeRatio: trial.ms / baseline.ms,
    });
  }
  if (!pairs.length) throw Error("No comparison data");
  const worstCost = Math.max(...pairs.map(p => p.costRatio));
  const worstTime = Math.max(...pairs.map(p => p.timeRatio));
  const correct = pairs.every(p => p.correct);
  const total = (mode, key) => selected.filter(row => row.mode === mode).reduce((n,row) => n+row[key],0);
  const costRatio = total(candidate,"totalEstimate")/total(native,"totalEstimate");
  const timeRatio = total(candidate,"ms")/total(native,"ms");
  return { native, candidate, pairs, costRatio, timeRatio, worstCost, worstTime, correct, passed: correct && worstCost <= 0.01 && worstTime <= 0.1 };
}

module.exports = { compare };

if (require.main === module) {
  const [, , native, candidate] = process.argv;
  const rows = require("node:fs").readFileSync(0, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const result = compare(rows, native, candidate);
  console.log(JSON.stringify(result));
  if (!result.passed) process.exitCode = 1;
}
